// ghtkn（ローカルの GitHub App user token を持つ agent）を偽のスクリプトに差し替えた
// 通し検査。実 CLI（と、共有経路を子プロセスで動かす入口）を起動し、HOME と XDG を
// 隔離する。宛先の bare repo と git は一時ディレクトリの実物だけを使い、ネットワーク・
// 実 gh・実 token は使わない（合成の ghu_ だけ）。
import { ok, strictEqual } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import {
  machineIdPath,
  nodeConfigIo,
} from "../../lib/agent-collection/journal.ts";
import {
  outboxPaths,
  writeOutboxEvent,
} from "../../lib/agent-collection/outbox.ts";
import { destinationPaths } from "../../lib/agent-collection/paths.ts";
import { defaultStoreDir } from "../../lib/agent-learnings/core/store.ts";
import {
  MACHINE_ID,
  makePutEvent,
  makeUuid,
  personalGhtknConfigDocument,
  REPO_KEY,
} from "../support/agent-collection-fixtures.ts";

const CHILD = join(import.meta.dirname, "agent-collection-ghtkn-cli.child.ts");
const CLI = join(import.meta.dirname, "../../cli/learnings.ts");
const SENTINEL = "ghu_SENTINEL_9f3a";
const REAL_PATH = "/usr/local/bin:/usr/bin:/bin";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type FakeGh = { owner?: string; viewerPermission?: string };

type World = {
  root: string;
  home: string;
  bin: string;
  remote: string;
  record: string;
  result: string;
  ghtknLog: string;
};

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? REAL_PATH,
    HOME: home,
    LANG: process.env["LANG"] ?? "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function script(path: string, lines: readonly string[]): void {
  writeFileSync(path, `${["#!/bin/sh", ...lines, ""].join("\n")}`);
  chmodSync(path, 0o700);
}

/**
 * 1 つの検査のための世界。設定は ghtkn profile の個人宛先 1 つで、source は route で
 * その宛先に結び付ける（send の push 直前の再評価が通る形）。
 */
function makeWorld(options: { ghtkn?: string; gh?: FakeGh } = {}): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ghtkn-cli-")));
  roots.push(root);
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const configPath = join(home, ".config/agent-collection/config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      ...personalGhtknConfigDocument(),
      routes: [{ sourceRepo: REPO_KEY, destination: "personal" }],
    }),
  );
  const ghtknLog = join(root, "ghtkn-calls.log");
  script(join(bin, "ghtkn"), [
    `echo "$GHTKN_BACKEND" >> "${ghtknLog}"`,
    options.ghtkn ?? `echo ${SENTINEL}`,
  ]);
  const view = {
    isPrivate: true,
    owner: { login: options.gh?.owner ?? "berlysia" },
    viewerPermission: options.gh?.viewerPermission ?? "ADMIN",
  };
  script(join(bin, "gh"), [
    'case "$1 $2" in',
    '  "api user") echo berlysia ;;',
    `  "repo view") echo '${JSON.stringify(view)}' ;;`,
    "  *) echo '' ;;",
    "esac",
  ]);
  const remote = join(root, "personal.git");
  mkdirSync(remote, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet"], {
    cwd: remote,
    env: gitEnv(home),
    stdio: "ignore",
  });
  return {
    root,
    home,
    bin,
    remote,
    record: join(root, "git-calls.jsonl"),
    result: join(root, "result.json"),
    ghtknLog,
  };
}

/** 子プロセスの環境。HOME と XDG を世界の中へ閉じる。 */
function childEnv(world: World): Record<string, string> {
  return {
    PATH: `${world.bin}:${REAL_PATH}`,
    HOME: world.home,
    XDG_CONFIG_HOME: join(world.home, ".config"),
    XDG_DATA_HOME: join(world.home, ".local/share"),
    XDG_STATE_HOME: join(world.home, ".local/state"),
    XDG_CACHE_HOME: join(world.home, ".cache"),
    LANG: process.env["LANG"] ?? "C.UTF-8",
  };
}

/** 偽の ghtkn が呼ばれた回数（1 行 = 1 回）。 */
function ghtknCalls(world: World): number {
  if (!existsSync(world.ghtknLog)) return 0;
  return readFileSync(world.ghtknLog, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "").length;
}

type RecordedCall = {
  argv: readonly string[];
  credentialKey: string | null;
  credentialValue: string | null;
};

function gitCalls(world: World): RecordedCall[] {
  if (!existsSync(world.record)) return [];
  return readFileSync(world.record, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RecordedCall);
}

/** 送信済みの記録の数。 */
function sentCount(world: World): number {
  const paths = outboxPaths(world.home, "personal");
  ok(paths.ok);
  if (!existsSync(paths.paths.sent)) return 0;
  return readdirSync(paths.paths.sent).filter((name) => name.endsWith(".json"))
    .length;
}

/** 宛先の store（transport の bare repo）の config。 */
function storeConfig(world: World): string {
  const paths = destinationPaths(world.home, "personal");
  ok(paths.ok);
  const path = join(paths.paths.git, "config");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** home の下の通常ファイルの全文（token の混入を探すため）。 */
function homeText(home: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) out.push(readFileSync(path, "utf8"));
    }
  };
  walk(home);
  return out.join("\n");
}

