import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import { createGitTransport } from "../../lib/agent-collection/git-transport.ts";
import { LEARNINGS_CATALOG_BRANCH } from "../../lib/agent-collection/types.ts";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { after, it } from "node:test";
import {
  createShareExecution,
  runShareCli,
  type ShareCliDeps,
  type ShareExecution,
} from "../../cli/learnings-share.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import {
  nodeConfigIo,
  machineIdPath,
} from "../../lib/agent-collection/journal.ts";
import { defaultStoreDir } from "../../lib/agent-learnings/core/store.ts";
import { serializeCollectionEvent } from "../../lib/agent-collection/events.ts";
import {
  learningsInboxBranch,
  learningsInboxEventPath,
} from "../../lib/agent-collection/paths.ts";
import {
  type GitTransportOutcome,
  type ListInboxesResult,
  type RemoteTreeRecord,
  type PublishTreeRequest,
} from "../../lib/agent-collection/types.ts";
import {
  MACHINE_ID,
  OTHER_MACHINE_ID,
  REPO_KEY,
  destinationRefFor,
  personalGhtknConfigDocument,
  personalTokenConfigDocument,
  makePutEvent,
  makeSourceEntry,
  makeUuid,
} from "../support/agent-collection-fixtures.ts";
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "al-network-")));
  roots.push(home);
  const file = join(home, ".config/agent-collection/config.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(personalTokenConfigDocument()));
  const loaded = loadCollectionConfig({ home, io: nodeConfigIo() });
  ok(loaded.ok);
  const dest = loaded.config.destinations.find((d) => d.id === "personal");
  ok(dest);
  const store = defaultStoreDir(home);
  const trees = new Map<
    string,
    { tip: string; records: readonly RemoteTreeRecord[] }
  >();
  const publishes: PublishTreeRequest[] = [];
  let beforeRead: (() => void) | null = null;
  let beforeAuth: (() => void) | null = null;
  let listCalls = 0;
  let authorizeResult: { ok: true } | { ok: false; reason: string } = {
    ok: true,
  };
  let listOverride: GitTransportOutcome<ListInboxesResult> | null = null;
  const execution: ShareExecution = {
    authorize: async () => {
      beforeAuth?.();
      return authorizeResult;
    },
    transport: {
      readRef: async (request) => {
        const tree = trees.get(request.ref);
        return tree
          ? { ok: true, value: { ref: request.ref, tip: tree.tip } }
          : { ok: false, error: { kind: "missing-ref", ref: request.ref } };
      },
      listInboxes: async () => {
        listCalls += 1;
        if (listOverride !== null) return listOverride;
        const prefix = "agent-learnings/inbox/";
        const machines = [...trees.keys()]
          .filter((ref) => ref.startsWith(prefix))
          .map((ref) => ref.slice(prefix.length))
          .sort();
        return { ok: true, value: { machines, ignored: 0 } };
      },
      readTree: async (request) => {
        beforeRead?.();
        const tree = trees.get(request.ref);
        return tree
          ? {
              ok: true,
              value: { ref: request.ref, tip: tree.tip, records: tree.records },
            }
          : { ok: false, error: { kind: "missing-ref", ref: request.ref } };
      },
      publishTree: async (request) => {
        publishes.push(request);
        const tip = String(publishes.length + 10).padStart(40, "0");
        trees.set(request.ref, { tip, records: request.records });
        return { ok: true, value: { tip, ref: request.ref } };
      },
    },
  };
  const deps: ShareCliDeps = {
    cwd: "/work/dotfiles",
    home,
    store,
    now: new Date("2026-11-12T00:00:00Z"),
    runGit: (args, cwd) =>
      args[0] === "config"
        ? { ok: true, stdout: "https://github.com/berlysia/dotfiles.git" }
        : args[0] === "rev-parse"
          ? { ok: true, stdout: cwd + "/.git" }
          : { ok: true, stdout: "" },
    human: true,
    execution,
  };
  const seed = (machine: string, n: number) => {
    const branch = learningsInboxBranch(machine);
    ok(branch.ok);
    const event = makePutEvent({
      destination: "personal",
      policyHash: dest.policyHash,
      eventId: makeUuid(n),
      sourceEntry: makeSourceEntry({
        machineId: machine,
        localId: `L-${String(n).padStart(12, "0")}`,
      }),
    });
    const path = learningsInboxEventPath(machine, event.eventId);
    ok(path.ok);
    trees.set(branch.branch, {
      tip: String(n).padStart(40, "0"),
      records: [
        {
          path: path.path,
          mode: "100644",
          bytes: Buffer.from(serializeCollectionEvent(event)),
        },
      ],
    });
  };
  return {
    home,
    store,
    deps,
    trees,
    publishes,
    seed,
    file,
    setBeforeRead: (fn: () => void) => {
      beforeRead = fn;
    },
    setBeforeAuth: (fn: () => void) => {
      beforeAuth = fn;
    },
    listCalls: () => listCalls,
    setAuthorizeResult: (
      result: { ok: true } | { ok: false; reason: string },
    ) => {
      authorizeResult = result;
    },
    setListOverride: (outcome: GitTransportOutcome<ListInboxesResult>) => {
      listOverride = outcome;
    },
  };
}
it("process explicitly selected two machines without local identity or source store", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 501);
  f.seed(OTHER_MACHINE_ID, 502);
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID, "--machine", OTHER_MACHINE_ID],
    f.deps,
  );
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  strictEqual(f.publishes.length, 1);
  ok(
    f.publishes[0]?.records.filter((r) =>
      r.path.startsWith("learnings/entries/"),
    ).length === 2,
  );
  ok(!existsSync(machineIdPath(f.store)));
});
const listFailure = (
  reason: string,
): GitTransportOutcome<ListInboxesResult> => ({
  ok: false,
  error: { kind: "io", operation: "listInboxes", reason },
});

