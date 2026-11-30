import { repoFilePath } from "../../lib/agent-learnings/core/store.ts";
// plan-2 T1/T2: 実 CLI・inbox の確定変更が journal に入り、outbox へ変換されるまでの通し。
// 本物の一時 git store を使う（unit の runner は git を禁止している）。
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  collectLocal,
  type CollectLocalDeps,
} from "../../lib/agent-collection/collect-local.ts";
import {
  collectionJournalDir,
  ensureMachineId,
  scanJournal,
} from "../../lib/agent-collection/journal.ts";
import {
  listPendingEventIds,
  outboxPaths,
  readPendingEvent,
  type OutboxPaths,
} from "../../lib/agent-collection/outbox.ts";
import type { CollectionJournalEntry } from "../../lib/agent-collection/types.ts";
import { runLearningsCli } from "../../cli/learnings.ts";
import {
  drainInbox,
  writeInboxRequest,
} from "../../lib/agent-learnings/core/inbox.ts";
import {
  captureRepoLearningsChange,
  commitStore,
  committedEntryPayload,
  discardJournalTransactions,
  readLearnings,
  writeLearnings,
  type ShareEntryMutation,
} from "../../lib/agent-learnings/core/store.ts";
import type {
  LearningEntry,
  LearningsFile,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import type { RunGit } from "../../lib/run-git.ts";
import { store, withEnv } from "../support/agent-learnings-cli-fixture.ts";
import type { RunLearningsCliDeps } from "../../cli/learnings.ts";

const REPO_KEY = "github.com/foo/bar";
const DESTINATION = "acme";

// source は CLI の cwd（origin github.com/foo/bar）、destination は保存先。
const writeCollectorConfig = (
  home: string,
  destination = DESTINATION,
): void => {
  mkdirSync(join(home, ".config", "agent-collection"), { recursive: true });
  writeFileSync(
    join(home, ".config", "agent-collection", "config.json"),
    JSON.stringify({
      version: 1,
      learningsEnabled: true,
      authProfiles: {
        acme: {
          kind: "token-env",
          host: "github.com",
          expectedLogin: "octocat",
          tokenEnv: "ACME_GH_TOKEN",
        },
      },
      destinations: [
        {
          id: destination,
          feedbackRepo: null,
          learningsRepo: "github.com/different-org/knowledge",
          authProfile: "acme",
        },
      ],
      routes: [{ sourceRepo: REPO_KEY, destination }],
    }),
  );
};

const journalEntries = (storeDir: string): CollectionJournalEntry[] => {
  const scanned = scanJournal(storeDir);
  ok(scanned.ok);
  deepStrictEqual(scanned.invalid, []);
  return [...scanned.entries];
};

const outbox = (home: string, destination = DESTINATION): OutboxPaths => {
  const paths = outboxPaths(home, destination);
  ok(paths.ok);
  return paths.paths;
};

const collectDeps = (
  deps: RunLearningsCliDeps,
  patch: Partial<CollectLocalDeps> = {},
): CollectLocalDeps => {
  const storeDir = store(deps);
  const machine = ensureMachineId(storeDir);
  ok(machine.ok);
  return {
    store: storeDir,
    home: deps.home,
    machineId: machine.machineId,
    runGit: deps.runGit,
    readCommittedPayload: committedEntryPayload,
    dryRun: false,
    initialImportApproved: true,
    ...patch,
  };
};

// HEAD の commit ではなく、確定済みの tree 全体に journal があるかを見る。
const committedJournalPaths = (storeDir: string): string[] =>
  execFileSync("git", [
    "-C",
    storeDir,
    "ls-tree",
    "-r",
    "--name-only",
    "HEAD",
    "--",
    "collection-journal",
  ])
    .toString()
    .split("\n")
    .filter((path) => path.startsWith("collection-journal/"));

const committedFile = (storeDir: string, path: string): string =>
  execFileSync("git", ["-C", storeDir, "show", `HEAD:${path}`], {
    encoding: "utf8",
  });

const entriesOf = (storeDir: string): LearningEntry[] => {
  const file = readLearnings(storeDir, REPO_KEY);
  ok(file.ok);
  return file.value.entries;
};

const seedEntries = (storeDir: string, entries: LearningEntry[]): void => {
  const file: LearningsFile = {
    format: 2,
    key: REPO_KEY,
    readOnly: false,
    entries,
  };
  ok(writeLearnings(storeDir, file).ok);
  const committed = commitStore(storeDir, "learnings: seed", execFileSyncGit);
  ok(committed.ok);
};

// store の初期 commit 用（CLI と同じ runGit を import したくない箇所で使う）
const execFileSyncGit: RunGit = (args, cwd) => {
  try {
    const stdout = execFileSync("git", [...args], { cwd, encoding: "utf8" });
    return { ok: true, stdout };
  } catch {
    return { ok: false, status: 1 };
  }
};

const makeEntry = (n: number, body = `body ${n}`): LearningEntry => ({
  id: `L-${n.toString(16).padStart(12, "0")}`,
  title: `title ${n}`,
  body,
  seen: 0,
  repos: [REPO_KEY],
  updated: "2026-10-15T00:00:00Z",
  extra: [],
});

describe("capture: entries with until are never sent", () => {
  it("add --until creates no journal transaction, while a plain add does and a later until adds none", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const timed = await runLearningsCli(
        ["add", "--title=timed", "--body=until を使う", "--until=2999-01-01"],
        deps,
      );
      strictEqual(timed.exitCode, 0, timed.stderr);
      strictEqual(journalEntries(storeDir).length, 0);
      strictEqual(committedJournalPaths(storeDir).length, 0);

      // 同じ設定の同期が有効であること（until が無い add は journal を作る）
      const plain = await runLearningsCli(
        ["add", "--title=plain", "--body=plain を使う"],
        deps,
      );
      strictEqual(plain.exitCode, 0, plain.stderr);
      const entries = journalEntries(storeDir);
      strictEqual(entries.length, 1);
      strictEqual(entries[0]?.operation, "add");

      // 後から until を付けても、新しい送信は作らない
      const timedLater = await runLearningsCli(
        ["until", plain.stdout.trim(), "2999-01-01"],
        deps,
      );
      strictEqual(timedLater.exitCode, 0, timedLater.stderr);
      strictEqual(journalEntries(storeDir).length, 1);
    }));
  it("captureRepoLearningsChange drops every operation on an until entry and keeps the others in the same call", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const timed: LearningEntry = {
        ...makeEntry(1),
        extra: [["until", "2999-01-01"]],
      };
      const plain = makeEntry(2);
      for (const operation of ["add", "update", "remove"] as const) {
        const r = captureRepoLearningsChange({
          store: storeDir,
          home: deps.home,
          repoKey: REPO_KEY,
          runGit: deps.runGit,
          mutations: [{ entry: timed, operation }],
        });
        ok(r.ok);
        strictEqual(r.transactionIds.length, 0, operation);
      }
      strictEqual(journalEntries(storeDir).length, 0);
      const mixed = captureRepoLearningsChange({
        store: storeDir,
        home: deps.home,
        repoKey: REPO_KEY,
        runGit: deps.runGit,
        mutations: [
          { entry: timed, operation: "add" },
          { entry: plain, operation: "add" },
        ],
      });
      ok(mixed.ok);
      const sent = journalEntries(storeDir);
      strictEqual(sent.length, 1);
      strictEqual(sent[0]?.localId, plain.id);
    }));
});

