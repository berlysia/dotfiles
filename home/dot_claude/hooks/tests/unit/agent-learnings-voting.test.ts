import { deepStrictEqual, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import type { LearningEntry } from "../../lib/agent-learnings/core/learnings-file.ts";
import {
  blockedHeadings,
  evaluateAcceptance,
  reachedThresholds,
} from "../../lib/agent-learnings/core/voting.ts";
import {
  revisionOf,
  type LedgerRecord,
} from "../../lib/agent-learnings/core/votes.ts";

const NOW = "2026-11-08T00:00:00.000Z";
const A = "L-000000000001" as const;
const B = "L-000000000002" as const;
const P1 = "P-000000000001" as const;
const P2 = "P-000000000002" as const;
const P3 = "P-000000000003" as const;
const H1 = "A-000000000001" as const;
const H2 = "A-000000000002" as const;
const H3 = "A-000000000003" as const;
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
  updated: "2026-11-08",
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
  at: NOW,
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