it("process は --machine なしでリモートの inbox を列挙して全部処理する", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 601);
  f.seed(OTHER_MACHINE_ID, 602);
  const result = await runShareCli(["process"], f.deps);
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  strictEqual(f.listCalls(), 1);
  const expected = [MACHINE_ID, OTHER_MACHINE_ID].sort().join(", ");
  ok(
    result.stdout.includes(`端末: ${expected}（リモートから列挙）`),
    result.stdout,
  );
  strictEqual(f.publishes.length, 1);
  ok(
    f.publishes[0]?.records.filter((r) =>
      r.path.startsWith("learnings/entries/"),
    ).length === 2,
  );
});

it("process は新しい event が無くても、列挙した端末の行を出す", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 607);
  const first = await runShareCli(["process"], f.deps);
  strictEqual(first.exitCode, 0, first.stderr + first.stdout);
  const second = await runShareCli(["process"], f.deps);
  strictEqual(second.exitCode, 0, second.stderr + second.stdout);
  ok(second.stdout.includes("処理する event がない"), second.stdout);
  ok(
    second.stdout.includes(`端末: ${MACHINE_ID}（リモートから列挙）`),
    second.stdout,
  );
});

it("process は保存済みの端末 UUID が無くても列挙で進み、--machine を求めて失敗しない", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 603);
  ok(!existsSync(machineIdPath(f.store)));
  const result = await runShareCli(["process"], f.deps);
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  ok(!result.stderr.includes("--machine"), result.stderr);
});

it("process は形の合わない inbox を無視した件数だけを出し、名前を出さない", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 604);
  f.setListOverride({
    ok: true,
    value: { machines: [MACHINE_ID], ignored: 3 },
  });
  const result = await runShareCli(["process"], f.deps);
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  ok(
    result.stdout.includes("（形の合わない inbox branch を 3 本無視）"),
    result.stdout,
  );
});

it("process --machine は一覧を呼ばず、指定した端末だけを処理する", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 605);
  f.seed(OTHER_MACHINE_ID, 606);
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID],
    f.deps,
  );
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  strictEqual(f.listCalls(), 0);
  ok(!result.stdout.includes("リモートから列挙"), result.stdout);
  ok(
    f.publishes[0]?.records.filter((r) =>
      r.path.startsWith("learnings/entries/"),
    ).length === 1,
  );
});

it("process の --machine 2 本でも一覧を呼ばない", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 607);
  f.seed(OTHER_MACHINE_ID, 608);
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID, "--machine", OTHER_MACHINE_ID],
    f.deps,
  );
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  strictEqual(f.listCalls(), 0);
});

it("process は inbox が 1 本も無ければ何も publish せず終了コード 0", async () => {
  const f = setup();
  const result = await runShareCli(["process"], f.deps);
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  ok(result.stdout.includes("処理する inbox がない"), result.stdout);
  ok(!result.stdout.includes("端末:"), result.stdout);
  strictEqual(f.publishes.length, 0);
});

it("process の一覧が git の失敗なら publish せず終了コード 2", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 609);
  f.setListOverride(listFailure("git-failed"));
  const result = await runShareCli(["process"], f.deps);
  strictEqual(result.exitCode, 2, result.stdout);
  ok(result.stderr.includes("git-failed"), result.stderr);
  strictEqual(f.publishes.length, 0);
});

