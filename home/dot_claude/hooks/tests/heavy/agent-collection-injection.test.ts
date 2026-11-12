import { ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import { collectionFileIo } from "../../lib/agent-collection/effective-view.ts";
import { buildSceneContext } from "../../lib/agent-learnings/claude/scene-context.ts";
import { buildSessionLearningsContext } from "../../lib/agent-learnings/claude/session-context.ts";
import { run as runCodex } from "../../lib/agent-learnings/codex/scene-hook.ts";
import { COMMON_KEY } from "../../lib/agent-learnings/core/learnings-file.ts";
import { parseInjectionLines } from "../../lib/agent-learnings/core/metrics.ts";
import {
  defaultStoreDir,
  ensureStateDirs,
  storePaths,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";
import { createRunGit } from "../../lib/run-git.ts";

// 合成データだけで、実在の学び・認証・remote を使わない。git は local の
// 読み取り（rev-parse / config）だけで、通信しない。

const REPO = "github.com/berlysia/foo";
const DEST = "solo";
const CMD_ID = "L-00000000aaa1";
const PATH_ID = "L-00000000aaa2";
const SESSION_ID = "L-00000000aaa3";
const TIP = "a".repeat(40);
const TIP_TOMBSTONE = "b".repeat(40);

const home = realpathSync(mkdtempSync(join(tmpdir(), "j6-injection-")));
const repo = join(home, "repo");
const stateRoot = home;
const store = defaultStoreDir(home);

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

mkdirSync(repo, { recursive: true });
mkdirSync(join(store, ".git"), { recursive: true });
mkdirSync(join(store, "repos"), { mode: 0o700 });
ensureStateDirs(store);
git(repo, ["init", "-q"]);
git(repo, ["remote", "add", "origin", `https://${REPO}.git`]);
mkdirSync(join(repo, "src"), { recursive: true });
writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
ok(
  writeLearnings(store, { format: 2, key: REPO, readOnly: false, entries: [] })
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
after(() => rmSync(home, { recursive: true, force: true }));

const runGit = createRunGit(5_000, { isolateGlobalConfig: true });

function writeConfig(learningsRepo = "github.com/berlysia/learnings"): string {
  const dir = join(home, ".config", "agent-collection");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      learningsEnabled: true,
      destinations: [
        { id: DEST, feedbackRepo: null, learningsRepo, authProfile: "work" },
      ],
      authProfiles: {
        work: {
          kind: "token-env",
          host: "github.com",
          expectedLogin: "berlysia",
          tokenEnv: "AGENT_COLLECTION_TOKEN",
        },
      },
      routes: [{ sourceRepo: REPO, destination: DEST }],
    }),
  );
  const loaded = loadCollectionConfig({ home, io: collectionFileIo });
  if (!loaded.ok) throw new Error(`config: ${loaded.reason}`);
  const destination = loaded.config.destinations.find(
    (entry) => entry.id === DEST,
  );
  if (destination === undefined) throw new Error("missing destination");
  return destination.policyHash;
}

function catalog(
  over: {
    tip?: string;
    tombstones?: readonly {
      sharedId: string;
      revision: number;
      eventId: string;
    }[];
    withdrawn?: boolean;
  } = {},
) {
  const tombstoneEvents = (over.tombstones ?? []).map((tombstone) => ({
    eventId: tombstone.eventId,
    hash: "c".repeat(64),
  }));
  return {
    destinationId: DEST,
    ref: "agent-learnings/catalog",
    tip: over.tip ?? TIP,
    entries:
      over.withdrawn === true
        ? []
        : [
            {
              sharedId: CMD_ID,
              revision: 1,
              sourceRepo: REPO,
              title: "共有のコマンド学び",
              body: "共有の本文。",
              updated: "2026-10-15T01:02:03Z",
              src: null,
              why: null,
              on: "cmd:git commit",
            },
            {
              sharedId: SESSION_ID,
              revision: 1,
              sourceRepo: REPO,
              title: "共有のセッション学び",
              body: "共有の本文。",
              updated: "2026-10-17T01:02:03Z",
              src: null,
              why: null,
              on: null,
            },
            {
              sharedId: PATH_ID,
              revision: 1,
              sourceRepo: REPO,
              title: "共有のパス学び",
              body: "共有の本文。",
              updated: "2026-10-16T01:02:03Z",
              src: null,
              why: null,
              on: "path:src/",
            },
          ],
    state: {
      version: 1 as const,
      origins: [],
      aliases: [],
      tombstones: over.tombstones ?? [],
      processedEvents: tombstoneEvents,
    },
    receipts: tombstoneEvents.map((event) => ({
      outcome: "rejected" as const,
      eventId: event.eventId,
      reason: "tombstone" as const,
    })),
  };
}