describe("capture: CLI writers", () => {
  it("a failed commit repeats the same transaction and never duplicates the event", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const failing: RunGit = (args, cwd) =>
        args.includes("commit")
          ? { ok: false, status: 1 }
          : deps.runGit(args, cwd);
      const failed = await runLearningsCli(
        ["add", "--title=t", "--body=b を使う"],
        { ...deps, runGit: failing },
      );
      strictEqual(failed.exitCode, 3);
      const first = journalEntries(storeDir);
      strictEqual(first.length, 1);
      strictEqual(first[0]?.operation, "add");
      strictEqual(first[0]?.route.kind, "routed");
      ok(
        !existsSync(join(storeDir, ".git", "refs", "heads", "master")) ||
          committedJournalPaths(storeDir).length === 0,
      );

      // 同じ本文のまま retry（同じ localId・同じ操作・同じ payload hash）
      const entry = entriesOf(storeDir)[0];
      ok(entry !== undefined);
      const mutations: ShareEntryMutation[] = [{ entry, operation: "add" }];
      const retried = captureRepoLearningsChange({
        store: storeDir,
        home: deps.home,
        repoKey: REPO_KEY,
        runGit: deps.runGit,
        mutations,
      });
      ok(retried.ok);
      strictEqual(retried.transactionIds[0], first[0]?.transactionId);
      strictEqual(journalEntries(storeDir).length, 1);

      ok(commitStore(storeDir, "learnings: add retry", deps.runGit).ok);
      const journalPath = committedJournalPaths(storeDir)[0] ?? "";
      ok(journalPath !== "");
      const collected = collectLocal(collectDeps(deps));
      ok(collected.ok);
      strictEqual(collected.report.written.length, 1);
      const eventId =
        first[0]?.route.kind === "routed" ? first[0].route.eventId : "";
      deepStrictEqual(listPendingEventIds(outbox(deps.home)), {
        ok: true,
        ids: [eventId],
      });
    }));

  it("writes put/put/withdraw events for add, tag and remove with a chained sequence", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);

      const added = await runLearningsCli(
        ["add", "--title=bunfig", "--body=preload に書く"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const id = added.stdout.trim();
      ok(id.startsWith("L-"));
      const dry = collectLocal(collectDeps(deps, { dryRun: true }));
      ok(dry.ok);
      strictEqual(dry.report.wouldWrite.length, 1);

      const tagged = await runLearningsCli(["tag", id, "--on=cmd:git"], deps);
      strictEqual(tagged.exitCode, 0, tagged.stderr);
      const removed = await runLearningsCli(["remove", id], deps);
      strictEqual(removed.exitCode, 0, removed.stderr);

      // journal のファイル名は transactionId なので、操作ごとに引く。
      const journals = journalEntries(storeDir);
      deepStrictEqual(journals.map((entry) => entry.operation).sort(), [
        "add",
        "remove",
        "retag",
      ]);
      const byOperation = (operation: string): CollectionJournalEntry => {
        const found = journals.find((entry) => entry.operation === operation);
        ok(found !== undefined, operation);
        return found;
      };
      const addJournal = byOperation("add");
      const tagJournal = byOperation("retag");
      const removeJournal = byOperation("remove");
      ok(addJournal.route.kind === "routed");
      ok(tagJournal.route.kind === "routed");
      ok(removeJournal.route.kind === "routed");
      strictEqual(addJournal.route.sequence, 1);
      strictEqual(tagJournal.route.sequence, 2);
      strictEqual(removeJournal.route.sequence, 3);
      strictEqual(tagJournal.route.previousEventId, addJournal.route.eventId);
      deepStrictEqual(removeJournal.route.expected, {
        kind: "after-event",
        eventId: tagJournal.route.eventId,
      });
      // journal は本文と同じ commit にある
      strictEqual(committedJournalPaths(storeDir).length, 3);
      ok(
        committedFile(
          storeDir,
          `collection-journal/${tagJournal.transactionId}.json`,
        ).includes("retag"),
      );

      const collected = collectLocal(collectDeps(deps));
      ok(collected.ok);
      deepStrictEqual(collected.report.written, [
        addJournal.route.eventId,
        tagJournal.route.eventId,
        removeJournal.route.eventId,
      ]);
      const paths = outbox(deps.home);
      const tagRead = readPendingEvent(paths, tagJournal.route.eventId);
      ok(tagRead.ok);
      strictEqual(tagRead.event.kind, "put");
      if (tagRead.event.kind === "put")
        deepStrictEqual(tagRead.event.payload.on, "cmd:git");
      if (tagRead.event.kind === "put") {
        strictEqual(tagRead.event.payload.title, "bunfig");
        strictEqual(tagRead.event.payload.body, "preload に書く");
      }
      const withdrawRead = readPendingEvent(paths, removeJournal.route.eventId);
      ok(withdrawRead.ok);
      strictEqual(withdrawRead.event.kind, "withdraw");
      strictEqual(withdrawRead.event.sequence, 3);
    }));

  it("does not capture a common add even when the cwd is a company repo", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const added = await runLearningsCli(
        ["add", "--common", "--title=共通", "--body=全 repo で読む"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      // common の変更は journal を持たない（cwd から common の宛先を推定しない）
      strictEqual(existsSync(collectionJournalDir(storeDir)), false);
      const collected = collectLocal(collectDeps(deps));
      ok(collected.ok);
      deepStrictEqual(collected.report.written, []);
      deepStrictEqual(listPendingEventIds(outbox(deps.home)), {
        ok: true,
        ids: [],
      });
    }));

  it("treats an eviction as an eviction and promote/rekey as unrouted, never a withdrawal", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      // 上限（40 件）まで埋めてから add し、追い出しを起こす
      seedEntries(
        storeDir,
        Array.from({ length: 40 }, (_, i) => makeEntry(i + 1)),
      );
      const added = await runLearningsCli(
        ["add", "--title=新しい", "--body=追い出しを起こす"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const afterAdd = journalEntries(storeDir);
      // 追い出しは evict journal として残る（remove = withdraw にはしない）。
      const evictedJournal = afterAdd.find(
        (entry) => entry.operation === "evict",
      );
      ok(evictedJournal !== undefined, "eviction has an evict journal");
      deepStrictEqual(evictedJournal.route, {
        kind: "unrouted",
        reason: "local-only",
      });
      deepStrictEqual(evictedJournal.move, {
        fromRepoKey: REPO_KEY,
        toRepoKey: "archive",
      });
      deepStrictEqual(
        afterAdd.filter((entry) => entry.operation === "remove"),
        [],
        "evicted entries are not journaled as remove",
      );
      ok(afterAdd.some((entry) => entry.operation === "add"));

      const promoted = await runLearningsCli(
        ["promote", added.stdout.trim()],
        deps,
      );
      strictEqual(promoted.exitCode, 0, promoted.stderr);
      const rekeyed = await runLearningsCli(
        ["rekey", REPO_KEY, "github.com/foo/baz"],
        deps,
      );
      strictEqual(rekeyed.exitCode, 0, rekeyed.stderr);

      const journals = journalEntries(storeDir);
      const promotedJournal = journals.find(
        (entry) => entry.operation === "promote",
      );
      ok(promotedJournal !== undefined);
      strictEqual(promotedJournal.route.kind, "unrouted");
      deepStrictEqual(promotedJournal.move, {
        fromRepoKey: REPO_KEY,
        toRepoKey: "common",
      });
      const rekeyJournals = journals.filter(
        (entry) => entry.operation === "rekey",
      );
      ok(rekeyJournals.length > 0);
      for (const journal of rekeyJournals) {
        deepStrictEqual(journal.route, {
          kind: "unrouted",
          reason: "rekey-pending",
        });
        deepStrictEqual(journal.move, {
          fromRepoKey: REPO_KEY,
          toRepoKey: "github.com/foo/baz",
        });
      }
      deepStrictEqual(
        journals.filter((entry) => entry.operation === "remove"),
        [],
      );

      const collected = collectLocal(collectDeps(deps));
      ok(collected.ok);
      const reasons = collected.report.skipped.map((skip) => skip.reason);
      ok(reasons.includes("unrouted:local-only"));
      ok(reasons.includes("unrouted:rekey-pending"));
      const pending = listPendingEventIds(outbox(deps.home));
      ok(pending.ok);
      strictEqual(pending.ids.length, 1, "only the add becomes an event");
    }));
});

