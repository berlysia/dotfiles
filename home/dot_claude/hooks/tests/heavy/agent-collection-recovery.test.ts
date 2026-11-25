// J7b: 失敗地点ごとの復旧検査。
//
// 実 Git の local bare repo と一時 HOME だけを使い、次の停止地点から同じ event ID で
// 再開できること、元の記録と最後に検証した cache を失わないことを CLI 越しに確かめる。
//   - ローカル commit 後・outbox 書込前
//   - outbox 削除後（確定した proposal snapshot から再構成）
//   - 送信成功後・sent 記録前
//   - 中央 catalog 公開後・collector の手元記録前
//   - 中央 collector 停止中・受信失敗時
import { ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  readStoredMachineId,
  runShareCli,
  type ShareCliDeps,
  type ShareExecution,
} from "../../cli/learnings-share.ts";
import {
  runLearningsCli,
  type RunLearningsCliDeps,
} from "../../cli/learnings.ts";
import { loadEffectiveLearnings } from "../../lib/agent-collection/effective-view.ts";
import {
  createGitTransport,
  createTransportRunGit,
} from "../../lib/agent-collection/git-transport.ts";
import { LEARNINGS_CATALOG_BRANCH } from "../../lib/agent-collection/types.ts";
import { defaultStoreDir } from "../../lib/agent-learnings/core/store.ts";
import { keyToFileName } from "../../lib/repo-key.ts";
import { runGit } from "../../lib/run-git.ts";

const MACHINE_A = "11111111-1111-4111-8111-111111111111";
const MACHINE_B = "22222222-2222-4222-8222-222222222222";
const PERSONAL_REPO = "github.com/berlysia/dotfiles";
const NOW = new Date("2026-11-12T00:00:00Z");
const SENTINEL = "RECOVERY-SENTINEL-6d2f11";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    LANG: process.env["LANG"] ?? "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function git(home: string, cwd: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      env: gitEnv(home),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

function makeBare(home: string, path: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet"], {
    cwd: path,
    env: gitEnv(home),
    stdio: "ignore",
  });
  return path;
}

function makeSource(home: string, path: string): string {
  mkdirSync(path, { recursive: true });
  git(home, path, ["init", "-q"]);
  writeFileSync(join(path, "README.md"), "# fixture\n", "utf8");
  git(home, path, ["add", "README.md"]);
  git(home, path, ["commit", "-q", "-m", "initial"]);
  git(home, path, ["remote", "add", "origin", `https://${PERSONAL_REPO}.git`]);
  return path;
}