for (const reason of ["too-many-inboxes", "inbox-list-too-large"]) {
  it(`process の一覧が ${reason} なら publish せず終了コード 2 で --machine を案内する`, async () => {
    const f = setup();
    f.seed(MACHINE_ID, 610);
    f.setListOverride(listFailure(reason));
    const result = await runShareCli(["process"], f.deps);
    strictEqual(result.exitCode, 2, result.stdout);
    ok(result.stderr.includes(reason), result.stderr);
    ok(result.stderr.includes("--machine"), result.stderr);
    strictEqual(f.publishes.length, 0);
  });
}

it("process は authorize が失敗したら一覧を呼ばず終了コード 2", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 611);
  f.setAuthorizeResult({ ok: false, reason: "owner-mismatch" });
  const result = await runShareCli(["process"], f.deps);
  strictEqual(result.exitCode, 2, result.stderr);
  strictEqual(f.listCalls(), 0);
  strictEqual(f.publishes.length, 0);
});

it("process は資格情報が locked なら一覧を呼ばず next 行を出す", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 612);
  f.setAuthorizeResult({ ok: false, reason: "credentials-locked" });
  const result = await runShareCli(["process"], f.deps);
  strictEqual(result.exitCode, 2, result.stderr);
  ok(result.stderr.includes("next: keys gh unlock mine"), result.stderr);
  strictEqual(f.listCalls(), 0);
  strictEqual(f.publishes.length, 0);
});
it("collect dry-run does not create destination lock or machine identity", async () => {
  const f = setup();
  await runShareCli(["collect", "--dry-run"], f.deps);
  ok(!existsSync(machineIdPath(f.store)));
  ok(!existsSync(join(f.home, ".local/share/agent-collection")));
});
it("collector rechecks no-sync after reading remote inbox before publication", async () => {
  const f = setup();
  mkdirSync(join(f.store, ".git"), { recursive: true });
  f.seed(MACHINE_ID, 503);
  f.setBeforeRead(() =>
    writeFileSync(
      join(dirname(f.file), "no-sync.json"),
      JSON.stringify({ version: 1, repos: [REPO_KEY] }),
    ),
  );
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID],
    f.deps,
  );
  ok(result.exitCode !== 0, result.stdout);
  strictEqual(f.publishes.length, 0);
});
it("collector blocks configuration changes while authorization awaits", async () => {
  const f = setup();
  mkdirSync(join(f.store, ".git"), { recursive: true });
  f.seed(MACHINE_ID, 504);
  f.setBeforeAuth(() =>
    writeFileSync(
      f.file,
      JSON.stringify({
        ...personalTokenConfigDocument(),
        learningsEnabled: false,
      }),
    ),
  );
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID],
    f.deps,
  );
  ok(result.exitCode !== 0, result.stdout);
  strictEqual(f.publishes.length, 0);
});

it("shared edits reject entries from a different source before initializing identity", async () => {
  const f = setup();
  const loaded = loadCollectionConfig({ home: f.home, io: nodeConfigIo() });
  ok(loaded.ok);
  const dest = loaded.config.destinations.find((d) => d.id === "personal");
  ok(dest);
  const cached = await writeGeneration(
    { home: f.home },
    {
      destinationId: "personal",
      policyHash: dest.policyHash,
      catalogCommit: "a".repeat(40),
      catalog: {
        destinationId: "personal",
        ref: LEARNINGS_CATALOG_BRANCH,
        tip: "a".repeat(40),
        entries: [
          {
            sharedId: "L-123456789abc",
            revision: 1,
            sourceRepo: "github.com/berlysia/other",
            title: "foreign",
            body: "foreign source body",
            updated: "2026-11-12T00:00:00Z",
            src: null,
            why: null,
            on: null,
          },
        ],
        state: {
          version: 1,
          origins: [],
          aliases: [],
          tombstones: [],
          processedEvents: [],
        },
        receipts: [],
      },
    },
  );
  ok(cached.ok);
  const result = await runShareCli(
    ["propose", "personal:L-123456789abc", "--revision=1"],
    f.deps,
  );
  strictEqual(result.exitCode, 1, result.stderr);
  ok(!existsSync(machineIdPath(f.store)));
  ok(result.stderr.includes("source"));
});

// ---- ghtkn profile を通信の実体へ繋ぐ（起動は必要になった 1 回だけ） ------------
//
// createShareExecution は本物（ghtkn.ts の runGhtkn と gh）を通すので、PATH の先頭に
// 偽の ghtkn / gh を置いて数える。git は起動しない（transport を使わない経路だけ）。
const GHTKN_SENTINEL = "ghu_cli_9f3a";
const REAL_PATH = "/usr/bin:/bin";

