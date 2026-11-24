import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  buildSessionLearningsContext,
  buildWorkerSpawnSpec,
  jobInputFromHook,
  reconcileAtSessionStart,
} from "../../lib/agent-learnings/claude/session-context.ts";
import type { RunGit } from "../../lib/run-git.ts";
import {
  COMMON_KEY,
  type LearningEntry,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import { parseInjectionLines } from "../../lib/agent-learnings/core/metrics.ts";
import {
  appendLedgerRecord,
  ledgerPath,
  revisionOf,
} from "../../lib/agent-learnings/core/votes.ts";
import {
  defaultStoreDir,
  ensureStateDirs,
  storePaths,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";

describe("jobInputFromHook", () => {
  const base = { session_id: "s", transcript_path: "/t.jsonl", cwd: "/c" };
  it("uses the fixed compact reason for PreCompact", () => {
    deepStrictEqual(
      jobInputFromHook({ ...base, hook_event_name: "PreCompact" }),
      { ...base, reason: "compact" },
    );
  });
  it("keeps the SessionEnd reason", () => {
    deepStrictEqual(
      jobInputFromHook({
        ...base,
        hook_event_name: "SessionEnd",
        reason: "logout",
      }),
      { ...base, reason: "logout" },
    );
  });
});

describe("buildWorkerSpawnSpec", () => {
  it("passes only the allowlisted env, one fixed argument, the worker cwd, detached", () => {
    const spec = buildWorkerSpawnSpec("/h", {
      CLAUDECODE: "1",
      CLAUDE_CODE_PLUGIN_DIRS: "/p",
      PATH: "/bin",
      HOME: "/h",
    });
    strictEqual(spec.command, process.execPath);
    deepStrictEqual(spec.args, ["/h/.claude/scripts/learnings-worker.ts"]);
    deepStrictEqual(spec.env, { PATH: "/bin", HOME: "/h" });
    strictEqual(spec.cwd, "/h/.local/share/agent-learnings/.state/worker-cwd");
    strictEqual(spec.detached, true);
    strictEqual(spec.stdio, "ignore");
  });
});

describe("buildSessionLearningsContext injection records", () => {
  const KEY = "github.com/berlysia/foo";
  const roots: string[] = [];
  after(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  });
  const entry = (n: number, extra: Array<[string, string]>): LearningEntry => ({
    id: `L-${n.toString(16).padStart(12, "0")}`,
    title: `title ${n}`,
    body: `body ${n}`,
    seen: 1,
    repos: [KEY],
    updated: "2026-10-01T00:00:00Z",
    extra,
  });
  const git: RunGit = (args) => {
    if (args[0] === "config")
      return { ok: true, stdout: "https://github.com/berlysia/foo.git" };
    if (args[0] === "rev-parse") return { ok: true, stdout: "/work/r/.git" };
    return { ok: false, status: 1 };
  };
  function setup(entries: LearningEntry[]) {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "session-context-")));
    roots.push(home);
    const store = defaultStoreDir(home);
    mkdirSync(join(store, ".git"), { recursive: true });
    mkdirSync(join(store, "repos"), { mode: 0o700 });
    ensureStateDirs(store);
    ok(
      writeLearnings(store, { format: 2, key: KEY, readOnly: false, entries })
        .ok,
    );
    ok(
      writeLearnings(store, {
        format: 2,
        key: COMMON_KEY,
        readOnly: false,
        entries: [],
      }).ok,
    );
    return { home, store };
  }
  const run = (home: string, env?: Record<string, string | undefined>) =>
    buildSessionLearningsContext({
      cwd: "/work/r",
      home,
      runGit: git,
      now: new Date("2026-10-22T00:00:00Z"),
      env: env ?? {},
    });

  it("places an active deadline before a more frequently seen entry", async () => {
    const { home } = setup([
      { ...entry(1, []), seen: 9 },
      { ...entry(2, [["until", "2026-11-30"]]), seen: 0 },
    ]);
    const text = (await run(home)) ?? "";
    ok(text.indexOf("title 2") < text.indexOf("title 1"));
    ok(text.includes("title 2 (〜2026-11-30)"));
  });

  it("records untagged and session items as kind session and gives no feedback hint", async () => {
    const { home, store } = setup([
      entry(1, []),
      entry(2, [["on", "session"]]),
      entry(3, [["on", "cmd:git commit"]]),
    ]);
    const text = await run(home);
    ok(text !== null);
    // 開始時に出た学びは評価の対象外なので、案内を付けない
    ok(!text.includes("agent-learnings feedback"));
    const lines = parseInjectionLines(
      readFileSync(storePaths(store).injectionsLog, "utf8"),
    ).lines;
    deepStrictEqual(lines.map((l) => [l.id, l.kind, l.trigger]).sort(), [
      ["L-000000000001", "session", "untagged"],
      ["L-000000000002", "session", "session"],
    ]);
  });
  it("leaves expired entries out of the index, the scene-only count and the injection record", async () => {
    // run の now は 2026-10-22（時差で 1 日動いても 10-01 と 11-30 は境界に触れない）
    const { home, store } = setup([
      entry(1, [["until", "2026-11-30"]]),
      entry(2, [["until", "2026-10-01"]]),
      entry(3, [
        ["on", "cmd:git commit"],
        ["until", "2026-10-01"],
      ]),
      entry(4, [["until", "2026-13-40"]]),
    ]);
    const text = (await run(home)) ?? "";
    ok(text.includes("- [L-000000000001] title 1 (〜2026-11-30)\n"));
    for (const hidden of [
      "L-000000000002",
      "title 2",
      "title 3",
      "L-000000000004",
    ])
      ok(!text.includes(hidden), hidden);
    ok(!text.includes("他に "));
    const lines = parseInjectionLines(
      readFileSync(storePaths(store).injectionsLog, "utf8"),
    ).lines;
    deepStrictEqual(
      lines.map((l) => l.id),
      ["L-000000000001"],
    );
  });
  it("returns null when every entry is expired", async () => {
    const { home } = setup([entry(1, [["until", "2026-10-01"]])]);
    strictEqual(await run(home), null);
  });
  it("shows an index: headings and ids only, a show --id hint, and the scene-only count", async () => {
    const { home } = setup([
      entry(1, []),
      entry(2, [["on", "session"]]),
      entry(3, [["on", "cmd:git commit"]]),
      entry(4, [["on", "cmd:git push"]]),
    ]);
    const text = (await run(home)) ?? "";
    ok(text.includes("- [L-000000000001] title 1\n"));
    ok(text.includes("- [L-000000000002] title 2\n"));
    ok(!text.includes("L-000000000003"));
    ok(!text.includes("body "));
    ok(text.includes("他に 2 件"));
    ok(text.includes("agent-learnings show --id <id>"));
  });
  it("does not list archived ids in the injection", async () => {
    const { home, store } = setup([entry(1, [])]);
    mkdirSync(join(store, "archive"), { mode: 0o700 });
    writeFileSync(
      join(store, "archive", "common.md"),
      "---\nformat: 1\nkey: common\n---\n\n## [L-0000000000aa] archived title\n\narchived body\n",
    );
    const text = (await run(home)) ?? "";
    ok(!text.includes("L-0000000000aa"));
    ok(!text.includes("archived"));
  });
  it("adds the open proposal count after its common learning", async () => {
    const target = entry(4, []);
    const { home, store } = setup([]);
    ok(
      writeLearnings(store, {
        format: 2,
        key: COMMON_KEY,
        readOnly: false,
        entries: [target],
      }).ok,
    );
    ok(
      appendLedgerRecord(store, {
        v: 1,
        kind: "propose",
        id: "P-000000000001",
        target: target.id,
        rev: revisionOf(target),
        title: "corrected title",
        body: "corrected body",
        fact: "Repeated reports confirm the correction.",
        session: "s1",
        reader: "claude",
        repoKey: null,
        at: "2026-10-22T00:00:00.000Z",
      }).ok,
    );

    const text = await run(home);

    ok(text?.includes(`  修正案 1 件: agent-learnings show --id ${target.id}`));
  });
  it("keeps SessionStart output when the ledger has no valid JSON rows", async () => {
    const { home, store } = setup([entry(1, [])]);
    writeFileSync(ledgerPath(store), "not json\n");

    const text = await run(home);

    ok(text?.includes("] title 1\n"));
    ok(!text?.includes("body 1"));
    ok(!text?.includes("修正案"));
  });
  it("does not lock or commit when only unreachable reconcile work exists", async () => {
    const unreachable = setup([]);
    const target = entry(4, []);
    for (const session of ["s1", "s2"]) {
      ok(
        appendLedgerRecord(unreachable.store, {
          v: 1,
          kind: "vote",
          target: target.id as `L-${string}`,
          rev: revisionOf(target),
          fact: `fact ${session}`,
          session,
          reader: "claude",
          repoKey: null,
          at: "2026-10-22T00:00:00.000Z",
        }).ok,
      );
    }

    const inconsistent = setup([]);
    for (let n = 1; n <= 2; n++) {
      const targetEntry = entry(n, []);
      const appended = appendLedgerRecord(inconsistent.store, {
        v: 1,
        kind: "apply",
        id: `A-${n.toString().padStart(12, "0")}` as `A-${string}`,
        target: targetEntry.id as `L-${string}`,
        action: "retire",
        by: "votes",
        before: targetEntry,
        after: null,
        from: "common",
        to: "retired",
        evidence: [],
        at: "2026-10-22T00:00:00.000Z",
      });
      ok(appended.ok, appended.ok ? "" : appended.reason);
    }

    const lockCalls: string[] = [];
    const gitCalls: string[][] = [];
    const lock = async <T>(
      _stateDir: string,
      _options: { waitMs: number },
      work: () => T | Promise<T>,
    ) => {
      lockCalls.push("lock");
      return { ok: true as const, value: await work() };
    };
    const runGit: RunGit = (args) => {
      gitCalls.push([...args]);
      return { ok: true, stdout: "" };
    };

    await reconcileAtSessionStart(
      unreachable.store,
      new Date("2026-10-22T00:00:00.000Z"),
      runGit,
      lock,
    );
    await reconcileAtSessionStart(
      inconsistent.store,
      new Date("2026-10-22T00:00:00.000Z"),
      runGit,
      lock,
    );

    deepStrictEqual(lockCalls, []);
    deepStrictEqual(gitCalls, []);
  });
  it("does not create injections.log for a worker session", async () => {
    const { home, store } = setup([entry(1, [])]);
    strictEqual(await run(home, { AGENT_LEARNINGS_WORKER: "1" }), null);
    strictEqual(existsSync(storePaths(store).injectionsLog), false);
  });
  it(
    "returns the text when .state is read-only",
    { skip: process.getuid?.() === 0 },
    async () => {
      const { home, store } = setup([entry(1, [])]);
      chmodSync(storePaths(store).state, 0o500);
      try {
        ok((await run(home))?.includes("title 1"));
      } finally {
        chmodSync(storePaths(store).state, 0o700);
      }
    },
  );
});

