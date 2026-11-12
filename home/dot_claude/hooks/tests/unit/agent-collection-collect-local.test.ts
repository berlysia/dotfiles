import { realpathSync } from "node:fs";
// plan-2 T2: 確定 commit の journal から宛先別 outbox への変換。
// unit では実 git を起動しない（unit の runner は CLAUDE_TEST_FORBID_GIT=1）。
// git の境界は RunGit の差し替えで表現し、実ファイルと実 journal を使う。
// 本物の一時 git での writer→journal→outbox 通しは heavy/agent-collection-capture.test.ts。
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  collectLocal,
  type CollectLocalDeps,
} from "../../lib/agent-collection/collect-local.ts";
import {
  ensureMachineId,
  payloadHashOf,
  scanJournal,
  writeJournalEntry,
} from "../../lib/agent-collection/journal.ts";
import { canonicalCollectionEvent } from "../../lib/agent-collection/events.ts";
import {
  cursorPath,
  listPendingEventIds,
  outboxPaths,
  readCursor,
  readPendingEvent,
} from "../../lib/agent-collection/outbox.ts";
import type { CollectionJournalEntry } from "../../lib/agent-collection/types.ts";
import {
  captureRepoLearningsChange,
  commitStore,
  committedEntryPayload,
  initStore,
  readLearnings,
  writeLearnings,
  type ShareEntryMutation,
} from "../../lib/agent-learnings/core/store.ts";
import {
  serializeLearningsFile,
  type LearningEntry,
  type LearningsFile,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import { keyToFileName } from "../../lib/repo-key.ts";
import type { RunGit } from "../../lib/run-git.ts";

const MACHINE_ID = "00000000-0000-4000-8000-000000000001";
const REPO_KEY = "github.com/foo/bar";
// store のファイル名は repoKey の slug（実装と同じ写像を使う）
const REPO_PATH = `repos/${keyToFileName(REPO_KEY)}`;

const configDocument = (destination = "acme"): string =>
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
  });

const learnEntry = (overrides: Partial<LearningEntry> = {}): LearningEntry => ({
  id: "L-000000000001",
  title: "bun test は preload を読まない",
  body: "bunfig.toml の [test] preload に書く。",
  seen: 0,
  repos: [REPO_KEY],
  updated: "2026-10-15T01:02:03Z",
  extra: [],
  ...overrides,
});

// ---- git の差し替え（commit ごとの journal blob と repo blob だけを持つ） ----

type FakeCommit = {
  sha: string;
  files: Map<string, string>;
};

type FakeGit = {
  commits: FakeCommit[];
  runGit: RunGit;
};

const fakeGit = (): FakeGit => {
  const commits: FakeCommit[] = [];
  const runGit: RunGit = (args) => {
    const tail = args.slice(4);
    const head = tail[0];
    // store の commit 経路だけは成功させる（journal の中身は commits が持つ）。
    if (head === "add" || head === "commit") return { ok: true, stdout: "" };
    if (head === "status") return { ok: true, stdout: "" };
    if (head === "log") {
      return {
        ok: true,
        stdout: commits.map((commit) => commit.sha).join("\n"),
      };
    }
    if (head === "rev-list") return { ok: true, stdout: "" };
    if (head === "ls-tree")
      return {
        ok: true,
        stdout: commits
          .flatMap((commit) => [...commit.files.keys()])
          .filter((path) => path.startsWith("collection-journal/"))
          .join("\n"),
      };
    if (head === "show") {
      const target = tail[1] ?? "";
      if (target === "--name-only") {
        const sha = tail[3] ?? "";
        const pathspec = tail[5] ?? "";
        const commit = commits.find((value) => value.sha === sha);
        return {
          ok: true,
          stdout:
            commit === undefined
              ? ""
              : [...commit.files.keys()]
                  .filter((path) => path.startsWith(pathspec))
                  .join("\n"),
        };
      }
      const [sha = "", path = ""] = target.split(":");
      const commit = commits.find((value) => value.sha === sha);
      const text = commit?.files.get(path);
      return text === undefined
        ? { ok: false, status: 128 }
        : { ok: true, stdout: text };
    }
    return { ok: false, status: 1 };
  };
  return { commits, runGit };
};