/** 偽の ghtkn と gh を置いた環境。gh は宛先検証に要る 2 つの応答だけを返す。 */
function ghtknEnvironment(
  home: string,
  ghtknBody: string,
): { env: Record<string, string>; ghtknCalls: () => number } {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(home, "ghtkn-calls.log");
  const ghtkn = join(bin, "ghtkn");
  writeFileSync(
    ghtkn,
    `#!/bin/sh\necho "$GHTKN_BACKEND" >> "${log}"\n${ghtknBody}\n`,
  );
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "api user") echo berlysia ;;',
      // 宛先の検証は private・owner・書き込み権限を見る。
      '  "repo view") echo \'{"isPrivate":true,"owner":{"login":"berlysia"},"viewerPermission":"ADMIN"}\' ;;',
      "  *) echo '' ;;",
      "esac",
      "",
    ].join("\n"),
  );
  for (const script of [ghtkn, gh]) chmodSync(script, 0o700);
  return {
    env: { PATH: `${bin}:${REAL_PATH}`, HOME: home },
    ghtknCalls: () => {
      if (!existsSync(log)) return 0;
      return readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "").length;
    },
  };
}

/** ghtkn profile の設定を書いた home と、その設定から作った実行の実体。 */
function ghtknSetup(ghtknBody: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "al-ghtkn-")));
  roots.push(home);
  const file = join(home, ".config/agent-collection/config.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(personalGhtknConfigDocument()));
  const loaded = loadCollectionConfig({ home, io: nodeConfigIo() });
  ok(loaded.ok);
  const setup = ghtknEnvironment(home, ghtknBody);
  const deps: ShareCliDeps = {
    cwd: "/work/dotfiles",
    home,
    store: defaultStoreDir(home),
    now: new Date("2026-11-12T00:00:00Z"),
    runGit: (args) =>
      args[0] === "config"
        ? { ok: true, stdout: "https://github.com/berlysia/dotfiles.git" }
        : { ok: true, stdout: "" },
    human: true,
  };
  const execution = createShareExecution({
    home,
    env: { ...setup.env, GH_TOKEN: "parent-token" },
  });
  ok(execution);
  return { home, config: loaded.config, setup, deps, execution };
}

it("createShareExecution は作った時点で ghtkn を起動せず、最初の検証で 1 回だけ起動する", async () => {
  const f = ghtknSetup(`echo ${GHTKN_SENTINEL}`);
  strictEqual(f.setup.ghtknCalls(), 0);
  const destination = destinationRefFor(f.config, "personal", "learnings");
  const first = await f.execution.authorize(destination);
  strictEqual(first.ok, true);
  strictEqual(f.setup.ghtknCalls(), 1);
  // 2 回目以降は同じ AuthDeps の結果を使う（起動しない）。
  const second = await f.execution.authorize(destination);
  strictEqual(second.ok, true);
  strictEqual(f.setup.ghtknCalls(), 1);
});

it("createShareExecution の検証は ghtkn の失敗を理由コードで返す", async () => {
  const f = ghtknSetup('echo "ghtkn: the agent is locked" >&2\nexit 1');
  const destination = destinationRefFor(f.config, "personal", "learnings");
  const result = await f.execution.authorize(destination);
  strictEqual(result.ok, false);
  if (!result.ok) strictEqual(result.reason, "credentials-locked");
  strictEqual(f.setup.ghtknCalls(), 1);
});

it("通信しない share のコマンドは ghtkn を起動しない", async () => {
  const f = ghtknSetup(`echo ${GHTKN_SENTINEL}`);
  // store も repo も無いので collect・migrate は途中で止まる。ここで見るのは
  // 終了コードではなく、どのコマンドも token を取りに行かないこと。
  const runs: readonly (readonly [string[], number])[] = [
    [["status"], 0],
    [["route"], 0],
    [["collect", "--dry-run"], 2],
    [["migrate"], 1],
  ];
  for (const [argv, exitCode] of runs) {
    const result = await runShareCli(argv, {
      ...f.deps,
      execution: f.execution,
    });
    strictEqual(
      result.exitCode,
      exitCode,
      `${argv.join(" ")}: ${result.stderr}`,
    );
    strictEqual(f.setup.ghtknCalls(), 0, argv.join(" "));
  }
});