describe("capture: inbox", () => {
  it("writes the journal in the same commit as the imported request", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      writeInboxRequest(
        storeDir,
        {
          op: "add",
          repoKey: REPO_KEY,
          title: "inbox の学び",
          body: "取り込みでも journal を残す",
          reader: "codex",
        },
        deps.now,
      );
      const drained = await drainInbox(storeDir, {
        today: "2026-10-15T00:00:00Z",
        now: deps.now,
        runGit: deps.runGit,
        extraRedact: [],
        home: deps.home,
      });
      strictEqual(drained.applied, 1);
      strictEqual(drained.unsafe, false);

      const journals = journalEntries(storeDir);
      strictEqual(journals.length, 1);
      strictEqual(journals[0]?.operation, "add");
      strictEqual(journals[0]?.route.kind, "routed");
      strictEqual(committedJournalPaths(storeDir).length, 1);

      const collected = collectLocal(collectDeps(deps));
      ok(collected.ok);
      strictEqual(collected.report.written.length, 1);
      const eventId =
        journals[0]?.route.kind === "routed" ? journals[0].route.eventId : "";
      const read = readPendingEvent(outbox(deps.home), eventId);
      ok(read.ok);
      if (read.event.kind === "put")
        strictEqual(read.event.payload.body, "取り込みでも journal を残す");
      strictEqual(read.event.sourceEntry.localId, entriesOf(storeDir)[0]?.id);
    }));
});