/** 送る event を 1 件 outbox に置く（CLI の collect を通さずに送信だけを見る）。 */
function seedPending(world: World): void {
  // 端末 ID は保存済みのものを使う（新しい UUID を作らせない）。
  const store = defaultStoreDir(world.home);
  mkdirSync(join(store, ".state"), { recursive: true, mode: 0o700 });
  writeFileSync(machineIdPath(store), `${MACHINE_ID}\n`);
  const loaded = loadCollectionConfig({
    home: world.home,
    io: nodeConfigIo(),
  });
  ok(loaded.ok);
  const destination = loaded.config.destinations.find(
    (entry) => entry.id === "personal",
  );
  ok(destination);
  const paths = outboxPaths(world.home, "personal");
  ok(paths.ok);
  const written = writeOutboxEvent(
    paths.paths,
    makePutEvent({
      destination: "personal",
      policyHash: destination.policyHash,
      eventId: makeUuid(801),
    }),
  );
  ok(written.ok);
}

/** 本番の CLI をそのまま起動する。 */
function runCli(world: World, args: readonly string[]) {
  return spawnSync(process.execPath, [CLI, "share", ...args], {
    cwd: world.home,
    env: childEnv(world),
    encoding: "utf8",
    timeout: 30_000,
  });
}

/** 共有経路を子プロセスで 1 コマンド動かす（git の境界を記録する）。 */
function runChild(world: World, args: readonly string[]) {
  rmSync(world.record, { force: true });
  const result = spawnSync(
    process.execPath,
    [CHILD, world.home, world.remote, world.record, world.result, ...args],
    {
      cwd: world.home,
      env: childEnv(world),
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return result;
}

describe("ghtkn profile の共有", () => {
  it("share status は ghtkn を起動しない", () => {
    const world = makeWorld();
    const result = runCli(world, ["status"]);
    strictEqual(result.status, 0, result.stderr);
    strictEqual(ghtknCalls(world), 0);
  });

  it("ghtkn が locked の share send は未完了（2）で理由と次の一手を出し、token を出さない", () => {
    const world = makeWorld({
      ghtkn: 'echo "ghtkn: the agent is locked" >&2\nexit 1',
    });
    seedPending(world);
    const result = runCli(world, ["send", "--destination", "personal"]);
    strictEqual(result.status, 2, result.stderr);
    ok(result.stderr.includes("credentials-locked"), result.stderr);
    ok(result.stderr.includes("next: keys gh unlock mine"), result.stderr);
    // token らしき値を出力へ出さない。
    strictEqual(
      /gh[up]_[A-Za-z0-9]/.test(`${result.stdout}${result.stderr}`),
      false,
    );
    // 資格情報を用意できないので、宛先の store（git）を作らない。
    const paths = destinationPaths(world.home, "personal");
    ok(paths.ok);
    strictEqual(existsSync(paths.paths.git), false);
  });

  it("宛先の検証に失敗したら、その宛先のために git を 1 つも起動しない", () => {
    const world = makeWorld({ gh: { owner: "acme" } });
    seedPending(world);
    const result = runChild(world, ["send", "--destination", "personal"]);
    strictEqual(result.status, 2, result.stderr);
    const out = JSON.parse(readFileSync(world.result, "utf8")) as {
      stdout: string;
      stderr: string;
    };
    ok(out.stderr.includes("owner-mismatch"), out.stderr);
    // ghtkn からは token を受け取っている（起動は 1 回）。git は 1 つも起動しない。
    strictEqual(ghtknCalls(world), 1);
    strictEqual(gitCalls(world).length, 0);
    const paths = destinationPaths(world.home, "personal");
    ok(paths.ok);
    strictEqual(existsSync(paths.paths.git), false);
  });

  it("ghtkn の token で authorize と push を通し、token を argv・出力・store に残さない", () => {
    const world = makeWorld();
    seedPending(world);
    const result = runChild(world, ["send", "--destination", "personal"]);
    strictEqual(result.status, 0, result.stderr);
    // 1 回の送信で ghtkn の起動は 1 回（検証と push が同じ token を共有する）。
    strictEqual(ghtknCalls(world), 1);
    const output = `${result.stdout}${result.stderr}`;
    ok(!output.includes(SENTINEL), output);
    // 起動した git の argv にも token は無い。
    const calls = gitCalls(world);
    ok(calls.length > 0, "git が 1 回も起動していない");
    for (const call of calls)
      strictEqual(call.argv.join(" ").includes(SENTINEL), false, call.argv[0]);
    // ローカルの bare repo には host が無いので、資格情報は 1 つも付けない
    // （https の URL にだけ結び付ける。env でだけ渡すことは unit 側で確かめる）。
    for (const call of calls)
      strictEqual(call.credentialValue, null, call.argv.join(" ").slice(0, 40));
    // store の config と home の全文にも token を残さない。
    strictEqual(storeConfig(world).includes(SENTINEL), false);
    strictEqual(homeText(world.home).includes(SENTINEL), false);
    strictEqual(sentCount(world), 1);
  });

  it("同じ send をもう一度走らせても sent は増えない", () => {
    const world = makeWorld();
    seedPending(world);
    const first = runChild(world, ["send", "--destination", "personal"]);
    strictEqual(first.status, 0, first.stderr);
    strictEqual(sentCount(world), 1);
    const second = runChild(world, ["send", "--destination", "personal"]);
    strictEqual(second.status, 0, second.stderr);
    strictEqual(sentCount(world), 1);
  });
});