// ---- 有効ビューの共有 cache を使う入口（plan-6 T2） ---------------------------

const SHARED_REPO = "github.com/berlysia/foo";
const SHARED_DEST = "solo";
const SHARED_ENTRY_ID = "L-00000000abcd";
const SHARED_TIP = "a".repeat(40);

function writeSharedCollection(
  home: string,
  on: string | null,
  learningsRepo = "github.com/berlysia/learnings",
): string {
  const dir = join(home, ".config", "agent-collection");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      learningsEnabled: true,
      destinations: [
        {
          id: SHARED_DEST,
          feedbackRepo: null,
          learningsRepo,
          authProfile: "work",
        },
      ],
      authProfiles: {
        work: {
          kind: "token-env",
          host: "github.com",
          expectedLogin: "berlysia",
          tokenEnv: "AGENT_COLLECTION_TOKEN",
        },
      },
      routes: [{ sourceRepo: SHARED_REPO, destination: SHARED_DEST }],
    }),
  );
  const loaded = loadCollectionConfig({ home, io: collectionFileIo });
  if (!loaded.ok) throw new Error(`config: ${loaded.reason}`);
  const destination = loaded.config.destinations.find(
    (entry) => entry.id === SHARED_DEST,
  );
  if (destination === undefined) throw new Error("missing destination");
  return destination.policyHash;
}