describe("capture: outbox recovery", () => {
  it("holds a conflicting pending event without advancing, then recovers", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const added = await runLearningsCli(
        ["add", "--title=t", "--body=復旧の確認"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const journals = journalEntries(storeDir);
      const eventId =
        journals[0]?.route.kind === "routed" ? journals[0].route.eventId : "";
      const paths = outbox(deps.home);

      // pending に同じ eventId・違う中身を置いて、変換を止める
      mkdirSync(paths.pending, { recursive: true });
      writeFileSync(join(paths.pending, `${eventId}.json`), '{"broken":true}');
      const held = collectLocal(collectDeps(deps));
      ok(held.ok);
      deepStrictEqual(held.report.written, []);
      strictEqual(held.report.held[0]?.reason, "event-conflict");
      // 壊れたファイルは「ある」ので、cursor は進んでいない
      deepStrictEqual(listPendingEventIds(paths), { ok: true, ids: [eventId] });
      // cursor は進んでいないので、壊れた pending を除けば同じ event を書ける
      execFileSync("rm", ["-f", join(paths.pending, `${eventId}.json`)]);
      const recovered = collectLocal(collectDeps(deps));
      ok(recovered.ok);
      deepStrictEqual(recovered.report.written, [eventId]);
      deepStrictEqual(listPendingEventIds(paths), { ok: true, ids: [eventId] });
    }));

  it("does not duplicate an event when only the cursor is lost", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const added = await runLearningsCli(
        ["add", "--title=t", "--body=cursor 復旧"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const journals = journalEntries(storeDir);
      const eventId =
        journals[0]?.route.kind === "routed" ? journals[0].route.eventId : "";
      const paths = outbox(deps.home);
      ok(collectLocal(collectDeps(deps)).ok);
      const cursorDir = join(paths.cursor);
      for (const machineId of readdirSync(cursorDir)) {
        for (const name of readdirSync(join(cursorDir, machineId)))
          execFileSync("rm", ["-f", join(cursorDir, machineId, name)]);
      }
      const again = collectLocal(collectDeps(deps));
      ok(again.ok);
      deepStrictEqual(again.report.written, []);
      deepStrictEqual(again.report.reused, [eventId]);
      deepStrictEqual(listPendingEventIds(paths), { ok: true, ids: [eventId] });
    }));
});