type Fixture = {
  home: string;
  store: string;
  machineId: string;
  git: FakeGit;
  deps: (patch?: Partial<CollectLocalDeps>) => CollectLocalDeps;
};

const withStore = async (
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-collection-collect-")),
  );
  const home = join(root, "home");
  mkdirSync(join(home, ".config", "agent-collection"), { recursive: true });
  writeFileSync(
    join(home, ".config", "agent-collection", "config.json"),
    configDocument(),
  );
  const store = join(root, "store");
  const git = fakeGit();
  try {
    // git は差し替えるが、store のディレクトリ形（.git の存在）は実物に合わせる。
    mkdirSync(join(store, ".git"), { recursive: true });
    ok(initStore(store, git.runGit).ok);
    const machine = ensureMachineId(store);
    ok(machine.ok);
    await fn({
      home,
      store,
      machineId: machine.machineId,
      git,
      deps: (patch = {}) => ({
        store,
        home,
        machineId: machine.machineId,
        runGit: git.runGit,
        readCommittedPayload: committedEntryPayload,
        dryRun: false,
        initialImportApproved: true,
        ...patch,
      }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const fileWith = (entries: readonly LearningEntry[]): string =>
  serializeLearningsFile({
    format: 2,
    key: REPO_KEY,
    readOnly: false,
    entries: [...entries],
  });

/**
 * writer（captureRepoLearningsChange）で journal を作り、その内容を commit として固定する。
 * 作業ツリーの journal と commit の中身は同じものを使う（commit の SHA は走査側が与える）。
 */
const seedCommit = (
  fixture: Fixture,
  entry: LearningEntry,
  mutations: readonly ShareEntryMutation[],
): { journal: CollectionJournalEntry; sha: string } => {
  const file: LearningsFile = {
    format: 2,
    key: REPO_KEY,
    readOnly: false,
    entries: [entry],
  };
  ok(writeLearnings(fixture.store, file).ok);
  const captured = captureRepoLearningsChange({
    store: fixture.store,
    home: fixture.home,
    repoKey: REPO_KEY,
    runGit: fixture.git.runGit,
    mutations,
  });
  ok(captured.ok);
  ok(commitStore(fixture.store, "learnings: add", fixture.git.runGit).ok);
  const scanned = scanJournal(fixture.store);
  ok(scanned.ok);
  const journal = scanned.entries.find(
    (entry) => entry.transactionId === captured.transactionIds[0],
  );
  ok(journal !== undefined);
  const sha = `${fixture.git.commits.length + 1}`.padStart(40, "a");
  fixture.git.commits.push({
    sha,
    files: new Map([
      [
        `collection-journal/${journal.transactionId}.json`,
        JSON.stringify(journal),
      ],
      [REPO_PATH, fileWith([entry])],
    ]),
  });
  return { journal, sha };
};

const pendingPaths = (fixture: Fixture, destination = "acme") => {
  const paths = outboxPaths(fixture.home, destination);
  ok(paths.ok);
  return paths.paths;
};

describe("collectLocal", () => {
  it("requires a dry run before the first import and writes nothing then", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal, sha } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      const dry = collectLocal(fixture.deps({ dryRun: true }));
      ok(dry.ok);
      strictEqual(dry.report.wouldWrite.length, 1);
      strictEqual(dry.report.written.length, 0);
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [],
      });
      const refused = collectLocal(
        fixture.deps({ initialImportApproved: false }),
      );
      deepStrictEqual(refused.ok, false);
      if (refused.ok) return;
      strictEqual(refused.reason, "initial-import-requires-dry-run");
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [],
      });
      // dry-run は journal も cursor も変えない
      const again = collectLocal(fixture.deps({ dryRun: true }));
      ok(again.ok);
      strictEqual(again.report.scannedCommits, 1);
      strictEqual(journal.route.kind, "routed");
      ok(journal.route.kind === "routed" && journal.route.eventId !== "");
      strictEqual(sha, fixture.git.commits[0]?.sha);
    }));

  it("turns the committed journal into one outbox event and advances the cursor after it", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal, sha } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      ok(journal.route.kind === "routed");
      const eventId = journal.route.eventId;
      const first = collectLocal(fixture.deps());
      ok(first.ok);
      deepStrictEqual(first.report.written, [eventId]);
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [eventId],
      });
      const read = readPendingEvent(pendingPaths(fixture), eventId);
      ok(read.ok);
      strictEqual(read.event.destination, "acme");
      strictEqual(read.event.sourceCommit, sha);
      strictEqual(read.event.sequence, 1);
      strictEqual(read.event.sourceEntry.repoKey, REPO_KEY);
      if (read.event.kind === "put") {
        strictEqual(read.event.payload.title, entry.title);
        strictEqual(read.event.payload.body, entry.body);
        strictEqual(read.event.payload.updated, entry.updated);
      }
      const cursor = readCursor(
        pendingPaths(fixture),
        fixture.machineId,
        REPO_KEY,
      );
      ok(cursor.ok);
      strictEqual(cursor.cursor?.lastCommittedRevision, sha);
      strictEqual(cursor.cursor?.lastTransactionId, journal.transactionId);
      ok(
        cursorPath(pendingPaths(fixture), fixture.machineId, REPO_KEY) !== null,
      );

      const second = collectLocal(fixture.deps());
      ok(second.ok);
      strictEqual(second.report.written.length, 0);
      strictEqual(second.report.reused.length, 0);
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [eventId],
      });
    }));

  it("re-reads the same event after the cursor is lost without duplicating it", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      ok(journal.route.kind === "routed");
      ok(collectLocal(fixture.deps()).ok);
      // cursor だけ失った状態（outbox は残っている）
      const path = cursorPath(
        pendingPaths(fixture),
        fixture.machineId,
        REPO_KEY,
      );
      ok(path !== null);
      rmSync(path);
      const again = collectLocal(fixture.deps({ initialImportApproved: true }));
      ok(again.ok);
      strictEqual(again.report.written.length, 0);
      deepStrictEqual(again.report.reused, [journal.route.eventId]);
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [journal.route.eventId],
      });
    }));

  it("reads the committed blob, never the work tree", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      ok(journal.route.kind === "routed");
      const file = readLearnings(fixture.store, REPO_KEY);
      ok(file.ok);
      ok(
        writeLearnings(fixture.store, {
          ...file.value,
          entries: file.value.entries.map((value) => ({
            ...value,
            body: "work tree only",
          })),
        }).ok,
      );
      // commit 済みの blob は seed のまま
      ok(collectLocal(fixture.deps()).ok);
      const read = readPendingEvent(
        pendingPaths(fixture),
        journal.route.eventId,
      );
      ok(read.ok);
      if (read.event.kind === "put")
        strictEqual(read.event.payload.body, entry.body);
    }));

  it("keeps the destination fixed in the event when the config changes afterwards", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      ok(journal.route.kind === "routed");
      writeFileSync(
        join(fixture.home, ".config", "agent-collection", "config.json"),
        configDocument("other"),
      );
      const collected = collectLocal(fixture.deps());
      ok(collected.ok);
      deepStrictEqual(collected.report.written, [journal.route.eventId]);
      strictEqual(
        existsSync(
          join(fixture.home, ".local/share/agent-collection/other/pending"),
        ),
        false,
      );
    }));

  it("skips unrouted journals and never turns a promotion into a withdrawal", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        {
          entry,
          operation: "promote",
          move: { fromRepoKey: REPO_KEY, toRepoKey: "common" },
        },
      ]);
      strictEqual(journal.route.kind, "unrouted");
      const collected = collectLocal(fixture.deps());
      ok(collected.ok);
      deepStrictEqual(collected.report.written, []);
      deepStrictEqual(
        collected.report.skipped.map((skip) => skip.reason),
        ["unrouted:local-only"],
      );
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [],
      });
    }));

  it("holds a journal whose sequence starts above 1 instead of inventing a predecessor", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const transactionId = "00000000-0000-4000-8000-0000000000aa";
      const heldJournal: CollectionJournalEntry = {
        version: 1,
        transactionId,
        machineId: fixture.machineId,
        repoKey: REPO_KEY,
        localId: entry.id,
        operation: "add",
        move: null,
        payloadHash: "a".repeat(64),
        route: {
          kind: "routed",
          destinationId: "acme",
          channel: "learnings",
          policyHash: "b".repeat(64),
          eventId: "00000000-0000-4000-8000-0000000000ab",
          targetSharedId: null,
          sequence: 2,
          previousEventId: "00000000-0000-4000-8000-0000000000ac",
          expected: {
            kind: "after-event",
            eventId: "00000000-0000-4000-8000-0000000000ac",
          },
        },
      };
      ok(writeJournalEntry(fixture.store, heldJournal).ok);
      const sha = "c".repeat(40);
      fixture.git.commits.push({
        sha,
        files: new Map([
          [
            `collection-journal/${transactionId}.json`,
            JSON.stringify(heldJournal),
          ],
          [REPO_PATH, fileWith([entry])],
        ]),
      });
      const collected = collectLocal(fixture.deps());
      ok(collected.ok);
      deepStrictEqual(collected.report.written, []);
      strictEqual(collected.report.held[0]?.reason, "sequence-gap-start");
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [],
      });
    }));

  it("reports an unknown journal path as held and still processes the valid ones", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      ok(journal.route.kind === "routed");
      fixture.git.commits[0]?.files.set(
        "collection-journal/notes.txt",
        "not a journal",
      );
      const collected = collectLocal(fixture.deps());
      strictEqual(collected.ok, false);
      deepStrictEqual(collected.report.written, []);
      deepStrictEqual(
        collected.report.held.map((held) => held.reason),
        ["unknown-journal-path"],
      );
    }));

  it("stops without writing when the history contains a merge of journals", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      seedCommit(fixture, entry, [{ entry, operation: "add" }]);
      const merged: RunGit = (args) => {
        const tail = args.slice(4);
        if (tail[0] === "rev-list") return { ok: true, stdout: "d".repeat(40) };
        return fixture.git.runGit(args);
      };
      const collected = collectLocal(fixture.deps({ runGit: merged }));
      deepStrictEqual(collected.ok, false);
      if (collected.ok) return;
      strictEqual(collected.reason, "history-forked");
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [],
      });
    }));
});

