import { ok, strictEqual } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  processAdoptedText,
  runShareCli,
  type ShareCliDeps,
} from "../../cli/learnings-share.ts";
import { runLearningsCli } from "../../cli/learnings.ts";
import { serializeLearningsFile } from "../../lib/agent-learnings/core/learnings-file.ts";
import type { RunGit } from "../../lib/run-git.ts";
import { machineIdPath } from "../../lib/agent-collection/journal.ts";

// 移行の材料は HEAD の確定 blob。entry 0 件の正しいファイルを返す。
const EMPTY_STORE_FILE = serializeLearningsFile({
  format: 2,
  key: "github.com/acme/app",
  readOnly: false,
  entries: [],
});

const CONFIG = {
  version: 1,
  learningsEnabled: true,
  destinations: [
    {
      id: "company",
      feedbackRepo: null,
      learningsRepo: "github.com/acme/learnings",
      authProfile: "work",
    },
  ],
  authProfiles: {
    work: {
      kind: "token-env",
      host: "github.com",
      expectedLogin: "octocat",
      tokenEnv: "WORK_TOKEN",
    },
  },
  routes: [{ sourceOwner: "github.com/acme", destination: "company" }],
};

// storeFile: HEAD に repo の学びのファイルがあるか（present）、無いか（absent）、
// 一覧そのものが読めないか（unreadable）。
const gitWith =
  (storeFile: "present" | "absent" | "unreadable"): RunGit =>
  (args, cwd) => {
    if (args[0] === "config")
      return { ok: true, stdout: "https://github.com/acme/app.git" };
    if (args[0] === "rev-parse") return { ok: true, stdout: `${cwd}/.git` };
    const path = args[args.length - 1] ?? "";
    // 学びのファイルの有無だけを答える（履歴の読み取りは store が git でないので失敗のまま）。
    if (args.includes("ls-tree") && path.startsWith("repos/")) {
      if (storeFile === "unreadable") return { ok: false, status: 128 };
      return { ok: true, stdout: storeFile === "present" ? `${path}\n` : "" };
    }
    // store の確定 blob（移行の材料）。entry 0 件のファイルを返す。
    if (args.includes("show")) return { ok: true, stdout: EMPTY_STORE_FILE };
    return { ok: false, status: 128 };
  };
const git = gitWith("present");

type Env = { root: string; home: string; repo: string; store: string };