// ---- 回帰: 確定済み transaction・元の本文の保持（実 CLI / 実 git） ----------------

describe("capture: committed identity and original retention", () => {
  it("does not reuse a committed transaction for A -> B -> A and keeps it on discard", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const first = makeEntry(1, "A");
      const capture = (entry: LearningEntry, operation: "add" | "update") =>
        captureRepoLearningsChange({
          store: storeDir,
          home: deps.home,
          repoKey: REPO_KEY,
          runGit: deps.runGit,
          mutations: [{ entry, operation }],
        });
      const commit = (entries: LearningEntry[]) => {
        ok(
          writeLearnings(storeDir, {
            format: 2,
            key: REPO_KEY,
            readOnly: false,
            entries,
          }).ok,
        );
        ok(commitStore(storeDir, "learnings: step", deps.runGit).ok);
      };

      commit([first]);
      const a1 = capture(first, "add");
      ok(a1.ok);
      commit([first]);
      const b = capture({ ...first, body: "B" }, "update");
      ok(b.ok);
      const bEntry = { ...first, body: "B" };
      commit([bEntry]);
      const a2 = capture(first, "update");
      ok(a2.ok);

      const ids = [
        ...a1.transactionIds,
        ...b.transactionIds,
        ...a2.transactionIds,
      ];
      strictEqual(new Set(ids).size, 3, "three distinct transactions");
      strictEqual(journalEntries(storeDir).length, 3);

      // 確定済み journal は discard で消さない
      discardJournalTransactions(
        storeDir,
        [a1.transactionIds[0] ?? ""],
        deps.runGit,
      );
      strictEqual(
        existsSync(
          join(collectionJournalDir(storeDir), `${a1.transactionIds[0]}.json`),
        ),
        true,
      );
    }));

  it("keeps the original body when a writer cannot write its journal", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const added = await runLearningsCli(
        ["add", "--title=keep", "--body=元の本文"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const before = readFileSync(repoFilePath(storeDir, REPO_KEY), "utf8");
      const commitsBefore = Number(
        execFileSync("git", ["-C", storeDir, "rev-list", "--count", "HEAD"])
          .toString()
          .trim(),
      );
      // journal の directory を作れない状態にする（capture が必ず失敗する）
      rmSync(collectionJournalDir(storeDir), { recursive: true, force: true });
      writeFileSync(collectionJournalDir(storeDir), "blocked");

      const failedAdd = await runLearningsCli(
        ["add", "--title=blocked", "--body=書けない"],
        deps,
      );
      strictEqual(failedAdd.exitCode, 1);
      const retireId = added.stdout.trim();
      const failedRetire = await runLearningsCli(["retire", retireId], deps);
      strictEqual(failedRetire.exitCode !== 0, true);
      strictEqual(
        readFileSync(repoFilePath(storeDir, REPO_KEY), "utf8"),
        before,
        "the active file is byte-identical",
      );
      strictEqual(
        Number(
          execFileSync("git", ["-C", storeDir, "rev-list", "--count", "HEAD"])
            .toString()
            .trim(),
        ),
        commitsBefore,
        "nothing was committed",
      );
    }));
});