// ---- 回帰: cursor の順序・committed payload の照合・保留の境界 -------------------

const seedRawJournal = (
  fixture: Fixture,
  journal: CollectionJournalEntry,
  entries: readonly LearningEntry[],
): string => {
  ok(writeJournalEntry(fixture.store, journal).ok);
  const sha = `${fixture.git.commits.length + 1}`.padStart(40, "b");
  fixture.git.commits.push({
    sha,
    files: new Map([
      [
        `collection-journal/${journal.transactionId}.json`,
        JSON.stringify(journal),
      ],
      [REPO_PATH, fileWith(entries)],
    ]),
  });
  return sha;
};

const routedJournal = (
  overrides: Partial<CollectionJournalEntry> & {
    transactionId: string;
    eventId: string;
    sequence: number;
    previousEventId: string | null;
    payloadHash: string;
  },
): CollectionJournalEntry => ({
  version: 1,
  transactionId: overrides.transactionId,
  machineId: MACHINE_ID,
  repoKey: REPO_KEY,
  localId: "L-000000000001",
  operation: "add",
  move: null,
  payloadHash: overrides.payloadHash,
  route: {
    kind: "routed",
    destinationId: "acme",
    channel: "learnings",
    policyHash: "b".repeat(64),
    eventId: overrides.eventId,
    targetSharedId: null,
    sequence: overrides.sequence,
    previousEventId: overrides.previousEventId,
    expected:
      overrides.sequence === 1
        ? { kind: "absent" }
        : { kind: "after-event", eventId: overrides.previousEventId ?? "" },
  },
});

