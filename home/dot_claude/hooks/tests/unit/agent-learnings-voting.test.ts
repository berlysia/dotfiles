import { deepStrictEqual, strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LearningEntry } from "../../lib/agent-learnings/core/learnings-file.ts";
import {
  blockedHeadings,
  evaluateAcceptance,
  reachedThresholds,
  openVotes,
  recentApplies,
  ledgerStatus,
  skippedThresholdCount,
} from "../../lib/agent-learnings/core/voting.ts";
import {
  revisionOf,
  LEDGER_MAX_BYTES,
  ledgerPath,
  ledgerSize,
  appendLedgerRecord,
  readLedger,
  type LedgerRecord,
} from "../../lib/agent-learnings/core/votes.ts";
import { LOG_HARD_MAX_BYTES } from "../../lib/agent-learnings/core/store.ts";

const NOW = "2026-11-08T00:00:00.000Z";
const A = "L-000000000001" as const;
const B = "L-000000000002" as const;
const P1 = "P-000000000001" as const;
const P2 = "P-000000000002" as const;
const P3 = "P-000000000003" as const;
const H1 = "A-000000000001" as const;
const H2 = "A-000000000002" as const;
const H3 = "A-000000000003" as const;
const H4 = "A-000000000004" as const;
const entry = (
  id: typeof A | typeof B,
  title = id,
  body = "body",
): LearningEntry => ({
  id,
  title,
  body,
  seen: 1,
  repos: [],
  updated: "2026-11-08T00:00:00Z",
  extra: [],
});
const common = [entry(A), entry(B)];
const revA = revisionOf(common[0] as LearningEntry);
const vote = (
  target: typeof A | typeof P1 | typeof P2 | typeof P3,
  session: string,
  rev = revA,
  at = NOW,
  fact = `fact from ${session}`,
): LedgerRecord => ({
  v: 1,
  kind: "vote",
  target,
  rev,
  fact,
  session,
  reader: "claude",
  repoKey: null,
  at,
});
const propose = (
  id: typeof P1 | typeof P2 | typeof P3,
  session: string,
  rev = revA,
  at = NOW,
): LedgerRecord => ({
  v: 1,
  kind: "propose",
  id,
  target: A,
  rev,
  title: `new ${id}`,
  body: "a replacement",
  fact: `proposal fact ${session}`,
  session,
  reader: "claude",
  repoKey: null,
  at,
});
const apply = (
  id: typeof H1 | typeof H2 | typeof H3,
  target: typeof A = A,
  action: "retire" | "replace" | "restore" = "replace",
  before = entry(target, "X"),
  after: LearningEntry | null = entry(target, "Y"),
  undoes?: typeof H1,
  at = NOW,
): LedgerRecord => ({
  v: 1,
  kind: "apply",
  id,
  target,
  action,
  ...(undoes ? { undoes } : {}),
  by: "votes",
  before,
  after,
  from: "common",
  to: "common",
  evidence: [],
  at,
});