function sharedSnapshot(on: string | null, title = "共有のセッション学び") {
  return {
    destinationId: SHARED_DEST,
    ref: "agent-learnings/catalog",
    tip: SHARED_TIP,
    entries: [
      {
        sharedId: SHARED_ENTRY_ID,
        revision: 1,
        sourceRepo: SHARED_REPO,
        title,
        body: "共有の本文。",
        updated: "2026-10-15T01:02:03Z",
        src: null,
        why: null,
        on,
      },
    ],
    state: {
      version: 1 as const,
      origins: [],
      aliases: [],
      tombstones: [],
      processedEvents: [],
    },
    receipts: [],
  };
}

const sharedRunGit: RunGit = (args, cwd) => {
  if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
    return { ok: true, stdout: cwd };
  if (args[0] === "rev-parse") return { ok: true, stdout: `${cwd}/.git` };
  if (args[0] === "config")
    return { ok: true, stdout: "https://github.com/berlysia/foo.git" };
  return { ok: false, status: 1 };
};

describe("buildSessionLearningsContext with the effective view", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "session-shared-")));
  const cwd = join(home, "projects/r");
  const store = defaultStoreDir(home);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(store, ".git"), { recursive: true });
  mkdirSync(join(store, "repos"), { mode: 0o700 });
  ensureStateDirs(store);
  ok(
    writeLearnings(store, {
      format: 2,
      key: SHARED_REPO,
      readOnly: false,
      entries: [],
    }).ok,
  );
  ok(
    writeLearnings(store, {
      format: 2,
      key: COMMON_KEY,
      readOnly: false,
      entries: [],
    }).ok,
  );
  after(() => rmSync(home, { recursive: true, force: true }));

  it("injects shared entries and exposes the destination-qualified references", async () => {
    const policyHash = writeSharedCollection(home, null);
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: SHARED_DEST,
            policyHash,
            catalogCommit: SHARED_TIP,
            catalog: sharedSnapshot(null),
          },
        )
      ).ok,
    );
    const text = await buildSessionLearningsContext({
      cwd,
      home,
      runGit: sharedRunGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    ok(text?.includes("共有のセッション学び"), text ?? "null");
    const lines = parseInjectionLines(
      readFileSync(storePaths(store).injectionsLog, "utf8"),
    ).lines;
    strictEqual(
      lines.find((line) => line.id === SHARED_ENTRY_ID)?.ref,
      `${SHARED_DEST}:${SHARED_ENTRY_ID}`,
    );
    // 既存の SessionStart の記録 writer は items が {id, trigger} だけなので、
    // 宛先つき参照は API で渡す（J7a が writer へ ref を足して結線する）。
    const injection = loadEffectiveInjection({
      home,
      store,
      cwd,
      repoKey: SHARED_REPO,
      runGit: sharedRunGit,
    });
    deepStrictEqual(sessionInjectionReferences(injection), [
      { id: SHARED_ENTRY_ID, ref: `${SHARED_DEST}:${SHARED_ENTRY_ID}` },
    ]);
  });

  it("does not inject shared entries after the route policy changes", async () => {
    writeSharedCollection(home, null, "github.com/berlysia/learnings-v2");
    const text = await buildSessionLearningsContext({
      cwd,
      home,
      runGit: sharedRunGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    strictEqual(text, null);
  });
});

import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import { collectionFileIo } from "../../lib/agent-collection/effective-view.ts";
import {
  loadEffectiveInjection,
  sessionInjectionReferences,
} from "../../lib/agent-learnings/core/scene-inject.ts";