describe("cursor ordering and committed payload verification", () => {
  it("does not recreate already-sent events of older commits", () =>
    withStore(async (fixture) => {
      const first = learnEntry();
      const { journal: firstJournal } = seedCommit(fixture, first, [
        { entry: first, operation: "add" },
      ]);
      const second = learnEntry({ body: "second body" });
      const { journal: secondJournal } = seedCommit(fixture, second, [
        { entry: second, operation: "update" },
      ]);
      ok(firstJournal.route.kind === "routed");
      ok(secondJournal.route.kind === "routed");
      const collected = collectLocal(fixture.deps());
      ok(collected.ok);
      deepStrictEqual(collected.report.written, [
        firstJournal.route.eventId,
        secondJournal.route.eventId,
      ]);
      // 送信済み（sent へ移した）状態にする
      const paths = pendingPaths(fixture);
      for (const eventId of collected.report.written)
        rmSync(join(paths.pending, `${eventId}.json`));
      const again = collectLocal(fixture.deps());
      ok(again.ok);
      deepStrictEqual(again.report.written, []);
      deepStrictEqual(listPendingEventIds(paths), { ok: true, ids: [] });
    }));

  it("holds a journal whose payload hash does not match the committed blob", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      seedRawJournal(
        fixture,
        routedJournal({
          transactionId: "00000000-0000-4000-8000-0000000000c1",
          eventId: "00000000-0000-4000-8000-0000000000c2",
          sequence: 1,
          previousEventId: null,
          payloadHash: "a".repeat(64),
        }),
        [entry],
      );
      const collected = collectLocal(fixture.deps());
      ok(collected.ok);
      deepStrictEqual(collected.report.written, []);
      strictEqual(collected.report.held[0]?.reason, "payload-hash-mismatch");
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [],
      });
    }));

  it("does not advance past a held earlier transaction in the same commit", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const first = routedJournal({
        transactionId: "00000000-0000-4000-8000-0000000000d1",
        eventId: "00000000-0000-4000-8000-0000000000d2",
        sequence: 1,
        previousEventId: null,
        payloadHash: "a".repeat(64),
      });
      const second = routedJournal({
        transactionId: "00000000-0000-4000-8000-0000000000d3",
        eventId: "00000000-0000-4000-8000-0000000000d4",
        sequence: 2,
        previousEventId: "00000000-0000-4000-8000-0000000000d2",
        payloadHash: payloadHashOfFixture(entry),
      });
      ok(writeJournalEntry(fixture.store, first).ok);
      ok(writeJournalEntry(fixture.store, second).ok);
      fixture.git.commits.push({
        sha: "e".repeat(40),
        files: new Map([
          [
            `collection-journal/${first.transactionId}.json`,
            JSON.stringify(first),
          ],
          [
            `collection-journal/${second.transactionId}.json`,
            JSON.stringify(second),
          ],
          [REPO_PATH, fileWith([entry])],
        ]),
      });
      const collected = collectLocal(fixture.deps());
      ok(collected.ok);
      deepStrictEqual(collected.report.written, []);
      deepStrictEqual(
        collected.report.held.map((held) => held.reason),
        ["payload-hash-mismatch", "blocked-by-earlier-held"],
      );
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [],
      });
    }));

  it("resumes after a stop between the outbox write and the cursor write", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      ok(journal.route.kind === "routed");
      ok(collectLocal(fixture.deps()).ok);
      const paths = pendingPaths(fixture);
      const before = readFileSync(
        join(paths.pending, `${journal.route.eventId}.json`),
        "utf8",
      );
      const cursor = cursorPath(paths, fixture.machineId, REPO_KEY);
      ok(cursor !== null);
      rmSync(cursor);
      const resumed = collectLocal(fixture.deps());
      ok(resumed.ok);
      deepStrictEqual(resumed.report.written, []);
      deepStrictEqual(resumed.report.reused, [journal.route.eventId]);
      strictEqual(
        readFileSync(
          join(paths.pending, `${journal.route.eventId}.json`),
          "utf8",
        ),
        before,
      );
      deepStrictEqual(listPendingEventIds(paths), {
        ok: true,
        ids: [journal.route.eventId],
      });
    }));
});