// ---- 回帰: 人の変更の完全な保全と common の除外（実 CLI / 実 git） ----------------

const revCount = (storeDir: string): number =>
  Number(
    execFileSync("git", ["-C", storeDir, "rev-list", "--count", "HEAD"])
      .toString()
      .trim(),
  );

const readOrNull = (path: string): string | null =>
  existsSync(path) ? readFileSync(path, "utf8") : null;

describe("capture: human change preservation", () => {
  it("preserves common, retired and the ledger when the journal cannot be written", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const added = await runLearningsCli(
        ["add", "--common", "--title=共通", "--body=引退の対象"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const id = added.stdout.trim();
      // applyChange が書く 3 つ（common.md・retired.md・台帳）を控える。
      const watched = [
        join(storeDir, "common.md"),
        join(storeDir, "retired.md"),
        join(storeDir, "votes.jsonl"),
      ];
      const before = watched.map(readOrNull);
      const commitsBefore = revCount(storeDir);
      const repoBefore = readOrNull(repoFilePath(storeDir, REPO_KEY));

      // journal の directory を作れない状態にする（capture が必ず失敗する）。
      rmSync(collectionJournalDir(storeDir), { recursive: true, force: true });
      writeFileSync(collectionJournalDir(storeDir), "blocked");

      const retired = await runLearningsCli(["retire", id], deps);
      // 確認・reconciliation を通り、journal の検査で止まる。
      strictEqual(retired.exitCode, 1);
      ok(retired.stderr.includes("journal"), retired.stderr);
      watched.forEach((path, index) =>
        strictEqual(readOrNull(path), before[index], `${path} is unchanged`),
      );
      strictEqual(readOrNull(repoFilePath(storeDir, REPO_KEY)), repoBefore);
      strictEqual(revCount(storeDir), commitsBefore, "nothing was committed");
    }));

  it("does not capture common add, tag or remove even with a company cwd", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const added = await runLearningsCli(
        ["add", "--common", "--title=共通", "--body=全 repo で読む"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const id = added.stdout.trim();
      const tagged = await runLearningsCli(["tag", id, "--on=cmd:git"], deps);
      strictEqual(tagged.exitCode, 0, tagged.stderr);
      // 人は common の remove を retire として実行する（common の変更は配送対象外）。
      const removed = await runLearningsCli(["remove", id], deps);
      strictEqual(removed.exitCode, 0, removed.stderr);

      strictEqual(
        existsSync(collectionJournalDir(storeDir)),
        false,
        "no collection journal for common changes",
      );
      const collected = collectLocal(collectDeps(deps));
      ok(collected.ok);
      deepStrictEqual(collected.report.written, []);
      deepStrictEqual(listPendingEventIds(outbox(deps.home)), {
        ok: true,
        ids: [],
      });
    }));
});