describe("plan-6 injection integration", () => {
  it("shares one effective view across Claude/Codex and session/scene paths", async () => {
    const policyHash = writeConfig();
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: DEST,
            policyHash,
            catalogCommit: TIP,
            catalog: catalog(),
          },
        )
      ).ok,
    );

    const session = await buildSessionLearningsContext({
      cwd: repo,
      home,
      runGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    ok(session?.includes("共有のセッション学び"), session ?? "null");
    // on が cmd/path の学びは SessionStart には出ない（既存の絞り込みのまま）
    strictEqual(session?.includes("共有のコマンド学び"), false);

    const pre = buildSceneContext({
      kind: "pre",
      command: "git commit -m x",
      home,
      cwd: repo,
      sessionId: "sess-pre",
      runGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    ok(pre?.includes("共有のコマンド学び"), pre ?? "null");

    const path = buildSceneContext({
      kind: "path",
      filePath: "src/a.ts",
      home,
      cwd: repo,
      sessionId: "sess-path",
      runGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    ok(path?.includes("共有のパス学び"), path ?? "null");

    const fail = buildSceneContext({
      kind: "fail",
      command: "git commit -m x",
      home,
      cwd: repo,
      sessionId: "sess-fail",
      runGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    ok(fail?.includes("共有のコマンド学び"), fail ?? "null");

    const codex = runCodex(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git commit -m x" },
        session_id: "sess-codex",
        cwd: repo,
      },
      { home, runGit, now: new Date("2026-10-22T00:00:00Z") },
    );
    ok(codex !== null);
    ok(
      codex.hookSpecificOutput.additionalContext.includes("共有のコマンド学び"),
    );

    // 記録は宛先つき参照を持つ（後の feedback が別 entry に付かない）
    const log = readFileSync(storePaths(store).injectionsLog, "utf8");
    ok(parseInjectionLines(log).lines.length >= 3);
    strictEqual(stateRoot.length > 0, true);
  });

  it("stops every automatic path after a tombstone is received", async () => {
    const policyHash = writeConfig();
    const written = await writeGeneration(
      { home },
      {
        destinationId: DEST,
        policyHash,
        catalogCommit: TIP_TOMBSTONE,
        catalog: catalog({
          tip: TIP_TOMBSTONE,
          withdrawn: true,
          tombstones: [
            {
              sharedId: CMD_ID,
              revision: 2,
              eventId: "00000000-0000-4000-8000-000000000001",
            },
            {
              sharedId: PATH_ID,
              revision: 2,
              eventId: "00000000-0000-4000-8000-000000000002",
            },
            {
              sharedId: SESSION_ID,
              revision: 2,
              eventId: "00000000-0000-4000-8000-000000000003",
            },
          ],
        }),
      },
    );
    if (!written.ok) throw new Error(`write: ${written.reason}`);

    const session = await buildSessionLearningsContext({
      cwd: repo,
      home,
      runGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    strictEqual(session, null);

    const pre = buildSceneContext({
      kind: "pre",
      command: "git commit -m x",
      home,
      cwd: repo,
      sessionId: "sess-tomb-pre",
      runGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    strictEqual(pre, null);

    const codex = runCodex(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git commit -m x" },
        session_id: "sess-tomb-codex",
        cwd: repo,
      },
      { home, runGit, now: new Date("2026-10-22T00:00:00Z") },
    );
    strictEqual(codex, null);
  });
});