const payloadHashOfFixture = (entry: LearningEntry): string =>
  payloadHashOf({
    title: entry.title,
    body: entry.body,
    on: entry.extra.find(([key]) => key === "on")?.[1] ?? null,
    src: entry.extra.find(([key]) => key === "src")?.[1] ?? null,
    why: entry.extra.find(([key]) => key === "why")?.[1] ?? null,
    updated: entry.updated,
  });

// ---- 回帰: rekey の後続だけを止める・sent/rejected の crash 復旧 ------------------

type Seeded = { journal: CollectionJournalEntry; sha: string };

const seedNext = (
  fixture: Fixture,
  entries: readonly LearningEntry[],
  mutations: readonly ShareEntryMutation[],
): Seeded => {
  const file: LearningsFile = {
    format: 2,
    key: REPO_KEY,
    readOnly: false,
    entries: [...entries],
  };
  ok(writeLearnings(fixture.store, file).ok);
  const captured = captureRepoLearningsChange({
    store: fixture.store,
    home: fixture.home,
    repoKey: REPO_KEY,
    runGit: fixture.git.runGit,
    mutations,
  });
  ok(captured.ok);
  ok(commitStore(fixture.store, "learnings: next", fixture.git.runGit).ok);
  const scanned = scanJournal(fixture.store);
  ok(scanned.ok);
  const journal = scanned.entries.find((entry) =>
    captured.transactionIds.includes(entry.transactionId),
  );
  ok(journal !== undefined);
  const sha = `${fixture.git.commits.length + 1}`.padStart(40, "a");
  fixture.git.commits.push({
    sha,
    files: new Map([
      [
        `collection-journal/${journal.transactionId}.json`,
        JSON.stringify(journal),
      ],
      [REPO_PATH, fileWith(entries)],
    ]),
  });
  return { journal, sha };
};