// ---- 回帰: 複数ファイル writer の途中失敗（promote） -----------------------------

describe("capture: multi-file writer failure", () => {
  it("drops the journal and keeps the repo body when promote cannot write the repo file", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      seedEntries(
        storeDir,
        Array.from({ length: 40 }, (_, i) => makeEntry(i + 1)),
      );
      const target = entriesOf(storeDir)[0];
      ok(target !== undefined);
      const repoBefore = readFileSync(repoFilePath(storeDir, REPO_KEY), "utf8");
      const commitsBefore = revCount(storeDir);
      const reposDir = join(storeDir, "repos");
      // common は書けるが repo の本文は書けない状態にする（既存の fs seam）。
      chmodSync(reposDir, 0o500);
      try {
        const promoted = await runLearningsCli(["promote", target.id], deps);
        strictEqual(promoted.exitCode, 1, promoted.stderr);
      } finally {
        chmodSync(reposDir, 0o700);
      }
      // 本文を書けなかった repo の journal は残さない（commit もしない）。
      strictEqual(
        readFileSync(repoFilePath(storeDir, REPO_KEY), "utf8"),
        repoBefore,
      );
      strictEqual(revCount(storeDir), commitsBefore);
      deepStrictEqual(
        journalEntries(storeDir).filter(
          (entry) => entry.operation === "promote",
        ),
        [],
      );
    }));
});

// ---- 回帰: orphan journal を sweep してから route を決める -------------------------

describe("capture: orphan journal sweep", () => {
  it("sweeps an orphan before routes so the next event has no sequence gap", () =>
    withEnv(async (deps) => {
      writeCollectorConfig(deps.home);
      await runLearningsCli(["init"], deps);
      const storeDir = store(deps);
      const first = makeEntry(1, "A");
      const orphan = captureRepoLearningsChange({
        store: storeDir,
        home: deps.home,
        repoKey: REPO_KEY,
        runGit: deps.runGit,
        mutations: [{ entry: first, operation: "add" }],
      });
      ok(orphan.ok);
      strictEqual(orphan.transactionIds.length, 1);
      // body を書かずに残した journal が orphan（sequence 1 を占めたまま）
      strictEqual(journalEntries(storeDir).length, 1);

      const changed = { ...first, body: "B" };
      const captured = captureRepoLearningsChange({
        store: storeDir,
        home: deps.home,
        repoKey: REPO_KEY,
        runGit: deps.runGit,
        mutations: [{ entry: changed, operation: "update" }],
      });
      ok(captured.ok);
      strictEqual(captured.transactionIds.length, 1);
      ok(
        writeLearnings(storeDir, {
          format: 2,
          key: REPO_KEY,
          readOnly: false,
          entries: [changed],
        }).ok,
      );
      const committed = commitStore(storeDir, "learnings: update", deps.runGit);
      ok(committed.ok);

      const journals = journalEntries(storeDir);
      strictEqual(journals.length, 1, "the orphan is moved out of the journal");
      strictEqual(journals[0]?.localId, first.id);

      const collected = collectLocal(collectDeps(deps));
      ok(collected.ok);
      deepStrictEqual(collected.report.held, []);
      strictEqual(collected.report.written.length, 1);
    }));
});