function writeConfig(home: string): void {
  const dir = join(home, ".config", "agent-collection");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    `${JSON.stringify(
      {
        version: 1,
        learningsEnabled: true,
        destinations: [
          {
            id: "personal",
            feedbackRepo: "github.com/berlysia/dotfiles-feedback",
            learningsRepo: "github.com/berlysia/learnings",
            authProfile: "personal",
          },
        ],
        authProfiles: {
          personal: {
            kind: "token-env",
            host: "github.com",
            expectedLogin: "berlysia",
            tokenEnv: "PERSONAL_LEARNINGS_TOKEN",
          },
        },
        routes: [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

type World = {
  root: string;
  homeA: string;
  homeB: string;
  sourceA: string;
  sourceB: string;
  personalRemote: string;
};

function makeWorld(): World {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-collection-recovery-")),
  );
  roots.push(root);
  const homeA = join(root, "home-a");
  const homeB = join(root, "home-b");
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  writeConfig(homeA);
  writeConfig(homeB);
  return {
    root,
    homeA,
    homeB,
    sourceA: makeSource(homeA, join(root, "src-a")),
    sourceB: makeSource(homeB, join(root, "src-b")),
    personalRemote: makeBare(homeA, join(root, "personal.git")),
  };
}

function transportFor(world: World, home: string) {
  return createGitTransport({
    home,
    remotes: { personal: world.personalRemote },
    allowLocalRemotes: true,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: home,
      LANG: process.env["LANG"] ?? "C.UTF-8",
    },
    runGit: createTransportRunGit(),
  });
}

function executionFor(world: World, home: string): ShareExecution {
  return {
    transport: transportFor(world, home),
    authorize: async () => ({ ok: true }),
  };
}

function shareDeps(
  world: World,
  home: string,
  cwd: string,
  options: { human?: boolean; execution?: boolean } = {},
): ShareCliDeps {
  const execution =
    options.execution === true ? executionFor(world, home) : undefined;
  return {
    cwd,
    home,
    store: defaultStoreDir(home),
    now: NOW,
    runGit,
    human: options.human === true,
    ...(execution === undefined ? {} : { execution }),
  };
}

function cliDeps(
  home: string,
  cwd: string,
  human: boolean,
): RunLearningsCliDeps {
  return {
    cwd,
    home,
    now: NOW,
    readerEnv: undefined,
    isTty: human,
    agentEnv: !human,
    feedbackReader: "claude",
    sessionId: null,
    voteReader: null,
    workerEnv: false,
    lockWaitMs: 10_000,
    runGit,
    confirm: async () => true,
    env: {},
  };
}

async function initialize(
  home: string,
  cwd: string,
  machineId: string,
): Promise<string> {
  const init = await runLearningsCli(["init"], cliDeps(home, cwd, true));
  strictEqual(init.exitCode, 0, `init: ${init.stderr}`);
  const store = defaultStoreDir(home);
  const stateDir = join(store, ".state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "agent-collection-machine-id"),
    `${machineId}\n`,
    "utf8",
  );
  return store;
}

async function addLearning(
  home: string,
  cwd: string,
  title: string,
  body: string,
): Promise<void> {
  const added = await runLearningsCli(
    ["add", `--title=${title}`, `--body=${body}`],
    cliDeps(home, cwd, false),
  );
  strictEqual(added.exitCode, 0, `add: ${added.stderr}`);
}

async function collectRouted(deps: ShareCliDeps): Promise<string> {
  const dry = await runShareCli(["collect", "--dry-run"], deps);
  strictEqual(dry.exitCode, 0, `collect --dry-run: ${dry.stderr}`);
  const first = await runShareCli(["collect", "--initial-import"], deps);
  strictEqual(first.exitCode, 0, `collect --initial-import: ${first.stderr}`);
  return first.stdout;
}

async function sendRouted(deps: ShareCliDeps): Promise<string> {
  const sent = await runShareCli(["send"], deps);
  strictEqual(sent.exitCode, 0, `send: ${sent.stderr}${sent.stdout}`);
  return sent.stdout;
}

async function runProcess(deps: ShareCliDeps): Promise<string> {
  const processed = await runShareCli(
    ["process", "--machine", MACHINE_A, "--machine", MACHINE_B],
    { ...deps, human: true },
  );
  strictEqual(processed.exitCode, 0, `process: ${processed.stderr}`);
  return processed.stdout;
}

async function showPersonal(home: string, cwd: string): Promise<string> {
  const shown = await runLearningsCli(["show"], cliDeps(home, cwd, false));
  strictEqual(shown.exitCode, 0, `show: ${shown.stderr}`);
  return shown.stdout;
}

function destinationRoot(home: string, destinationId = "personal"): string {
  return join(home, ".local", "share", "agent-collection", destinationId);
}

function filesIn(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) found.push(...filesIn(path));
    else if (statSync(path).isFile()) found.push(path);
  }
  return found;
}

function pendingEvents(home: string): { path: string; text: string }[] {
  const directory = join(destinationRoot(home), "pending");
  return filesIn(directory).map((path) => ({
    path,
    text: readFileSync(path, "utf8"),
  }));
}

function sharedIds(text: string): string[] {
  return [...text.matchAll(/personal:(L-[0-9a-f]{12})/g)]
    .map((match) => match[1] ?? "")
    .filter((id) => id !== "");
}

function eventOf(pending: { text: string }): {
  eventId: string;
  destination: string;
  sequence: number;
} {
  const parsed = JSON.parse(pending.text) as {
    eventId: string;
    destination: string;
    sequence: number;
  };
  return parsed;
}

describe("失敗地点ごとの復旧", () => {
  it("migration keeps until-bearing local entries out of the shared payload", async () => {
    const world = makeWorld();
    const store = await initialize(world.homeA, world.sourceA, MACHINE_A);
    const added = await runLearningsCli(
      [
        "add",
        "--title=temporary-only",
        `--body=${SENTINEL}`,
        "--until=2999-01-01",
      ],
      cliDeps(world.homeA, world.sourceA, false),
    );
    strictEqual(added.exitCode, 0, added.stderr);
    const deps = shareDeps(world, world.homeA, world.sourceA, { human: true });
    for (const args of [["migrate"], ["migrate", "--apply"]]) {
      const result = await runShareCli(args, deps);
      strictEqual(result.exitCode, 0, result.stderr);
      ok(result.stdout.includes("候補 0 件"), result.stdout);
    }
    strictEqual(pendingEvents(world.homeA).length, 0);
    strictEqual(filesIn(join(store, "collection-journal")).length, 0);
    ok(
      readFileSync(
        join(store, "repos", keyToFileName(PERSONAL_REPO)),
        "utf8",
      ).includes(SENTINEL),
    );
  });
  it("commit 後・outbox 書込前: 同じ event ID で再構成する", async () => {
    const world = makeWorld();
    const storeA = await initialize(world.homeA, world.sourceA, MACHINE_A);
    await addLearning(
      world.homeA,
      world.sourceA,
      "復旧する学び",
      `${SENTINEL}`,
    );
    const deps = shareDeps(world, world.homeA, world.sourceA);
    await collectRouted(deps);

    const first = pendingEvents(world.homeA);
    strictEqual(first.length, 1);
    const firstEvent = eventOf(first[0]!);

    // outbox・cursor・ローカル Git object store をまとめて失う（commit は store に残る）。
    rmSync(destinationRoot(world.homeA), { recursive: true, force: true });
    strictEqual(pendingEvents(world.homeA).length, 0);

    await collectRouted(deps);
    const second = pendingEvents(world.homeA);
    strictEqual(second.length, 1);
    const secondEvent = eventOf(second[0]!);
    strictEqual(
      secondEvent.eventId,
      firstEvent.eventId,
      "event ID は変わらない",
    );
    strictEqual(second[0]!.text, first[0]!.text, "event の内容も変わらない");

    // 再構成後も採用は 1 回だけ。
    const exec = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await sendRouted(exec);
    await runProcess(exec);
    const again = await runProcess(exec);
    ok(/処理する event がない|変更なし/.test(again), again);
    ok(
      readFileSync(join(storeA, ".state/agent-collection-machine-id")).length >
        0,
    );
  });

  it("outbox 削除後: 確定 snapshot から同じ event を再構成し、壊れた snapshot は保留する", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    const storeB = await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(
      world.homeA,
      world.sourceA,
      "提案元の学び",
      "提案元の本文",
    );
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);
    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await runShareCli(["receive"], execB);
    const sharedId = sharedIds(
      await showPersonal(world.homeB, world.sourceB),
    )[0];
    ok(sharedId !== undefined);

    const proposed = await runShareCli(
      [
        "propose",
        `personal:${sharedId}`,
        "--revision=1",
        "--title=提案の見出し",
        `--body=提案の本文 ${SENTINEL}`,
      ],
      shareDeps(world, world.homeB, world.sourceB, { human: true }),
    );
    strictEqual(proposed.exitCode, 0, proposed.stderr);
    const transaction = /transaction ([0-9a-f-]+)/.exec(proposed.stdout)?.[1];
    ok(transaction !== undefined, proposed.stdout);

    const humanB = shareDeps(world, world.homeB, world.sourceB, {
      human: true,
    });
    await collectRouted(humanB);
    const first = pendingEvents(world.homeB);
    strictEqual(first.length, 1);
    const firstEvent = eventOf(first[0]!);
    ok(first[0]!.text.includes(SENTINEL));

    // outbox を消しても、確定 commit の snapshot から同じ event を作り直す。
    rmSync(destinationRoot(world.homeB), { recursive: true, force: true });
    await collectRouted(humanB);
    const rebuilt = pendingEvents(world.homeB);
    strictEqual(rebuilt.length, 1);
    strictEqual(eventOf(rebuilt[0]!).eventId, firstEvent.eventId);
    strictEqual(rebuilt[0]!.text, first[0]!.text);

    // 確定済み snapshot を壊す（journal の束縛はそのまま）。ローカル本文で代用しない。
    writeFileSync(
      join(storeB, "collection-proposals", `${transaction}.json`),
      "{ broken\n",
      "utf8",
    );
    git(world.homeB, storeB, ["add", "-A"]);
    git(world.homeB, storeB, ["commit", "--amend", "--no-edit", "-q"]);
    rmSync(destinationRoot(world.homeB), { recursive: true, force: true });

    // 壊れた snapshot は held として報告し、成功件数にも outbox にも数えない
    // （ローカルの別本文で代用しない）。
    const broken = await runShareCli(["collect", "--initial-import"], humanB);
    strictEqual(broken.exitCode, 0, broken.stderr);
    ok(/保留 1 件/.test(broken.stdout), broken.stdout);
    ok(/proposal-invalid/.test(broken.stdout), broken.stdout);
    ok(/書いた 0 件/.test(broken.stdout), broken.stdout);
    strictEqual(pendingEvents(world.homeB).length, 0, "別の本文で代用しない");
  });

  it("送信成功後・sent 記録前: 再送で二重に増やさず、pending/sent/accepted を区別する", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    const deps = shareDeps(world, world.homeA, world.sourceA);
    await addLearning(world.homeA, world.sourceA, "送信する学び", SENTINEL);
    await collectRouted(deps);

    const pending = pendingEvents(world.homeA);
    strictEqual(pending.length, 1);
    const event = eventOf(pending[0]!);

    const beforeStatus = await runShareCli(["status", "--json"], deps);
    strictEqual(
      parseStatus(beforeStatus.stdout).destination?.pending.length ?? -1,
      1,
      beforeStatus.stdout,
    );

    const exec = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await sendRouted(exec);
    // 送信は成功したが、手元の sent 記録だけを失った状態に戻す。
    rmSync(join(destinationRoot(world.homeA), "sent", `${event.eventId}.json`));
    writeFileSync(
      join(destinationRoot(world.homeA), "pending", `${event.eventId}.json`),
      pending[0]!.text,
      "utf8",
    );

    const resent = await sendRouted(exec);
    ok(/sent 1|already/.test(resent), resent);
    strictEqual(pendingEvents(world.homeA).length, 0);

    const inboxTree = git(world.homeA, world.personalRemote, [
      "ls-tree",
      "-r",
      "--name-only",
      `agent-learnings/inbox/${MACHINE_A}`,
    ])
      .split("\n")
      .filter((line) => line !== "");
    strictEqual(inboxTree.length, 1, "inbox の event は 1 件のまま");

    await runProcess(exec);
    const status = parseStatus(
      (await runShareCli(["status", "--json"], exec)).stdout,
    );
    strictEqual(status.destination?.pending.length ?? -1, 0);
    strictEqual(status.destination?.sent ?? 0, 1);
    strictEqual(status.destination?.receipts.accepted ?? -1, 1);
  });

  it("catalog 公開後・collector の手元記録前: 再実行しても採用を重複させない", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(
      world.homeA,
      world.sourceA,
      "中央で採用する学び",
      SENTINEL,
    );
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);

    // 手元の cache と transport の複製だけを失う（中央の catalog は残る）。
    rmSync(destinationRoot(world.homeA), { recursive: true, force: true });
    const retried = await runProcess(execA);
    ok(/処理する event がない|変更なし|採用した/.test(retried), retried);

    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await runShareCli(["receive"], execB);
    const shown = await showPersonal(world.homeB, world.sourceB);
    strictEqual(sharedIds(shown).length, 1, shown);

    const tree = await transportFor(world, world.homeA).readTree({
      destinationId: "personal",
      ref: LEARNINGS_CATALOG_BRANCH,
      tip: await catalogTip(world),
      maxBytes: 16 * 1024 * 1024,
    });
    ok(tree.ok);
    if (tree.ok) {
      const entries = tree.value.records.filter((record) =>
        record.path.startsWith("learnings/entries/"),
      );
      const receipts = tree.value.records.filter((record) =>
        record.path.startsWith("learnings/receipts/"),
      );
      strictEqual(entries.length, 1, "entry は 1 件");
      strictEqual(receipts.length, 1, "receipt も 1 件");
    }
  });

  it("中央 collector 停止中: ローカルの追加・読取は続き、最後の cache は残る", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(world.homeA, world.sourceA, "共有される学び", SENTINEL);
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);
    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await runShareCli(["receive"], execB);
    ok((await showPersonal(world.homeB, world.sourceB)).includes(SENTINEL));

    // 中央の宛先に到達できない状態（bare repo ごと退避）。
    renameSync(world.personalRemote, `${world.personalRemote}.off`);
    const failedReceive = await runShareCli(["receive"], execB);
    strictEqual(failedReceive.exitCode, 2, failedReceive.stdout);
    const failedProcess = await runShareCli(
      ["process", "--machine", MACHINE_A, "--machine", MACHINE_B],
      { ...execA, human: true },
    );
    strictEqual(failedProcess.exitCode, 2, failedProcess.stdout);

    // ローカルは止まらない。最後に検証した cache も残る。
    await addLearning(
      world.homeB,
      world.sourceB,
      "停止中のローカル学び",
      "停止中の本文",
    );
    const offline = await showPersonal(world.homeB, world.sourceB);
    ok(offline.includes(SENTINEL), offline);
    ok(offline.includes("停止中のローカル学び"), offline);

    const view = loadEffectiveLearnings({
      home: world.homeB,
      cwd: world.sourceB,
      repoKey: PERSONAL_REPO,
      machineId: readStoredMachineId(defaultStoreDir(world.homeB)),
      runGit,
      readLocalRepo: () => null,
      readLocalCommon: () => null,
    });
    strictEqual(view.shared, "ok");
    ok(
      [...view.repo, ...view.common].some((item) =>
        item.entry.body.includes(SENTINEL),
      ),
    );

    // 到達できれば同じ cache を更新できる（失敗の記録は成功を消さない）。
    renameSync(`${world.personalRemote}.off`, world.personalRemote);
    const recovered = await runShareCli(["receive"], execB);
    strictEqual(recovered.exitCode, 0, recovered.stderr);
  });

  it("壊れた catalog の受信は旧 cache を残し、直せば再び受信できる", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(world.homeA, world.sourceA, "受信する学び", SENTINEL);
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);
    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await runShareCli(["receive"], execB);
    const good = await showPersonal(world.homeB, world.sourceB);
    ok(good.includes(SENTINEL), good);

    const transport = transportFor(world, world.homeA);
    const tip = await catalogTip(world);
    const tree = await transport.readTree({
      destinationId: "personal",
      ref: LEARNINGS_CATALOG_BRANCH,
      tip,
      maxBytes: 16 * 1024 * 1024,
    });
    ok(tree.ok);
    if (!tree.ok) return;
    const malformed = tree.value.records.map((record) =>
      record.path === "learnings/state.json"
        ? { ...record, bytes: new TextEncoder().encode('{"version":99}') }
        : record,
    );
    const published = await transport.publishTree({
      destinationId: "personal",
      ref: LEARNINGS_CATALOG_BRANCH,
      expectedTip: tip,
      records: malformed,
      message: "broken catalog fixture",
    });
    ok(published.ok);

    const failed = await runShareCli(["receive"], execB);
    strictEqual(failed.exitCode, 2, failed.stdout);
    ok(/受信できなかった/.test(failed.stderr), failed.stderr);
    const stillOld = await showPersonal(world.homeB, world.sourceB);
    ok(stillOld.includes(SENTINEL), "旧 cache を残す");

    // 元の tree を公開し直せば受信できる。
    const restored = await transport.publishTree({
      destinationId: "personal",
      ref: LEARNINGS_CATALOG_BRANCH,
      expectedTip: published.ok ? published.value.tip : tip,
      records: tree.value.records,
      message: "restore catalog fixture",
    });
    ok(restored.ok);
    const recovered = await runShareCli(["receive"], execB);
    strictEqual(recovered.exitCode, 0, recovered.stderr);
  });

  it("壊れた journal は transaction を拒否し、本文を書き換えない", async () => {
    const world = makeWorld();
    const storeA = await initialize(world.homeA, world.sourceA, MACHINE_A);
    await addLearning(world.homeA, world.sourceA, "残る学び", "残る本文");
    const repoFile = join(storeA, "repos", keyToFileName(PERSONAL_REPO));
    const before = readFileSync(repoFile, "utf8");

    const journalDir = join(storeA, "collection-journal");
    const journalFile = filesIn(journalDir)[0];
    ok(journalFile !== undefined);
    writeFileSync(journalFile!, "{ not a journal\n", "utf8");
    git(world.homeA, storeA, ["add", "-A"]);
    git(world.homeA, storeA, ["commit", "-q", "-m", "corrupt journal fixture"]);

    const collected = await runShareCli(
      ["collect", "--initial-import"],
      shareDeps(world, world.homeA, world.sourceA),
    );
    strictEqual(collected.exitCode, 2, collected.stdout);
    ok(/journal/.test(collected.stderr), collected.stderr);
    strictEqual(pendingEvents(world.homeA).length, 0);
    strictEqual(readFileSync(repoFile, "utf8"), before, "本文は変わらない");
  });
});

function parseStatus(text: string): {
  destination: {
    pending: string[];
    sent: number;
    receipts: { accepted: number };
  } | null;
} {
  return JSON.parse(text) as {
    destination: {
      pending: string[];
      sent: number;
      receipts: { accepted: number };
    } | null;
  };
}

async function catalogTip(world: World): Promise<string> {
  const ref = await transportFor(world, world.homeA).readRef({
    destinationId: "personal",
    ref: LEARNINGS_CATALOG_BRANCH,
  });
  ok(ref.ok);
  if (!ref.ok || ref.value.tip === null)
    throw new Error("catalog tip is missing");
  return ref.value.tip;
}
