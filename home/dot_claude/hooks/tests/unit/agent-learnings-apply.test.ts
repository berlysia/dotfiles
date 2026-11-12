import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  abandonPendingApplies,
  applyChange as applyChangeImpl,
  previewChange,
  prepareVotingInput,
  reconcileLedger,
  submitVote,
} from "../../lib/agent-learnings/core/apply.ts";
import {
  readLearnings,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";
import {
  appendLedgerRecord,
  ledgerPath,
  readLedger,
  revisionOf,
  type LedgerRecord,
} from "../../lib/agent-learnings/core/votes.ts";
import type { LearningEntry } from "../../lib/agent-learnings/core/learnings-file.ts";
import { MAX_ENTRIES } from "../../lib/agent-learnings/core/ops.ts";

const TODAY = "2026-11-08";
const STAMP = `${TODAY}T00:00:00Z`;
const NOW = `${TODAY}T00:00:00.000Z`;
const LATER = `${TODAY}T12:34:56.789Z`;
const A = "L-000000000001" as const;
const B = "L-000000000002" as const;
const P1 = "P-000000000001" as const;

describe("shared voting input preparation", () => {
  const raw = {
    operation: "vote" as const,
    target: A,
    session: "s1",
    fact: "private\n event",
  };
  it("redacts and folds whitespace identically on repeated preparation", () => {
    const result = prepareVotingInput(raw, [/private/g]);
    ok(result.ok);
    ok(!result.value.fact.includes("private"));
    ok(result.value.fact.endsWith(" event"));
    deepStrictEqual(prepareVotingInput(result.value, [/private/g]), result);
    const folded = prepareVotingInput({ ...raw, fact: "first\n\tsecond" }, []);
    ok(folded.ok);
    strictEqual(folded.value.fact, "first second");
  });
  for (const change of [
    { fact: "a".repeat(201) },
    { fact: "https://example.com" },
    { session: ".." },
    { session: "a/b" },
    { target: "R-000000000001" },
    { operation: "propose" as const, target: P1, title: "title", body: "body" },
    {
      operation: "propose" as const,
      title: "https://example.com",
      body: "body",
    },
    { operation: "propose" as const, title: "title", body: "bad < body" },
  ])
    it(`rejects ${JSON.stringify(change)}`, () => {
      strictEqual(prepareVotingInput({ ...raw, ...change }, []).ok, false);
    });
});
const H1 = "A-000000000001" as const;
const H2 = "A-000000000002" as const;
const H3 = "A-000000000003" as const;

const entry = (
  id: typeof A | typeof B,
  title = `title ${id}`,
  body = `body ${id}`,
  over: Partial<LearningEntry> = {},
): LearningEntry => ({
  id,
  title,
  body,
  seen: 3,
  repos: ["github.com/example/repo"],
  updated: STAMP,
  extra: [["custom", "kept"]],
  ...over,
});

const vote = (
  target: typeof A | typeof B | typeof P1,
  session: string,
  rev: string,
): LedgerRecord => ({
  v: 1,
  kind: "vote",
  target,
  rev,
  fact: `fact from ${session}`,
  session,
  reader: "claude",
  repoKey: null,
  at: NOW,
});

const proposal = (
  targetEntry = entry(A),
  title = "Replacement title",
  body = "Replacement body.",
): LedgerRecord => ({
  v: 1,
  kind: "propose",
  id: P1,
  target: targetEntry.id,
  rev: revisionOf(targetEntry),
  title,
  body,
  fact: "The replacement fixes the issue.",
  session: "s1",
  reader: "claude",
  repoKey: null,
  at: NOW,
});

const applyRecord = (
  over: Partial<Extract<LedgerRecord, { kind: "apply" }>> = {},
): Extract<LedgerRecord, { kind: "apply" }> => ({
  v: 1,
  kind: "apply",
  id: H1,
  target: A,
  action: "retire",
  by: "votes",
  before: entry(A),
  after: {
    ...entry(A),
    extra: [
      ["custom", "kept"],
      ["retired", TODAY],
      ["by", "votes"],
    ],
  },
  from: "common",
  to: "retired",
  evidence: [
    { session: "s1", fact: "first fact" },
    { session: "s2", fact: "second fact" },
  ],
  at: NOW,
  ...over,
});

const withStore = (fn: (store: string) => void): void => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "al-apply-")));
  const store = join(root, "store");
  mkdirSync(store);
  try {
    ok(
      writeLearnings(store, {
        format: 2,
        key: "common",
        readOnly: false,
        entries: [],
      }).ok,
    );
    ok(
      writeLearnings(store, {
        format: 2,
        key: "retired",
        readOnly: false,
        entries: [],
      }).ok,
    );
    fn(store);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const writeFiles = (
  store: string,
  common: LearningEntry[],
  retired: LearningEntry[] = [],
): void => {
  ok(
    writeLearnings(store, {
      format: 2,
      key: "common",
      readOnly: false,
      entries: common,
    }).ok,
  );
  ok(
    writeLearnings(store, {
      format: 2,
      key: "retired",
      readOnly: false,
      entries: retired,
    }).ok,
  );
};

const append = (store: string, record: LedgerRecord): void => {
  const result = appendLedgerRecord(store, record);
  ok(result.ok, result.ok ? "" : result.reason);
};

const failWriteAt = (
  failAt: number,
  calls: string[],
): typeof writeLearnings => {
  let count = 0;
  return (store, file) => {
    calls.push(file.key);
    count += 1;
    if (count === failAt)
      return { ok: false, reason: "injected write failure" };
    return writeLearnings(store, file);
  };
};

const nextApplyId = (() => {
  let id = 0x100;
  return (): `A-${string}` => {
    const value = id;
    id += 1;
    return `A-${value.toString(16).padStart(12, "0")}`;
  };
})();

const reconcileAt = (store: string, now = NOW) =>
  reconcileLedger({ store, today: STAMP, now, newApplyId: nextApplyId });

const reconcile = (store: string) => reconcileAt(store);

const applyChange = (
  input: Omit<Parameters<typeof applyChangeImpl>[0], "now">,
) => applyChangeImpl({ ...input, now: NOW });

describe("agent-learnings apply and reconciliation", () => {
  it("previews a human change without writing the ledger or learning files", () => {
    withStore((store) => {
      const original = entry(A);
      writeFiles(store, [original]);
      const commonBefore = readFileSync(join(store, "common.md"), "utf8");
      const retiredBefore = readFileSync(join(store, "retired.md"), "utf8");

      const preview = previewChange({
        store,
        target: A,
        action: "retire",
        by: "human",
        today: STAMP,
        now: NOW,
      });

      ok(preview.ok);
      strictEqual(preview.snapshot.before?.title, original.title);
      strictEqual(preview.snapshot.before?.body, original.body);
      strictEqual(readFileSync(join(store, "common.md"), "utf8"), commonBefore);
      strictEqual(
        readFileSync(join(store, "retired.md"), "utf8"),
        retiredBefore,
      );
      const ledger = readLedger(store);
      ok(ledger.ok);
      strictEqual(ledger.records.length, 0);
    });
  });

  it("abandons every pending apply together without changing learning files", () => {
    withStore((store) => {
      writeFiles(store, [entry(A), entry(B)]);
      append(store, applyRecord({ id: H1 }));
      append(store, applyRecord({ id: H2, target: B }));
      const commonBefore = readFileSync(join(store, "common.md"), "utf8");
      const retiredBefore = readFileSync(join(store, "retired.md"), "utf8");

      const abandoned = abandonPendingApplies({
        store,
        now: LATER,
        expectedIds: [H1, H2],
      });

      ok(abandoned.ok);
      deepStrictEqual(
        abandoned.applies.map((apply) => apply.id),
        [H1, H2],
      );
      strictEqual(readFileSync(join(store, "common.md"), "utf8"), commonBefore);
      strictEqual(
        readFileSync(join(store, "retired.md"), "utf8"),
        retiredBefore,
      );
      const ledger = readLedger(store);
      ok(ledger.ok);
      deepStrictEqual(
        ledger.records
          .filter((record) => record.kind === "abandon")
          .map((record) => [record.apply, record.reason, record.at]),
        [
          [H1, "manual", LATER],
          [H2, "manual", LATER],
        ],
      );
    });
  });

  it("refuses to manually abandon one pending apply", () => {
    withStore((store) => {
      append(store, applyRecord({ id: H1 }));
      const before = readFileSync(ledgerPath(store), "utf8");

      const result = abandonPendingApplies({
        store,
        now: LATER,
        expectedIds: [H1],
      });

      deepStrictEqual(result, { ok: false, reason: "not-inconsistent" });
      strictEqual(readFileSync(ledgerPath(store), "utf8"), before);
    });
  });

  it("retires an entry after two sessions vote", () => {
    withStore((store) => {
      const original = entry(A);
      writeFiles(store, [original]);
      const rev = revisionOf(original);
      append(store, vote(A, "s1", rev));
      append(store, vote(A, "s2", rev));
      const result = reconcile(store);
      ok(result.ok);
      strictEqual(result.applied.length, 1);
      const common = readLearnings(store, "common");
      const retired = readLearnings(store, "retired");
      ok(common.ok && retired.ok);
      strictEqual(common.value.entries.length, 0);
      deepStrictEqual(retired.value.entries[0]?.extra, [
        ["custom", "kept"],
        ["retired", TODAY],
        ["by", "votes"],
      ]);
      deepStrictEqual(result.applied[0]?.evidence, [
        { session: "s1", fact: "fact from s1" },
        { session: "s2", fact: "fact from s2" },
      ]);
      const ledger = readLedger(store);
      ok(ledger.ok);
      const applied = ledger.records.find((row) => row.kind === "apply");
      ok(applied?.kind === "apply");
      deepStrictEqual(applied.evidence, result.applied[0]?.evidence);
      deepStrictEqual(
        ledger.records
          .filter((row) => row.kind === "apply" || row.kind === "done")
          .map((row) => row.kind),
        ["apply", "done"],
      );
    });
  });

  it("replaces the proposal text and preserves common metadata", () => {
    withStore((store) => {
      const original = entry(A);
      writeFiles(store, [original]);
      const p = proposal(original);
      append(store, p);
      append(store, vote(P1, "s2", p.rev));
      const result = reconcile(store);
      ok(result.ok);
      const common = readLearnings(store, "common");
      ok(common.ok);
      const updated = common.value.entries[0];
      strictEqual(updated?.title, "Replacement title");
      strictEqual(updated?.body, "Replacement body.");
      strictEqual(updated?.seen, original.seen);
      deepStrictEqual(updated?.repos, original.repos);
      deepStrictEqual(updated?.extra, original.extra);
      strictEqual(updated?.updated, STAMP);
      const ledger = readLedger(store);
      ok(ledger.ok);
      const applied = ledger.records.find((row) => row.kind === "apply");
      ok(applied?.kind === "apply");
      strictEqual(applied.proposal, P1);
      strictEqual(ledger.records.at(-1)?.kind, "done");
    });
  });

  it("finishes retirement from apply-only, half-written, and already-written states", () => {
    const scenarios: Array<{
      common: LearningEntry[];
      retired: LearningEntry[];
    }> = [
      { common: [entry(A)], retired: [] },
      { common: [entry(A)], retired: [applyRecord().after as LearningEntry] },
      { common: [], retired: [applyRecord().after as LearningEntry] },
    ];
    for (const scenario of scenarios) {
      withStore((store) => {
        writeFiles(store, scenario.common, scenario.retired);
        append(store, applyRecord());
        const result = reconcileAt(store, LATER);
        ok(result.ok);
        const common = readLearnings(store, "common");
        const retired = readLearnings(store, "retired");
        ok(common.ok && retired.ok);
        strictEqual(
          common.value.entries.filter((item) => item.id === A).length,
          0,
        );
        strictEqual(
          retired.value.entries.filter((item) => item.id === A).length,
          1,
        );
        strictEqual(result.applied[0]?.id, H1);
        const ledger = readLedger(store);
        ok(ledger.ok);
        const terminal = ledger.records.at(-1);
        ok(terminal?.kind === "done");
        strictEqual(terminal.at, LATER);
      });
    }
  });

  it("retires a target already duplicated across common and retired", () => {
    withStore((store) => {
      const original = entry(A);
      writeFiles(store, [original], [applyRecord().after as LearningEntry]);
      const rev = revisionOf(original);
      append(store, vote(A, "s1", rev));
      append(store, vote(A, "s2", rev));

      const result = reconcile(store);

      ok(result.ok);
      strictEqual(result.applied.length, 1);
      const common = readLearnings(store, "common");
      const retired = readLearnings(store, "retired");
      ok(common.ok && retired.ok);
      strictEqual(
        common.value.entries.filter((item) => item.id === A).length,
        0,
      );
      strictEqual(
        retired.value.entries.filter((item) => item.id === A).length,
        1,
      );
    });
  });

  it("reports a mid-reconcile write failure and retries the remaining target", () => {
    withStore((store) => {
      const first = entry(A);
      const second = entry(B);
      writeFiles(store, [first, second]);
      append(store, vote(A, "s1", revisionOf(first)));
      append(store, vote(A, "s2", revisionOf(first)));
      append(store, vote(B, "s3", revisionOf(second)));
      append(store, vote(B, "s4", revisionOf(second)));
      const writes: string[] = [];

      const interrupted = reconcileLedger({
        store,
        today: STAMP,
        now: NOW,
        newApplyId: nextApplyId,
        writeLearnings: failWriteAt(2, writes),
      });

      deepStrictEqual(writes, ["retired", "common"]);
      deepStrictEqual(interrupted, {
        ok: false,
        reason: "write-failed",
        applied: [],
        skippedCount: 0,
        abandonedCount: 0,
        ledgerInconsistent: false,
      });
      const retried = reconcileAt(store, LATER);
      ok(retried.ok);
      strictEqual(retried.applied.length, 2);
      const common = readLearnings(store, "common");
      const retired = readLearnings(store, "retired");
      ok(common.ok && retired.ok);
      strictEqual(common.value.entries.length, 0);
      strictEqual(retired.value.entries.length, 2);
    });
  });

  it("keeps until through a retire and a restore of a common entry", () => {
    withStore((store) => {
      writeFiles(store, [
        entry(A, undefined, undefined, { extra: [["until", "2026-12-31"]] }),
      ]);
      const retire = applyChangeImpl({
        store,
        id: H1,
        target: A,
        action: "retire",
        by: "human",
        today: STAMP,
        now: NOW,
      });
      ok(retire.ok, JSON.stringify(retire));
      const restore = applyChangeImpl({
        store,
        id: H2,
        target: A,
        action: "restore",
        by: "human",
        today: STAMP,
        now: NOW,
      });
      ok(restore.ok, JSON.stringify(restore));
      const common = readLearnings(store, "common");
      ok(common.ok);
      deepStrictEqual(common.value.entries.find((e) => e.id === A)?.extra, [
        ["until", "2026-12-31"],
      ]);
    });
  });
  it("guards retire and restore write order with injected second-write failures", () => {
    withStore((store) => {
      writeFiles(store, [entry(A)]);
      const retireWrites: string[] = [];
      const retire = applyChangeImpl({
        store,
        id: H1,
        target: A,
        action: "retire",
        by: "human",
        today: STAMP,
        now: NOW,
        writeLearnings: failWriteAt(2, retireWrites),
      });
      deepStrictEqual(retire, { ok: false, reason: "write-failed" });
      deepStrictEqual(retireWrites, ["retired", "common"]);
      const halfRetiredCommon = readLearnings(store, "common");
      const halfRetiredRetired = readLearnings(store, "retired");
      ok(halfRetiredCommon.ok && halfRetiredRetired.ok);
      strictEqual(halfRetiredCommon.value.entries.length, 1);
      strictEqual(halfRetiredRetired.value.entries.length, 1);
      ok(reconcileAt(store, LATER).ok);

      const restoreWrites: string[] = [];
      const restore = applyChangeImpl({
        store,
        id: H2,
        target: A,
        action: "restore",
        by: "human",
        today: STAMP,
        now: NOW,
        writeLearnings: failWriteAt(2, restoreWrites),
      });
      deepStrictEqual(restore, { ok: false, reason: "write-failed" });
      deepStrictEqual(restoreWrites, ["common", "retired"]);
      const halfRestoredCommon = readLearnings(store, "common");
      const halfRestoredRetired = readLearnings(store, "retired");
      ok(halfRestoredCommon.ok && halfRestoredRetired.ok);
      strictEqual(halfRestoredCommon.value.entries.length, 1);
      strictEqual(halfRestoredRetired.value.entries.length, 1);
      ok(reconcileAt(store, LATER).ok);
      const finalCommon = readLearnings(store, "common");
      const finalRetired = readLearnings(store, "retired");
      ok(finalCommon.ok && finalRetired.ok);
      strictEqual(finalCommon.value.entries.length, 1);
      strictEqual(finalRetired.value.entries.length, 0);
    });
  });

  it("finishes replacement from apply-only and already-written states", () => {
    const before = entry(A);
    const after = {
      ...before,
      title: "Replacement title",
      body: "Replacement body.",
    };
    const row = applyRecord({
      action: "replace",
      before,
      after,
      proposal: P1,
      from: "common",
      to: "common",
    });
    for (const current of [before, after]) {
      withStore((store) => {
        writeFiles(store, [current]);
        append(store, row);
        const result = reconcile(store);
        ok(result.ok);
        const common = readLearnings(store, "common");
        ok(common.ok);
        strictEqual(common.value.entries[0]?.title, after.title);
        strictEqual(common.value.entries[0]?.body, after.body);
        strictEqual(result.applied[0]?.id, H1);
      });
    }
  });

  it("finishes restoring a duplicated id by removing its retired copy", () => {
    withStore((store) => {
      const restored = entry(A);
      const retired = applyRecord().after as LearningEntry;
      writeFiles(
        store,
        [{ ...restored, body: "human edit after restore" }],
        [retired],
      );
      append(
        store,
        applyRecord({
          action: "restore",
          before: retired,
          after: restored,
          from: "retired",
          to: "common",
          undoes: H2,
        }),
      );

      const result = reconcile(store);

      ok(result.ok);
      strictEqual(result.abandonedCount, 0);
      const common = readLearnings(store, "common");
      const retiredFile = readLearnings(store, "retired");
      ok(common.ok && retiredFile.ok);
      strictEqual(common.value.entries.length, 1);
      strictEqual(common.value.entries[0]?.body, "human edit after restore");
      strictEqual(retiredFile.value.entries.length, 0);
      strictEqual(readLedger(store).records.at(-1)?.kind, "done");
    });
  });

  it("finishes retirement restore from apply-only and half-written states", () => {
    const retirement = applyRecord();
    const restored = applyRecord({
      id: H2,
      action: "restore",
      by: "human",
      before: retirement.after,
      after: retirement.before,
      from: "retired",
      to: "common",
      undoes: H1,
    });
    for (const common of [[], [retirement.before as LearningEntry]]) {
      withStore((store) => {
        writeFiles(store, common, [retirement.after as LearningEntry]);
        append(store, retirement);
        append(store, { v: 1, kind: "done", apply: H1, at: NOW });
        append(store, restored);
        const result = reconcile(store);
        ok(result.ok);
        strictEqual(result.applied[0]?.id, H2);
        const restoredCommon = readLearnings(store, "common");
        const retired = readLearnings(store, "retired");
        ok(restoredCommon.ok && retired.ok);
        deepStrictEqual(restoredCommon.value.entries, [retirement.before]);
        strictEqual(retired.value.entries.length, 0);
      });
    }
  });

  it("finishes replacement restore from apply-only and already-restored states", () => {
    const before = entry(A, "Original title", "Original body");
    const after = {
      ...before,
      title: "Replacement title",
      body: "Replacement body.",
    };
    const replacement = applyRecord({
      action: "replace",
      before,
      after,
      proposal: P1,
      from: "common",
      to: "common",
    });
    const restored = applyRecord({
      id: H2,
      action: "restore",
      by: "human",
      before: after,
      after: before,
      from: "common",
      to: "common",
      undoes: H1,
    });
    for (const current of [after, before]) {
      withStore((store) => {
        writeFiles(store, [current]);
        append(store, replacement);
        append(store, { v: 1, kind: "done", apply: H1, at: NOW });
        append(store, restored);
        const result = reconcile(store);
        ok(result.ok);
        strictEqual(result.applied[0]?.id, H2);
        const common = readLearnings(store, "common");
        ok(common.ok);
        strictEqual(common.value.entries[0]?.title, before.title);
        strictEqual(common.value.entries[0]?.body, before.body);
      });
    }
  });

  it("abandons a pending replacement after a human changed its text", () => {
    withStore((store) => {
      const before = entry(A);
      const after = {
        ...before,
        title: "Replacement title",
        body: "Replacement body.",
      };
      writeFiles(store, [{ ...before, body: "Human edit while stopped." }]);
      append(
        store,
        applyRecord({
          action: "replace",
          before,
          after,
          proposal: P1,
          from: "common",
          to: "common",
        }),
      );
      const result = reconcileAt(store, LATER);
      ok(result.ok);
      strictEqual(result.abandonedCount, 1);
      const common = readLearnings(store, "common");
      ok(common.ok);
      strictEqual(common.value.entries[0]?.body, "Human edit while stopped.");
      const ledger = readLedger(store);
      ok(ledger.ok);
      const abandon = ledger.records.at(-1);
      ok(abandon?.kind === "abandon");
      strictEqual(abandon.at, LATER);
    });
  });

  it("rejects restore when the original heading is already used", () => {
    withStore((store) => {
      const before = entry(A, "Original heading");
      const after = { ...before, title: "Replacement heading" };
      writeFiles(store, [after, entry(B, "Original heading")]);
      append(
        store,
        applyRecord({
          action: "replace",
          before,
          after,
          proposal: P1,
          from: "common",
          to: "common",
        }),
      );
      append(store, { v: 1, kind: "done", apply: H1, at: NOW });
      const beforeLedger = readFileSync(ledgerPath(store), "utf8");
      const result = applyChange({
        store,
        id: H2,
        target: A,
        action: "restore",
        by: "human",
        today: STAMP,
      });
      deepStrictEqual(result, { ok: false, reason: "heading-conflict" });
      strictEqual(readFileSync(ledgerPath(store), "utf8"), beforeLedger);
    });
  });

  it("rejects restore when there is no previous apply", () => {
    withStore((store) => {
      writeFiles(store, [entry(A)]);
      deepStrictEqual(
        applyChange({
          store,
          id: H1,
          target: A,
          action: "restore",
          by: "human",
          today: STAMP,
        }),
        {
          ok: false,
          reason: "nothing-to-undo",
        },
      );
    });
  });

  it("restores the last completed apply before an abandoned apply", () => {
    withStore((store) => {
      const first = applyRecord();
      writeFiles(store, [], [first.after as LearningEntry]);
      append(store, first);
      append(store, { v: 1, kind: "done", apply: H1, at: NOW });
      append(
        store,
        applyRecord({
          id: H2,
          action: "replace",
          from: "common",
          to: "common",
        }),
      );
      append(store, {
        v: 1,
        kind: "abandon",
        apply: H2,
        reason: "not applicable",
        at: NOW,
      });
      const result = applyChange({
        store,
        id: H3,
        target: A,
        action: "restore",
        by: "human",
        today: STAMP,
      });
      ok(result.ok);
      const common = readLearnings(store, "common");
      const retired = readLearnings(store, "retired");
      ok(common.ok && retired.ok);
      strictEqual(common.value.entries[0]?.id, A);
      strictEqual(retired.value.entries.length, 0);
    });
  });

  it("rejects voting with two unfinished applies without changing the ledger", () => {
    withStore((store) => {
      const row1 = applyRecord({ id: H1 });
      const row2 = applyRecord({ id: H2, target: B });
      append(store, row1);
      append(store, row2);
      const before = readFileSync(ledgerPath(store), "utf8");
      const result = submitVote({
        store,
        record: vote(A, "s1", revisionOf(entry(A))),
        now: NOW,
      });
      deepStrictEqual(result, { ok: false, reason: "ledger-inconsistent" });
      strictEqual(readFileSync(ledgerPath(store), "utf8"), before);
    });
  });

  it("rejects a duplicate vote without appending another row", () => {
    withStore((store) => {
      const original = entry(A);
      writeFiles(store, [original]);
      const first = vote(A, "s1", revisionOf(original));
      append(store, first);
      const before = readFileSync(ledgerPath(store), "utf8");
      const result = submitVote({
        store,
        record: { ...first, fact: "different fact" },
        now: NOW,
      });
      deepStrictEqual(result, { ok: false, reason: "duplicate-session" });
      strictEqual(readFileSync(ledgerPath(store), "utf8"), before);
    });
  });

  it("restores replacement text while preserving later seen and repo metadata", () => {
    withStore((store) => {
      const before = entry(A, "Original title", "Original body");
      writeFiles(store, [before]);
      const p = proposal(before);
      append(store, p);
      append(store, vote(P1, "s2", p.rev));
      const replaced = applyChange({
        store,
        id: H1,
        target: A,
        action: "replace",
        by: "votes",
        today: STAMP,
        proposal: P1,
      });
      ok(replaced.ok);
      const common = readLearnings(store, "common");
      ok(common.ok);
      const currentEntry = common.value.entries[0];
      ok(currentEntry);
      const promoted = {
        ...currentEntry,
        seen: 9,
        repos: ["github.com/another/repo"],
      };
      writeFiles(store, [promoted]);
      const restored = applyChange({
        store,
        id: H2,
        target: A,
        action: "restore",
        by: "human",
        today: STAMP,
      });
      ok(restored.ok);
      const after = readLearnings(store, "common");
      ok(after.ok);
      strictEqual(after.value.entries[0]?.title, before.title);
      strictEqual(after.value.entries[0]?.body, before.body);
      strictEqual(after.value.entries[0]?.seen, 9);
      deepStrictEqual(after.value.entries[0]?.repos, [
        "github.com/another/repo",
      ]);
    });
  });

  it("clears src, why and the review marks on replacement and brings them back on restore", () => {
    withStore((store) => {
      const marks: Array<[string, string]> = [
        ["custom", "kept"],
        ["src", "1a2b3c4d@10-20"],
        ["why", "observed"],
        ["checked", "2026-11-01T00:00:00Z"],
        ["doubt", "2026-11-02T00:00:00Z"],
        ["dup", B],
      ];
      const before = entry(A, "Original title", "Original body", {
        extra: marks,
      });
      writeFiles(store, [before]);
      const p = proposal(before);
      append(store, p);
      append(store, vote(P1, "s2", p.rev));
      ok(
        applyChange({
          store,
          id: H1,
          target: A,
          action: "replace",
          by: "votes",
          today: STAMP,
          proposal: P1,
        }).ok,
      );
      const replaced = readLearnings(store, "common");
      ok(replaced.ok);
      deepStrictEqual(replaced.value.entries[0]?.extra, [["custom", "kept"]]);
      ok(
        applyChange({
          store,
          id: H2,
          target: A,
          action: "restore",
          by: "human",
          today: STAMP,
        }).ok,
      );
      const restored = readLearnings(store, "common");
      ok(restored.ok);
      deepStrictEqual(
        [...(restored.value.entries[0]?.extra ?? [])].sort(),
        [...marks].sort(),
      );
      strictEqual(restored.value.entries[0]?.updated, STAMP);
    });
  });

  it("restores the earlier text and reports when a human edit is overwritten", () => {
    withStore((store) => {
      const before = entry(A, "Original title", "Original body");
      writeFiles(store, [before]);
      const p = proposal(before);
      append(store, p);
      append(store, vote(P1, "s2", p.rev));
      ok(
        applyChange({
          store,
          id: H1,
          target: A,
          action: "replace",
          by: "votes",
          today: STAMP,
          proposal: P1,
        }).ok,
      );
      const current = readLearnings(store, "common");
      ok(current.ok);
      const currentEntry = current.value.entries[0];
      ok(currentEntry);
      writeFiles(store, [{ ...currentEntry, body: "human edit" }]);
      const result = applyChange({
        store,
        id: H2,
        target: A,
        action: "restore",
        by: "human",
        today: STAMP,
      });
      ok(result.ok);
      strictEqual(result.value.message, "人の編集を上書きした");
      const common = readLearnings(store, "common");
      ok(common.ok);
      strictEqual(common.value.entries[0]?.body, "Original body");
    });
  });

  it("does not allow two consecutive restores", () => {
    withStore((store) => {
      const original = entry(A);
      writeFiles(store, [original]);
      ok(
        applyChange({
          store,
          id: H1,
          target: A,
          action: "retire",
          by: "human",
          today: STAMP,
        }).ok,
      );
      ok(
        applyChange({
          store,
          id: H2,
          target: A,
          action: "restore",
          by: "human",
          today: STAMP,
        }).ok,
      );
      deepStrictEqual(
        applyChange({
          store,
          id: H3,
          target: A,
          action: "restore",
          by: "human",
          today: STAMP,
        }),
        {
          ok: false,
          reason: "nothing-to-undo",
        },
      );
    });
  });

  it("refuses to restore a retired entry when common is full", () => {
    withStore((store) => {
      const original = entry(A);
      const filled = Array.from({ length: MAX_ENTRIES }, (_, index) =>
        entry(`L-${(index + 10).toString(16).padStart(12, "0")}` as typeof A),
      );
      writeFiles(store, filled, [applyRecord().after as LearningEntry]);
      append(store, applyRecord());
      append(store, { v: 1, kind: "done", apply: H1, at: NOW });
      const before = readFileSync(ledgerPath(store), "utf8");
      const result = applyChange({
        store,
        id: H2,
        target: A,
        action: "restore",
        by: "human",
        today: STAMP,
      });
      deepStrictEqual(result, { ok: false, reason: "common-full" });
      strictEqual(readFileSync(ledgerPath(store), "utf8"), before);
      strictEqual(original.id, A);
    });
  });

  it("does not revisit a completed apply after a later human edit", () => {
    withStore((store) => {
      const before = entry(A);
      const after = {
        ...before,
        title: "Replaced title",
        body: "Replaced body",
      };
      writeFiles(store, [{ ...after, body: "human edit after completion" }]);
      append(
        store,
        applyRecord({
          action: "replace",
          before,
          after,
          proposal: P1,
          from: "common",
          to: "common",
        }),
      );
      append(store, { v: 1, kind: "done", apply: H1, at: NOW });
      const result = reconcile(store);
      ok(result.ok);
      strictEqual(result.applied.length, 0);
      const common = readLearnings(store, "common");
      ok(common.ok);
      strictEqual(common.value.entries[0]?.body, "human edit after completion");
    });
  });

  it("abandons a retirement apply when the target is in neither file", () => {
    withStore((store) => {
      append(store, applyRecord());
      const result = reconcileAt(store, LATER);
      ok(result.ok);
      strictEqual(result.abandonedCount, 1);
      const common = readLearnings(store, "common");
      const retired = readLearnings(store, "retired");
      ok(common.ok && retired.ok);
      strictEqual(common.value.entries.length, 0);
      strictEqual(retired.value.entries.length, 0);
      const ledger = readLedger(store);
      ok(ledger.ok);
      const abandon = ledger.records.at(-1);
      ok(abandon?.kind === "abandon");
      strictEqual(abandon.at, LATER);
      const ledgerLength = ledger.records.length;

      const again = reconcile(store);

      ok(again.ok);
      strictEqual(again.abandonedCount, 0);
      strictEqual(again.applied.length, 0);
      const afterAgain = readLedger(store);
      ok(afterAgain.ok);
      strictEqual(afterAgain.records.length, ledgerLength);
    });
  });

  it("returns ledger-inconsistent for two unfinished applies", () => {
    withStore((store) => {
      append(store, applyRecord({ id: H1 }));
      append(store, applyRecord({ id: H2, target: B }));
      const before = readFileSync(ledgerPath(store), "utf8");
      const result = reconcile(store);
      deepStrictEqual(result, {
        ok: false,
        reason: "ledger-inconsistent",
        applied: [],
        skippedCount: 0,
        abandonedCount: 0,
        ledgerInconsistent: true,
      });
      strictEqual(readFileSync(ledgerPath(store), "utf8"), before);
    });
  });

  it("returns ledger-inconsistent when a single pending apply is not the latest apply", () => {
    withStore((store) => {
      append(store, applyRecord({ id: H1 }));
      append(store, applyRecord({ id: H2, target: B }));
      append(store, { v: 1, kind: "done", apply: H2, at: NOW });

      const result = reconcile(store);

      deepStrictEqual(result, {
        ok: false,
        reason: "ledger-inconsistent",
        applied: [],
        skippedCount: 0,
        abandonedCount: 0,
        ledgerInconsistent: true,
      });
    });
  });

  it("blocks a new apply while an earlier apply is unfinished", () => {
    withStore((store) => {
      writeFiles(store, [entry(A), entry(B)]);
      append(store, applyRecord());
      const before = readFileSync(ledgerPath(store), "utf8");
      deepStrictEqual(
        applyChange({
          store,
          id: H2,
          target: B,
          action: "retire",
          by: "human",
          today: STAMP,
        }),
        {
          ok: false,
          reason: "ledger-inconsistent",
        },
      );
      strictEqual(readFileSync(ledgerPath(store), "utf8"), before);
    });
  });

  it("skips a reached replacement whose new heading conflicts", () => {
    withStore((store) => {
      const original = entry(A, "Original A");
      const other = entry(B, "Already used");
      writeFiles(store, [original, other]);
      const p = proposal(original, other.title);
      append(store, p);
      append(store, vote(P1, "s2", p.rev));
      const result = reconcile(store);
      ok(result.ok);
      strictEqual(result.skippedCount, 1);
      strictEqual(result.applied.length, 0);
      const ledger = readLedger(store);
      ok(ledger.ok);
      strictEqual(
        ledger.records.filter((row) => row.kind === "apply").length,
        0,
      );
    });
  });

  it("counts a reached target that was evicted from common as skipped", () => {
    withStore((store) => {
      const original = entry(A);
      writeFiles(store, []);
      const rev = revisionOf(original);
      append(store, vote(A, "s1", rev));
      append(store, vote(A, "s2", rev));
      const result = reconcile(store);
      ok(result.ok);
      strictEqual(result.skippedCount, 1);
      strictEqual(result.applied.length, 0);
      const ledger = readLedger(store);
      ok(ledger.ok);
      strictEqual(
        ledger.records.filter((row) => row.kind === "apply").length,
        0,
      );
    });
  });
});