describe("ledger summaries", () => {
  it("only lists current, unexpired proposals", () => {
    const records = [
      propose(P1, "a", revA, "2026-10-24T00:00:00.000Z"),
      propose(P2, "b", "old"),
      propose(P3, "c"),
      vote(P3, "d"),
    ];
    const summary = openVotes({ records, common, now: NOW });
    deepStrictEqual(
      summary.proposals.map((p) => p.id),
      [P3],
    );
    strictEqual(summary.counts.has(P1), false);
    strictEqual(summary.counts.has(P2), false);
    strictEqual(summary.counts.get(P3), 2);
  });
  it("does not list proposals closed by an apply", () => {
    const summary = openVotes({
      records: [
        propose(P1, "a"),
        apply(H1),
        { v: 1, kind: "done", apply: H1, at: NOW },
      ],
      common,
      now: NOW,
    });
    deepStrictEqual(summary.proposals, []);
  });
  it("counts open retirement votes and proposal votes", () => {
    const summary = openVotes({
      records: [propose(P1, "a"), vote(P1, "b"), vote(A, "c")],
      common,
      now: NOW,
    });
    deepStrictEqual(
      summary.proposals.map((p) => [p.id, p.votes]),
      [[P1, 2]],
    );
    strictEqual(summary.counts.get(A), 1);
    strictEqual(summary.counts.get(P1), 2);
  });
  it("reports completion, abandonment and restore", () => {
    const records: LedgerRecord[] = [
      apply(
        H1,
        A,
        "retire",
        entry(A),
        null,
        undefined,
        "2026-11-05T00:00:00.000Z",
      ),
      { v: 1, kind: "done", apply: H1, at: NOW },
      apply(
        H2,
        A,
        "replace",
        entry(A),
        entry(A),
        undefined,
        "2026-11-03T00:00:00.000Z",
      ),
      { v: 1, kind: "abandon", apply: H2, reason: "failure", at: NOW },
      apply(
        H3,
        A,
        "retire",
        entry(A),
        null,
        undefined,
        "2026-11-02T00:00:00.000Z",
      ),
      { v: 1, kind: "done", apply: H3, at: NOW },
      apply(H4, A, "restore", entry(A), entry(A), H3, NOW),
      { v: 1, kind: "done", apply: H4, at: NOW },
    ];
    const recent = recentApplies(records, NOW, 7);
    strictEqual(recent.length, 3);
    deepStrictEqual(
      recent.map(({ id, action, by, done, abandoned, restored }) => ({
        id,
        action,
        by,
        done,
        abandoned,
        restored,
      })),
      [
        {
          id: H1,
          action: "retire",
          by: "votes",
          done: true,
          abandoned: false,
          restored: false,
        },
        {
          id: H2,
          action: "replace",
          by: "votes",
          done: false,
          abandoned: true,
          restored: false,
        },
        {
          id: H3,
          action: "retire",
          by: "votes",
          done: true,
          abandoned: false,
          restored: true,
        },
      ],
    );
  });
  it("closes old votes after a manual abandon but not a reconcile abandon", () => {
    const votes = [vote(A, "s1"), vote(A, "s2")];
    const pending = apply(H1, A, "retire", entry(A), null);
    const manual = openVotes({
      records: [
        ...votes,
        pending,
        { v: 1, kind: "abandon", apply: H1, reason: "manual", at: NOW },
      ],
      common: [entry(A)],
      now: NOW,
    });
    const reconciled = openVotes({
      records: [
        ...votes,
        pending,
        { v: 1, kind: "abandon", apply: H1, reason: "target missing", at: NOW },
      ],
      common: [entry(A)],
      now: NOW,
    });

    strictEqual(manual.counts.has(A), false);
    strictEqual(reconciled.counts.get(A), 2);
  });
  it("reports unfinished applies in order and missing targets", () => {
    deepStrictEqual(
      ledgerStatus([apply(H1)]).pending.map((a) => a.id),
      [H1],
    );
    strictEqual(ledgerStatus([apply(H1)]).inconsistent, false);
    const status = ledgerStatus([apply(H1), apply(H2)]);
    deepStrictEqual(
      status.pending.map((a) => a.id),
      [H1, H2],
    );
    strictEqual(status.inconsistent, true);
    strictEqual(
      ledgerStatus([
        apply(H1),
        { v: 1, kind: "done", apply: H1, at: NOW },
        apply(H2),
      ]).inconsistent,
      false,
    );
    strictEqual(
      skippedThresholdCount({
        records: [vote(A, "a"), vote(A, "b")],
        common: [],
        now: NOW,
      }),
      1,
    );
  });
  it("exports the byte limit and reads ledger size without following symlinks", () => {
    const store = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-learnings-voting-")),
    );
    try {
      strictEqual(LEDGER_MAX_BYTES, LOG_HARD_MAX_BYTES);
      strictEqual(ledgerSize(store), 0);
      writeFileSync(ledgerPath(store), "12345");
      strictEqual(ledgerSize(store), 5);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
  it("reads appended, replaced and truncated ledger contents after a cached read", () => {
    const store = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-learnings-ledger-cache-")),
    );
    mkdirSync(join(store, ".state"), { recursive: true });
    try {
      strictEqual(appendLedgerRecord(store, vote(A, "s1")).ok, true);
      const first = readLedger(store);
      strictEqual(first.ok && first.records.length, 1);

      strictEqual(appendLedgerRecord(store, vote(A, "s2")).ok, true);
      const appended = readLedger(store);
      strictEqual(appended.ok && appended.records.length, 2);

      writeFileSync(ledgerPath(store), `${JSON.stringify(vote(A, "s3"))}\n`);
      const replaced = readLedger(store);
      strictEqual(replaced.ok && replaced.records.length, 1);
      strictEqual(
        replaced.ok && replaced.records[0]?.kind === "vote"
          ? replaced.records[0].session
          : null,
        "s3",
      );

      writeFileSync(ledgerPath(store), "");
      const truncated = readLedger(store);
      strictEqual(truncated.ok && truncated.records.length, 0);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
});

function check(
  records: readonly LedgerRecord[],
  request: {
    operation: "vote" | "propose";
    target: typeof A | typeof B | typeof P1 | typeof P2 | typeof P3;
    session: string;
    rev?: string;
  },
  options: {
    current?: LearningEntry[];
    retired?: LearningEntry[];
    now?: string;
  } = {},
) {
  return evaluateAcceptance({
    records,
    common: options.current ?? common,
    retired: options.retired ?? [],
    now: options.now ?? NOW,
    request: { ...request, rev: request.rev ?? revA },
  });
}

describe("voting acceptance", () => {
  it("does not reach threshold with one session", () => {
    strictEqual(
      reachedThresholds({ records: [vote(A, "s1")], common, now: NOW }).length,
      0,
    );
  });
  it("reaches retirement threshold with two sessions at the same revision", () => {
    const reached = reachedThresholds({
      records: [vote(A, "s1"), vote(A, "s2")],
      common,
      now: NOW,
    });
    strictEqual(reached[0]?.target, A);
    strictEqual(reached[0]?.action, "retire");
  });
  it("rejects a second vote from the same session", () => {
    strictEqual(
      check([vote(A, "s1")], { operation: "vote", target: A, session: "s1" })
        .reason,
      "duplicate-session",
    );
  });
  it("does not count votes from an older revision", () => {
    const changed = entry(A, "title", "human edit");
    const current = revisionOf(changed);
    const result = reachedThresholds({
      records: [vote(A, "s1", revA), vote(A, "s2", current)],
      common: [changed],
      now: NOW,
    });
    strictEqual(result.length, 0);
  });
  it("counts the proposal author's session as the first proposal vote", () => {
    const records = [propose(P1, "s1")];
    strictEqual(
      check(records, { operation: "vote", target: P1, session: "s1" }).reason,
      "duplicate-session",
    );
  });
  it("rejects a vote with a stale revision", () => {
    const changed = entry(A, "title", "human edit");
    strictEqual(
      check(
        [],
        { operation: "vote", target: A, session: "s2", rev: revA },
        { current: [changed] },
      ).reason,
      "stale-rev",
    );
  });
  it("reports a closed proposal before its stale revision", () => {
    const changed = entry(A, "new title", "new body");
    const records = [
      propose(P1, "s1"),
      apply(H1, A, "replace", entry(A), changed),
    ];
    strictEqual(
      check(
        records,
        {
          operation: "vote",
          target: P1,
          session: "s2",
          rev: revisionOf(changed),
        },
        { current: [changed] },
      ).reason,
      "closed-proposal",
    );
  });
  it("starts a new voting window after restore", () => {
    const records = [
      vote(A, "s1"),
      vote(A, "s2"),
      apply(H1, A, "retire", entry(A), null),
      apply(H2, A, "restore", entry(A), entry(A), H1),
    ];
    deepStrictEqual(
      check(records, { operation: "vote", target: A, session: "s1" }),
      { accepted: true },
    );
    strictEqual(reachedThresholds({ records, common, now: NOW }).length, 0);
  });
  it("rejects a vote on a proposal older than 14 days", () => {
    const old = "2026-10-23T00:00:00.000Z";
    strictEqual(
      check([propose(P1, "s1", revA, old)], {
        operation: "vote",
        target: P1,
        session: "s2",
      }).reason,
      "expired",
    );
  });
  it("keeps a proposal that reached threshold before it expired", () => {
    const recent = "2026-10-26T00:00:00.000Z";
    const records = [
      propose(P1, "s1", revA, recent),
      vote(P1, "s2", revA, NOW),
    ];
    strictEqual(
      reachedThresholds({ records, common, now: NOW })[0]?.proposal,
      P1,
    );
  });
  it("rejects a fourth open proposal", () => {
    const records = [propose(P1, "s1"), propose(P2, "s2"), propose(P3, "s3")];
    strictEqual(
      check(records, { operation: "propose", target: A, session: "s4" }).reason,
      "proposal-cap",
    );
  });
  it("does not count expired proposals toward the cap", () => {
    const old = "2026-10-23T00:00:00.000Z";
    const records = [
      propose(P1, "s1"),
      propose(P2, "s2"),
      propose(P3, "s3", revA, old),
    ];
    deepStrictEqual(
      check(records, { operation: "propose", target: A, session: "s4" }),
      { accepted: true },
    );
  });
  it("does not count stale-revision proposals toward the cap or session limit", () => {
    const changed = entry(A, "edited title", "edited body");
    const currentRev = revisionOf(changed);
    const records = [propose(P1, "s1"), propose(P2, "s2"), propose(P3, "s3")];

    deepStrictEqual(
      check(
        records,
        {
          operation: "propose",
          target: A,
          session: "s4",
          rev: currentRev,
        },
        { current: [changed] },
      ),
      { accepted: true },
    );
    deepStrictEqual(
      check(
        records,
        {
          operation: "propose",
          target: A,
          session: "s1",
          rev: currentRev,
        },
        { current: [changed] },
      ),
      { accepted: true },
    );
  });
  it("allows only one open proposal per session and learning", () => {
    strictEqual(
      check([propose(P1, "s1")], {
        operation: "propose",
        target: A,
        session: "s1",
      }).reason,
      "one-proposal-per-session",
    );
  });
  it("allows a retirement vote from a session that proposed a replacement", () => {
    deepStrictEqual(
      check([propose(P1, "s1")], {
        operation: "vote",
        target: A,
        session: "s1",
      }),
      { accepted: true },
    );
  });
  it("does not let an expired proposal block a new proposal from its author", () => {
    const old = "2026-10-23T00:00:00.000Z";
    deepStrictEqual(
      check([propose(P1, "s1", revA, old)], {
        operation: "propose",
        target: A,
        session: "s1",
      }),
      { accepted: true },
    );
  });
  it("returns the target whose threshold was reached first", () => {
    const records = [
      vote(A, "s1"),
      propose(P1, "s1"),
      vote(P1, "s3"),
      vote(A, "s2"),
    ];
    const reached = reachedThresholds({ records, common, now: NOW });
    deepStrictEqual(
      reached.map((item) => item.proposal),
      [P1],
    );
  });
  it("rejects human sessions and empty sessions in order", () => {
    strictEqual(
      check([], { operation: "vote", target: A, session: "human" }).reason,
      "human-uses-retire",
    );
    strictEqual(
      check([], { operation: "vote", target: A, session: "" }).reason,
      "no-session",
    );
  });
  it("rejects repo-only and retired targets", () => {
    strictEqual(
      check(
        [],
        { operation: "vote", target: B, session: "s1" },
        { current: [entry(A)] },
      ).reason,
      "not-common",
    );
    strictEqual(
      check(
        [],
        { operation: "vote", target: B, session: "s1" },
        { current: [entry(A)], retired: [entry(B)] },
      ).reason,
      "retired",
    );
  });
  it("blocks retired and renamed replacement headings but not body-only replacements", () => {
    const records = [
      apply(H1, A, "replace", entry(A, "X"), entry(A, "Y")),
      apply(H2, B, "replace", entry(B, "Z"), entry(B, "Z", "changed body")),
    ];
    const headings = blockedHeadings({ records, retired: [entry(B, "W")] });
    deepStrictEqual([...headings].sort(), ["w", "x"]);
  });
  it("removes a replaced heading after its replacement is restored", () => {
    const records = [
      apply(H1, A, "replace", entry(A, "X"), entry(A, "Y")),
      apply(H2, A, "restore", entry(A, "Y"), entry(A, "X"), H1),
      { v: 1, kind: "done", apply: H2, at: NOW } as const,
    ];
    deepStrictEqual(
      [...blockedHeadings({ records, retired: [entry(B, "W")] })],
      ["w"],
    );
  });
});