const clearCursor = (paths: ReturnType<typeof pendingPaths>): void => {
  if (!existsSync(paths.cursor)) return;
  for (const machine of readdirSync(paths.cursor)) {
    for (const name of readdirSync(join(paths.cursor, machine))) {
      rmSync(join(paths.cursor, machine, name), { force: true });
    }
  }
};

const routedEventId = (journal: CollectionJournalEntry): string => {
  ok(journal.route.kind === "routed");
  return journal.route.eventId;
};

describe("rekey barrier and sent/rejected reconciliation", () => {
  it("holds only the events after a rekey-pending journal, not earlier valid puts", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const add = seedCommit(fixture, entry, [{ entry, operation: "add" }]);
      const rekey = seedNext(
        fixture,
        [entry],
        [
          {
            entry,
            operation: "rekey",
            move: { fromRepoKey: REPO_KEY, toRepoKey: "github.com/foo/baz" },
          },
        ],
      );
      deepStrictEqual(rekey.journal.route, {
        kind: "unrouted",
        reason: "rekey-pending",
      });
      const updated = learnEntry({ body: "rekey の後の本文" });
      const after = seedNext(
        fixture,
        [updated],
        [{ entry: updated, operation: "update" }],
      );
      ok(after.journal.route.kind === "routed");
      strictEqual(after.journal.route.sequence, 2);
      strictEqual(
        after.journal.route.previousEventId,
        add.journal.route.kind === "routed"
          ? add.journal.route.eventId
          : undefined,
      );

      const collected = collectLocal(fixture.deps());
      ok(collected.ok);
      const skipped = collected.report.skipped.map((skip) => skip.reason);
      ok(skipped.includes("unrouted:rekey-pending"));
      ok(skipped.includes("rekey-pending"));
      // 先行して確定した put は抑止されない。
      deepStrictEqual(collected.report.written, [routedEventId(add.journal)]);
      deepStrictEqual(collected.report.held, []);
      deepStrictEqual(listPendingEventIds(pendingPaths(fixture)), {
        ok: true,
        ids: [routedEventId(add.journal)],
      });
    }));

  it("does not advance on a sent record whose sentCommit differs from the event", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      const eventId = routedEventId(journal);
      const paths = pendingPaths(fixture);
      ok(collectLocal(fixture.deps()).ok);
      // 送信記録を作り話の commit で置き、pending を消す。
      mkdirSync(paths.sent, { recursive: true });
      writeFileSync(
        join(paths.sent, `${eventId}.json`),
        JSON.stringify({
          eventId,
          sentCommit: "f".repeat(40),
          remoteTip: "e".repeat(40),
        }),
      );
      rmSync(join(paths.pending, `${eventId}.json`), { force: true });
      clearCursor(paths);

      const again = collectLocal(fixture.deps());
      ok(again.ok);
      deepStrictEqual(again.report.written, []);
      strictEqual(again.report.held[0]?.reason, "sent-record-mismatch");
      deepStrictEqual(listPendingEventIds(paths), { ok: true, ids: [] });
      const cursor = readCursor(paths, fixture.machineId, REPO_KEY);
      ok(cursor.ok);
      strictEqual(cursor.cursor, null, "fabricated sent must not advance");
    }));

  it("finishes a sent move that crashed between the record write and pending unlink", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal, sha } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      const eventId = routedEventId(journal);
      const paths = pendingPaths(fixture);
      ok(collectLocal(fixture.deps()).ok);
      // 記録は書けたが pending の削除だけが残った状態を作る。
      mkdirSync(paths.sent, { recursive: true });
      writeFileSync(
        join(paths.sent, `${eventId}.json`),
        JSON.stringify({
          eventId,
          sentCommit: sha,
          remoteTip: "b".repeat(40),
        }),
      );
      clearCursor(paths);

      const again = collectLocal(fixture.deps());
      ok(again.ok);
      deepStrictEqual(again.report.written, []);
      deepStrictEqual(
        again.report.skipped.map((skip) => skip.reason),
        ["already-sent"],
      );
      strictEqual(existsSync(join(paths.pending, `${eventId}.json`)), false);
      const cursor = readCursor(paths, fixture.machineId, REPO_KEY);
      ok(cursor.ok);
      strictEqual(cursor.cursor?.lastCommittedRevision, sha);
    }));

  it("finishes a rejected move that crashed between the record write and pending unlink", () =>
    withStore(async (fixture) => {
      const entry = learnEntry();
      const { journal } = seedCommit(fixture, entry, [
        { entry, operation: "add" },
      ]);
      const eventId = routedEventId(journal);
      const paths = pendingPaths(fixture);
      ok(collectLocal(fixture.deps()).ok);
      const pending = readPendingEvent(paths, eventId);
      ok(pending.ok);
      mkdirSync(paths.rejected, { recursive: true });
      writeFileSync(
        join(paths.rejected, `${eventId}.json`),
        JSON.stringify({
          eventId,
          reason: "policy-changed",
          event: canonicalCollectionEvent(pending.event),
        }),
      );
      clearCursor(paths);

      const again = collectLocal(fixture.deps());
      ok(again.ok);
      deepStrictEqual(again.report.written, []);
      deepStrictEqual(
        again.report.skipped.map((skip) => skip.reason),
        ["already-rejected"],
      );
      strictEqual(existsSync(join(paths.pending, `${eventId}.json`)), false);
      const cursor = readCursor(paths, fixture.machineId, REPO_KEY);
      ok(cursor.ok);
      ok(cursor.cursor !== null);
    }));
});