async function withEnv(fn: (env: Env) => Promise<void>): Promise<void> {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-collection-cli-")),
  );
  const home = join(root, "home");
  const repo = join(root, "repo");
  const store = join(home, ".local/share/agent-learnings");
  mkdirSync(join(home, ".config/agent-collection"), { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(store, { recursive: true });
  writeFileSync(
    join(home, ".config/agent-collection/config.json"),
    JSON.stringify(CONFIG),
  );
  try {
    await fn({ root, home, repo, store });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const depsOf = (env: Env, human: boolean): ShareCliDeps => ({
  cwd: env.repo,
  home: env.home,
  store: env.store,
  now: new Date("2026-11-11T00:00:00Z"),
  runGit: git,
  human,
});

describe("share cli", () => {
  it("help と route は通信せず 0、未知の subcommand は 1", () =>
    withEnv(async (env) => {
      const help = await runShareCli([], depsOf(env, false));
      strictEqual(help.exitCode, 0);
      ok(help.stdout.includes("share <command>"));
      const route = await runShareCli(["route"], depsOf(env, false));
      strictEqual(route.exitCode, 0);
      ok(route.stdout.includes("routed"));
      const unknown = await runShareCli(["nope"], depsOf(env, false));
      strictEqual(unknown.exitCode, 1);
      // 通信の設定が無いまま receive は未完了（2）。machine ID も作らない。
      const receive = await runShareCli(["receive"], depsOf(env, false));
      strictEqual(receive.exitCode, 2);
      ok(!existsSync(machineIdPath(env.store)));
    }));

  it("migrate は既定 dry-run で何も書かず、--apply は人だけ", () =>
    withEnv(async (env) => {
      const dry = await runShareCli(["migrate"], depsOf(env, true));
      // store が git ではないので履歴を読めない = 未完了（2）。dry-run でも何も書かない。
      strictEqual(dry.exitCode, 2);
      ok(dry.stderr.includes("履歴"));
      ok(!existsSync(machineIdPath(env.store)));
      ok(!existsSync(join(env.store, "collection-journal")));
      ok(!existsSync(join(env.store, "collection-proposals")));
      const apply = await runShareCli(["migrate", "--apply"], {
        ...depsOf(env, false),
        humanFailures: ["stdout-not-tty", "agent-env:AI_AGENT"],
      });
      strictEqual(apply.exitCode, 1);
      ok(apply.stderr.includes("人が明示"));
      ok(apply.stderr.includes("stdout-not-tty, agent-env:AI_AGENT"));
    }));

  it("migrate は学びのファイルがない repo を 0 件として扱い、一覧を読めない store は読めないと言う", () =>
    withEnv(async (env) => {
      // ファイルが無い: 学びの読み込みは 0 件で進み、次の履歴の段で止まる。
      const absent = await runShareCli(["migrate"], {
        ...depsOf(env, true),
        runGit: gitWith("absent"),
      });
      ok(!absent.stderr.includes("確定した学びを読めない"), absent.stderr);
      ok(absent.stderr.includes("履歴"), absent.stderr);
      const unreadable = await runShareCli(["migrate"], {
        ...depsOf(env, true),
        runGit: gitWith("unreadable"),
      });
      strictEqual(unreadable.exitCode, 1);
      ok(unreadable.stderr.includes("確定した学びを読めない"));
    }));

  it("共有への変更は sandbox からは保留し、宛先つき ID をローカル変更にしない", () =>
    withEnv(async (env) => {
      const reference = "company:L-000000000001";
      for (const command of ["withdraw", "restore", "propose"] as const) {
        const result = await runShareCli(
          [command, reference, "--revision=1"],
          depsOf(env, false),
        );
        strictEqual(result.exitCode, 2, command);
        ok(result.stderr.includes("保留"), command);
      }
      // inbox の schema を広げていない（依頼ファイルを作らない）
      ok(!existsSync(join(env.store, ".state/codex/inbox")));
      const legacy = await runLearningsCli(["remove", reference], {
        cwd: env.repo,
        home: env.home,
        now: new Date("2026-11-11T00:00:00Z"),
        readerEnv: undefined,
        isTty: false,
        agentEnv: true,
        feedbackReader: "codex",
        lockWaitMs: 50,
        runGit: git,
        confirm: async () => false,
      });
      strictEqual(legacy.exitCode, 2);
      ok(legacy.stderr.includes("保留"));
      ok(!existsSync(join(env.store, ".state/codex/inbox")));
    }));

  it("共有 cache がないときの宛先つき操作は未完了（2）で、ローカルは変えない", () =>
    withEnv(async (env) => {
      const tag = await runLearningsCli(
        ["tag", "company:L-000000000001", "--on=session", "--revision=1"],
        {
          cwd: env.repo,
          home: env.home,
          now: new Date("2026-11-11T00:00:00Z"),
          readerEnv: undefined,
          isTty: true,
          agentEnv: false,
          feedbackReader: "unknown",
          lockWaitMs: 50,
          runGit: git,
          confirm: async () => true,
        },
      );
      strictEqual(tag.exitCode, 2);
      ok(tag.stderr.includes("共有 cache"));
      const merge = await runShareCli(
        [
          "merge",
          "--source=company:L-000000000001",
          "--target=company:L-000000000002",
          "--source-revision=1",
          "--target-revision=1",
        ],
        depsOf(env, true),
      );
      strictEqual(merge.exitCode, 2);
      ok(merge.stderr.includes("共有 cache"));
    }));
});

describe("share process の採用結果の表示", () => {
  it("上限で次回に回した event があれば、残りの件数と次の一手を出す", () => {
    const text = processAdoptedText("personal", {
      receipts: Array.from({ length: 98 }),
      deferred: Array.from({ length: 2 }),
      skipped: Array.from({ length: 72 }),
    });
    strictEqual(
      text,
      "採用した: personal +100 receipts（deferred 2）\n" +
        "  残り 72 件: 1 回の上限（100 件）に達したので次回に回した\n" +
        "  next: share process をもう一度実行する（--machine を付けたときは同じ指定で）\n",
    );
  });

  it("残りが無ければ採用の行だけを出す", () => {
    strictEqual(
      processAdoptedText("personal", {
        receipts: Array.from({ length: 72 }),
        deferred: [],
        skipped: [],
      }),
      "採用した: personal +72 receipts（deferred 0）\n",
    );
  });
});