it("資格情報で止まった share の通信は未完了（2）で理由コードと次の一手を出す", async () => {
  const f = ghtknSetup('echo "ghtkn: the agent is locked" >&2\nexit 1');
  // 送る event を 1 件用意する（検証は pending を読んだ後、git の前に走る）。
  const { outboxPaths, writeOutboxEvent } =
    await import("../../lib/agent-collection/outbox.ts");
  const dest = f.config.destinations.find((value) => value.id === "personal");
  ok(dest);
  const paths = outboxPaths(f.home, "personal");
  ok(paths.ok);
  const event = makePutEvent({
    destination: "personal",
    policyHash: dest.policyHash,
    eventId: makeUuid(701),
  });
  const written = writeOutboxEvent(paths.paths, event);
  ok(written.ok, written.ok ? "" : written.reason);
  const result = await runShareCli(["send", "--destination", "personal"], {
    ...f.deps,
    execution: f.execution,
  });
  strictEqual(result.exitCode, 2, result.stderr);
  ok(result.stderr.includes("credentials-locked"), result.stderr);
  ok(result.stderr.includes("next: keys gh unlock mine"), result.stderr);
  // token らしき値は出さない。
  strictEqual(/gh[up]_[A-Za-z0-9]/.test(result.stdout + result.stderr), false);
});

it("transport の credential は宛先ごとに 1 回だけ引き、token を env でだけ渡す", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "al-cred-")));
  roots.push(home);
  const calls: {
    argv: readonly string[];
    env: Readonly<Record<string, string>>;
  }[] = [];
  const asked: string[] = [];
  const transport = createGitTransport({
    home,
    remotes: {
      personal: "https://github.com/berlysia/dotfiles-feedback.git",
      other: "https://example.com/acme/knowledge.git",
    },
    credentials: (destinationId) => {
      asked.push(destinationId);
      return destinationId === "personal"
        ? {
            ok: true as const,
            credential: {
              host: "github.com",
              username: "x-access-token",
              token: GHTKN_SENTINEL,
            },
          }
        : { ok: false as const, reason: "credentials-locked" };
    },
    env: { PATH: REAL_PATH },
    // 実 git は起動しない（渡された argv と env だけを見る）。
    runGit: async (call) => {
      calls.push({ argv: call.argv, env: call.env });
      return {
        code: 0,
        stdout: Buffer.alloc(0),
        stderr: "",
        timedOut: false,
      };
    },
  });
  // 作った時点では credential を引かない（使う宛先の分だけ、必要になってから）。
  deepStrictEqual(asked, []);
  const first = await transport.readRef({
    destinationId: "personal",
    ref: LEARNINGS_CATALOG_BRANCH,
  });
  const second = await transport.readRef({
    destinationId: "personal",
    ref: LEARNINGS_CATALOG_BRANCH,
  });
  strictEqual(first.ok, true);
  strictEqual(second.ok, true);
  deepStrictEqual(asked, ["personal"]);
  ok(calls.length > 0);
  const header = `Authorization: Basic ${Buffer.from(
    `x-access-token:${GHTKN_SENTINEL}`,
    "utf8",
  ).toString("base64")}`;
  ok(
    calls.some((call) => call.env["GIT_CONFIG_VALUE_0"] === header),
    "token が env で渡っていない",
  );
  for (const call of calls) {
    strictEqual(call.env["GIT_CONFIG_KEY_0"], "http.extraheader");
    // token は argv に出さない。
    strictEqual(call.argv.join(" ").includes(GHTKN_SENTINEL), false);
  }
  // 資格情報を用意できない宛先は、git を 1 つも起動せず auth で止める。
  const before = calls.length;
  const failed = await transport.readRef({
    destinationId: "other",
    ref: LEARNINGS_CATALOG_BRANCH,
  });
  strictEqual(failed.ok, false);
  if (!failed.ok) strictEqual(failed.error.kind, "auth");
  strictEqual(calls.length, before);
});

it("sync は人の判定なしでも process まで回し、process を直接打つときは人を要する", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 701);
  const agentDeps: ShareCliDeps = { ...f.deps, human: false };
  const direct = await runShareCli(["process"], agentDeps);
  strictEqual(direct.exitCode, 1, direct.stdout);
  ok(direct.stderr.includes("人が明示して"), direct.stderr);
  strictEqual(f.publishes.length, 0);
  const result = await runShareCli(["sync"], agentDeps);
  ok(result.stdout.includes("personal process: 0"), result.stdout);
  ok(!result.stdout.includes("personal receive:"), result.stdout);
  strictEqual(f.publishes.length, 1);
  const state = JSON.parse(
    readFileSync(
      join(f.home, ".local/share/agent-collection/personal/sync-state.json"),
      "utf8",
    ),
  ) as { stages: { stage: string }[] };
  deepStrictEqual(
    state.stages.map((s) => s.stage),
    ["collect", "send", "process"],
  );
});
