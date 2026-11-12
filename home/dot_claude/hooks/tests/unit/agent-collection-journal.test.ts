import { realpathSync } from "node:fs";
// plan-2 T1: journal の作成・検証・再利用（同じ transaction を二重 event にしない）。
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import { describe, it } from "node:test";
import type { RunGit } from "../../lib/run-git.ts";
import {
  allocateJournalRoute,
  captureJournalChanges,
  collectionJournalDir,
  discardJournalEntry,
  EMPTY_PAYLOAD_HASH,
  ensureMachineId,
  journalFilePath,
  machineIdPath,
  parseJournalEntry,
  payloadHashOf,
  readCommittedJournalTransactions,
  readStreamPosition,
  scanJournal,
  serializeJournalEntry,
  writeJournalEntry,
} from "../../lib/agent-collection/journal.ts";
import type {
  CollectionJournalEntry,
  RouteDecision,
  SharedEntryPayload,
} from "../../lib/agent-collection/types.ts";
import {
  MACHINE_ID,
  REPO_KEY,
  defaultPutPayload,
  makeUuid,
  sampleConfig,
} from "../support/agent-collection-fixtures.ts";

const withStore = (fn: (store: string) => void): void => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-collection-journal-")),
  );
  try {
    fn(join(root, "store"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const routedAcme = (): RouteDecision => {
  const destination = sampleConfig().destinations.find((d) => d.id === "acme");
  if (destination === undefined) throw new Error("fixture destination missing");
  return {
    kind: "routed",
    sourceRepo: "github.com/company/product",
    destination: {
      id: destination.id,
      repo: destination.learningsRepo ?? destination.feedbackRepo ?? "",
      authProfile: destination.authProfile,
      policyHash: destination.policyHash,
    },
  };
};

const journalEntry = (
  overrides: Partial<CollectionJournalEntry> = {},
): CollectionJournalEntry => ({
  version: 1,
  transactionId: makeUuid(401),
  machineId: MACHINE_ID,
  repoKey: REPO_KEY,
  localId: "L-000000000001",
  operation: "update",
  move: null,
  payloadHash: payloadHashOf(defaultPutPayload()),
  route: {
    kind: "routed",
    destinationId: "acme",
    channel: "learnings",
    policyHash: "0123456789abcdef".repeat(4),
    eventId: makeUuid(402),
    targetSharedId: null,
    sequence: 1,
    previousEventId: null,
    expected: { kind: "absent" },
  },
  ...overrides,
});

describe("allocateJournalRoute", () => {
  it("starts at sequence 1 with expected absent, then chains after the previous event", () => {
    const first = allocateJournalRoute({
      decision: routedAcme(),
      channel: "learnings",
      previous: null,
      targetSharedId: null,
      expectedRevision: null,
    });
    ok(first.ok);
    strictEqual(first.route.kind, "routed");
    if (first.route.kind !== "routed") return;
    strictEqual(first.route.sequence, 1);
    strictEqual(first.route.previousEventId, null);
    deepStrictEqual(first.route.expected, { kind: "absent" });

    const second = allocateJournalRoute({
      decision: routedAcme(),
      channel: "learnings",
      previous: { sequence: 1, lastEventId: first.route.eventId },
      targetSharedId: null,
      expectedRevision: null,
    });
    ok(second.ok);
    if (second.route.kind !== "routed") return;
    strictEqual(second.route.sequence, 2);
    strictEqual(second.route.previousEventId, first.route.eventId);
    deepStrictEqual(second.route.expected, {
      kind: "after-event",
      eventId: first.route.eventId,
    });
  });

  it("requires an explicit revision when editing a received entry", () => {
    const missing = allocateJournalRoute({
      decision: routedAcme(),
      channel: "learnings",
      previous: null,
      targetSharedId: "L-000000000aaa",
      expectedRevision: null,
    });
    deepStrictEqual(missing, {
      ok: false,
      reason: "missing-expected-revision",
    });
    const explicit = allocateJournalRoute({
      decision: routedAcme(),
      channel: "learnings",
      previous: null,
      targetSharedId: "L-000000000aaa",
      expectedRevision: 3,
    });
    ok(explicit.ok);
    if (explicit.route.kind !== "routed") return;
    deepStrictEqual(explicit.route.expected, { kind: "revision", value: 3 });
  });

  it("keeps local-only and blocked decisions unrouted", () => {
    for (const decision of [
      { kind: "local-only", reason: "no-sync" },
      { kind: "blocked", reason: "invalid-config" },
    ] as const) {
      const allocated = allocateJournalRoute({
        decision,
        channel: "learnings",
        previous: null,
        targetSharedId: null,
        expectedRevision: null,
      });
      ok(allocated.ok);
      strictEqual(allocated.route.kind, "unrouted");
    }
  });
});

describe("parseJournalEntry", () => {
  it("round-trips a valid entry and rejects unknown fields and versions", () => {
    const parsed = parseJournalEntry(serializeJournalEntry(journalEntry()));
    ok(parsed.ok);
    deepStrictEqual(parsed.entry, journalEntry());
    strictEqual(parseJournalEntry({ ...journalEntry(), extra: 1 }).ok, false);
    strictEqual(parseJournalEntry({ ...journalEntry(), version: 2 }).ok, false);
  });

  it("rejects a routed evict (evict is not a withdrawal) and a missing move", () => {
    strictEqual(
      parseJournalEntry({ ...journalEntry(), operation: "evict" }).ok,
      false,
    );
    const evict = journalEntry({
      operation: "evict",
      route: { kind: "unrouted", reason: "local-only" },
    });
    strictEqual(parseJournalEntry(evict).ok, false);
    const withMove = {
      ...evict,
      move: { fromRepoKey: REPO_KEY, toRepoKey: "archive" },
    };
    ok(parseJournalEntry(withMove).ok);
  });

  it("rejects an after-event that points at something other than the predecessor", () => {
    const entry = journalEntry();
    const broken = {
      ...entry,
      route: {
        ...(entry.route.kind === "routed" ? entry.route : {}),
        sequence: 2,
        previousEventId: makeUuid(500),
        expected: { kind: "after-event", eventId: makeUuid(501) },
      },
    };
    strictEqual(parseJournalEntry(broken).ok, false);
  });
});

describe("writeJournalEntry / scanJournal", () => {
  it("is idempotent for the same content and refuses a different content", () =>
    withStore((store) => {
      const entry = journalEntry();
      deepStrictEqual(writeJournalEntry(store, entry), {
        ok: true,
        reused: false,
      });
      deepStrictEqual(writeJournalEntry(store, entry), {
        ok: true,
        reused: true,
      });
      strictEqual(
        readFileSync(journalFilePath(store, entry.transactionId) ?? "", "utf8"),
        serializeJournalEntry(entry),
      );
      const conflicting = journalEntry({ payloadHash: "f".repeat(64) });
      deepStrictEqual(writeJournalEntry(store, conflicting), {
        ok: false,
        reason: "journal-conflict",
      });
    }));

  it("lists unknown files instead of treating them as absent", () =>
    withStore((store) => {
      writeJournalEntry(store, journalEntry());
      writeFileSync(join(collectionJournalDir(store), "notes.txt"), "x");
      const scanned = scanJournal(store);
      ok(scanned.ok);
      strictEqual(scanned.entries.length, 1);
      deepStrictEqual(scanned.invalid, ["notes.txt"]);
    }));
});

describe("ensureMachineId", () => {
  it("creates once and reuses the stored value", () =>
    withStore((store) => {
      const first = ensureMachineId(store);
      ok(first.ok);
      strictEqual(first.source, "created");
      const second = ensureMachineId(store);
      ok(second.ok);
      strictEqual(second.source, "file");
      strictEqual(second.machineId, first.machineId);
      ok(readFileSync(machineIdPath(store), "utf8").includes(first.machineId));
    }));

  it("restores the ID from an existing journal instead of issuing a new one", () =>
    withStore((store) => {
      writeJournalEntry(store, journalEntry());
      const restored = ensureMachineId(store);
      ok(restored.ok);
      strictEqual(restored.source, "journal");
      strictEqual(restored.machineId, MACHINE_ID);
    }));

  it("stops on conflicting journal IDs", () =>
    withStore((store) => {
      writeJournalEntry(store, journalEntry());
      writeJournalEntry(
        store,
        journalEntry({
          transactionId: makeUuid(410),
          machineId: "00000000-0000-4000-8000-000000000002",
        }),
      );
      deepStrictEqual(ensureMachineId(store), {
        ok: false,
        reason: "machine-id-ambiguous",
      });
    }));
});

describe("captureJournalChanges", () => {
  const context = (overrides: Record<string, unknown> = {}) => ({
    store: "",
    machineId: MACHINE_ID,
    repoKey: REPO_KEY,
    channel: "learnings" as const,
    decision: routedAcme(),
    committedTransactions: new Set<string>(),
    ...overrides,
  });
  const payload: SharedEntryPayload = defaultPutPayload();

  it("excludes common changes and unshared operations stay unrouted", () =>
    withStore((store) => {
      deepStrictEqual(
        captureJournalChanges({ ...context(), store, repoKey: "common" }, [
          { localId: "L-000000000001", operation: "add", payload, move: null },
        ]),
        { ok: false, reason: "common-excluded" },
      );
      const captured = captureJournalChanges({ ...context(), store }, [
        {
          localId: "L-000000000002",
          operation: "promote",
          payload,
          move: { fromRepoKey: REPO_KEY, toRepoKey: "common" },
        },
        {
          localId: "L-000000000003",
          operation: "rekey",
          payload,
          move: { fromRepoKey: REPO_KEY, toRepoKey: "github.com/other/repo" },
        },
      ]);
      ok(captured.ok);
      deepStrictEqual(
        captured.transactions.map((transaction) => transaction.entry.route),
        [
          { kind: "unrouted", reason: "local-only" },
          { kind: "unrouted", reason: "rekey-pending" },
        ],
      );
    }));

  it("reuses the same transaction and event ID on a retry after a failed commit", () =>
    withStore((store) => {
      const changes = [
        {
          localId: "L-000000000001",
          operation: "add" as const,
          payload,
          move: null,
        },
      ];
      const first = captureJournalChanges({ ...context(), store }, changes);
      ok(first.ok);
      const second = captureJournalChanges({ ...context(), store }, changes);
      ok(second.ok);
      strictEqual(second.transactions[0]?.reused, true);
      strictEqual(
        second.transactions[0]?.entry.transactionId,
        first.transactions[0]?.entry.transactionId,
      );
      const routeA = first.transactions[0]?.entry.route;
      const routeB = second.transactions[0]?.entry.route;
      strictEqual(
        routeA?.kind === "routed" ? routeA.eventId : "",
        routeB?.kind === "routed" ? routeB.eventId : "",
      );
      strictEqual(
        readdirSync(collectionJournalDir(store)).length,
        1,
        "one transaction file only",
      );
    }));

  it("increments the sequence per stream for successive updates", () =>
    withStore((store) => {
      const first = captureJournalChanges({ ...context(), store }, [
        { localId: "L-000000000001", operation: "add", payload, move: null },
      ]);
      ok(first.ok);
      const second = captureJournalChanges({ ...context(), store }, [
        {
          localId: "L-000000000001",
          operation: "update",
          payload: { ...payload, body: "changed" },
          move: null,
        },
      ]);
      ok(second.ok);
      const firstRoute = first.transactions[0]?.entry.route;
      const secondRoute = second.transactions[0]?.entry.route;
      ok(firstRoute?.kind === "routed" && secondRoute?.kind === "routed");
      strictEqual(secondRoute.sequence, 2);
      strictEqual(secondRoute.previousEventId, firstRoute.eventId);
      deepStrictEqual(secondRoute.expected, {
        kind: "after-event",
        eventId: firstRoute.eventId,
      });
    }));

  it("uses a fixed hash for the payload-less operations and discards a failed transaction", () =>
    withStore((store) => {
      const captured = captureJournalChanges({ ...context(), store }, [
        {
          localId: "L-000000000009",
          operation: "remove",
          payload: null,
          move: null,
        },
      ]);
      ok(captured.ok);
      strictEqual(
        captured.transactions[0]?.entry.payloadHash,
        EMPTY_PAYLOAD_HASH,
      );
      const transactionId = captured.transactions[0]?.entry.transactionId ?? "";
      strictEqual(discardJournalEntry(store, transactionId), true);
      const scanned = scanJournal(store);
      ok(scanned.ok);
      strictEqual(scanned.entries.length, 0);
    }));

  it("reports the stream position used for the next event", () =>
    withStore((store) => {
      const captured = captureJournalChanges({ ...context(), store }, [
        { localId: "L-000000000001", operation: "add", payload, move: null },
      ]);
      ok(captured.ok);
      const scanned = scanJournal(store);
      ok(scanned.ok);
      const position = readStreamPosition(scanned, {
        destinationId: "acme",
        machineId: MACHINE_ID,
        repoKey: REPO_KEY,
        localId: "L-000000000001",
      });
      ok(position.ok);
      strictEqual(position.position?.sequence, 1);
    }));
});

// ---- 回帰: 確定済み transaction の再利用と壊れた履歴の拒否 ---------------------

const committedGit =
  (committed: readonly string[]): RunGit =>
  (args) => {
    const tail = args.slice(4);
    if (tail[0] === "ls-tree")
      return {
        ok: true,
        stdout: committed
          .map((id) => `collection-journal/${id}.json`)
          .join("\n"),
      };
    return { ok: false, status: 1 };
  };

const routedOther = (): RouteDecision => {
  const destination = sampleConfig().destinations.find((d) => d.id === "acme");
  if (destination === undefined) throw new Error("fixture destination missing");
  return {
    kind: "routed",
    sourceRepo: "github.com/company/product",
    destination: {
      id: destination.id,
      repo: destination.learningsRepo ?? "",
      authProfile: destination.authProfile,
      policyHash: "f".repeat(64),
    },
  };
};

describe("committed transaction identity", () => {
  const payload: SharedEntryPayload = defaultPutPayload();
  const base = () => ({
    store: "",
    machineId: MACHINE_ID,
    repoKey: REPO_KEY,
    channel: "learnings" as const,
    decision: routedAcme(),
    committedTransactions: new Set<string>(),
  });

  it("does not reuse a committed journal for A -> B -> A with the same payload", () =>
    withStore((store) => {
      const first = captureJournalChanges({ ...base(), store }, [
        { localId: "L-000000000001", operation: "update", payload, move: null },
      ]);
      ok(first.ok);
      const firstId = first.transactions[0]?.entry.transactionId ?? "";
      const second = captureJournalChanges(
        { ...base(), store, committedTransactions: new Set([firstId]) },
        [
          {
            localId: "L-000000000001",
            operation: "update",
            payload: { ...payload, body: "B" },
            move: null,
          },
        ],
      );
      ok(second.ok);
      const secondId = second.transactions[0]?.entry.transactionId ?? "";
      const third = captureJournalChanges(
        {
          ...base(),
          store,
          committedTransactions: new Set([firstId, secondId]),
        },
        [
          {
            localId: "L-000000000001",
            operation: "update",
            payload,
            move: null,
          },
        ],
      );
      ok(third.ok);
      const thirdEntry = third.transactions[0]?.entry;
      ok(thirdEntry !== undefined);
      strictEqual(thirdEntry.transactionId !== firstId, true);
      strictEqual(thirdEntry.transactionId !== secondId, true);
      strictEqual(third.transactions[0]?.reused, false);
      strictEqual(
        thirdEntry.route.kind === "routed" ? thirdEntry.route.sequence : -1,
        3,
      );
      strictEqual(
        readdirSync(collectionJournalDir(store)).length,
        3,
        "no committed journal was overwritten",
      );
    }));

  it("does not reuse an uncommitted journal whose route destination changed", () =>
    withStore((store) => {
      const first = captureJournalChanges({ ...base(), store }, [
        { localId: "L-000000000001", operation: "update", payload, move: null },
      ]);
      ok(first.ok);
      const changed = captureJournalChanges(
        { ...base(), store, decision: routedOther() },
        [
          {
            localId: "L-000000000001",
            operation: "update",
            payload,
            move: null,
          },
        ],
      );
      ok(changed.ok);
      const entry = changed.transactions[0]?.entry;
      ok(entry !== undefined);
      strictEqual(changed.transactions[0]?.reused, false);
      strictEqual(
        entry.transactionId !== first.transactions[0]?.entry.transactionId,
        true,
      );
    }));

  it("fails closed when an invalid journal file exists", () =>
    withStore((store) => {
      writeJournalEntry(store, journalEntry());
      writeFileSync(join(collectionJournalDir(store), "broken.json"), "{}");
      deepStrictEqual(
        captureJournalChanges({ ...base(), store }, [
          { localId: "L-000000000002", operation: "add", payload, move: null },
        ]),
        { ok: false, reason: "journal-invalid" },
      );
    }));

  it("reads the committed transaction set from git", () => {
    const read = readCommittedJournalTransactions(
      "/store",
      committedGit([makeUuid(401), makeUuid(402)]),
    );
    ok(read.ok);
    deepStrictEqual([...read.transactions].sort(), [
      makeUuid(401),
      makeUuid(402),
    ]);
    deepStrictEqual(
      readCommittedJournalTransactions("/store", () => ({
        ok: false,
        status: 128,
      })),
      { ok: false, reason: "history-unreadable" },
    );
  });

  it("never discards a committed journal through the discard helper", () =>
    withStore((store) => {
      const captured = captureJournalChanges({ ...base(), store }, [
        { localId: "L-000000000001", operation: "add", payload, move: null },
      ]);
      ok(captured.ok);
      const transactionId = captured.transactions[0]?.entry.transactionId ?? "";
      strictEqual(
        discardJournalEntry(store, transactionId, { committed: true }),
        false,
      );
      ok(
        scanJournal(store).ok &&
          (scanJournal(store) as { entries: readonly unknown[] }).entries
            .length === 1,
      );
      strictEqual(discardJournalEntry(store, transactionId), true);
    }));
});

describe("ensureMachineId fail-closed", () => {
  it("does not mint a new ID when the journal directory holds an invalid file", () =>
    withStore((store) => {
      mkdirSync(collectionJournalDir(store), { recursive: true });
      writeFileSync(join(collectionJournalDir(store), "broken.json"), "{}");
      deepStrictEqual(ensureMachineId(store), {
        ok: false,
        reason: "machine-id-unreadable",
      });
      strictEqual(existsSync(machineIdPath(store)), false);
    }));

  it("does not mint a new ID when the journal is unreadable", () =>
    withStore((store) => {
      mkdirSync(store, { recursive: true });
      writeFileSync(collectionJournalDir(store), "not a directory");
      deepStrictEqual(ensureMachineId(store), {
        ok: false,
        reason: "machine-id-unreadable",
      });
    }));
});

// ---- 回帰: 入れ子 symlink の拒否・symlink された境界・seq2 の再試行 -------------

describe("containment and seq2 retry", () => {
  it("refuses a nested symlink parent inside the store instead of writing outside", () =>
    withStore((store) => {
      mkdirSync(store, { recursive: true });
      const outside = join(store, "..", "outside-state");
      mkdirSync(outside, { recursive: true });
      // store/.state は machine ID の親。直接の親だけでなく 1 段下の symlink も拒否する。
      symlinkSync(outside, join(store, ".state"));
      deepStrictEqual(ensureMachineId(store), {
        ok: false,
        reason: "machine-id-unreadable",
      });
      deepStrictEqual(readdirSync(outside), []);
    }));

  it("accepts a store reached through a symlinked root (macOS temp prefix)", () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-collection-journal-link-")),
    );
    try {
      const real = join(root, "real-store");
      mkdirSync(real);
      const link = join(root, "store-link");
      symlinkSync(real, link);
      const entry = journalEntry();
      deepStrictEqual(writeJournalEntry(link, entry), {
        ok: true,
        reused: false,
      });
      strictEqual(
        existsSync(
          join(real, "collection-journal", `${entry.transactionId}.json`),
        ),
        true,
      );
      const scanned = scanJournal(link);
      ok(scanned.ok);
      strictEqual(scanned.entries.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reuses the uncommitted seq2 transaction after a committed predecessor and failed commit", () =>
    withStore((store) => {
      const context = (committed: ReadonlySet<string>) => ({
        store,
        machineId: MACHINE_ID,
        repoKey: REPO_KEY,
        channel: "learnings" as const,
        decision: routedAcme(),
        committedTransactions: committed,
      });
      const localId = "L-000000000001";
      const first = captureJournalChanges(context(new Set()), [
        {
          localId,
          operation: "update",
          payload: defaultPutPayload(),
          move: null,
        },
      ]);
      ok(first.ok);
      const seq1 = first.transactions[0];
      ok(seq1 !== undefined);
      ok(seq1.entry.route.kind === "routed");
      strictEqual(seq1.entry.route.sequence, 1);

      // 前件は commit 済み。seq2 は commit に失敗して work tree に残っている。
      const committed = new Set([seq1.entry.transactionId]);
      const changedPayload: SharedEntryPayload = {
        ...defaultPutPayload(),
        body: "seq2 の本文",
      };
      const second = captureJournalChanges(context(committed), [
        { localId, operation: "update", payload: changedPayload, move: null },
      ]);
      ok(second.ok);
      const seq2 = second.transactions[0];
      ok(seq2 !== undefined);
      ok(seq2.entry.route.kind === "routed");
      strictEqual(seq2.entry.route.sequence, 2);
      strictEqual(seq2.entry.route.previousEventId, seq1.entry.route.eventId);

      // 同じ transaction・event を再試行する（二重 event を作らない）。
      const retried = captureJournalChanges(context(committed), [
        { localId, operation: "update", payload: changedPayload, move: null },
      ]);
      ok(retried.ok);
      const again = retried.transactions[0];
      ok(again !== undefined);
      strictEqual(again.entry.transactionId, seq2.entry.transactionId);
      strictEqual(again.reused, true);
      ok(again.entry.route.kind === "routed");
      strictEqual(again.entry.route.eventId, seq2.entry.route.eventId);
      const scanned = scanJournal(store);
      ok(scanned.ok);
      strictEqual(scanned.entries.length, 2);
    }));
});
