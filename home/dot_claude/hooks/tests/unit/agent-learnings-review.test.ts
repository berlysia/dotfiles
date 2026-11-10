import { strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  PRECOMPACT_REASON,
  triggerOfJob,
} from "../../lib/agent-learnings/core/review.ts";
import { COMPACT_REASON } from "../../lib/agent-learnings/claude/session-context.ts";

describe("triggerOfJob", () => {
  it("reads reason compact as PreCompact and any other reason as SessionEnd", () => {
    strictEqual(triggerOfJob("compact"), "pre-compact");
    strictEqual(triggerOfJob("prompt_input_exit"), "session-end");
    strictEqual(triggerOfJob("clear"), "session-end");
  });
  it("uses the reason the PreCompact hook writes", () => {
    strictEqual(PRECOMPACT_REASON, COMPACT_REASON);
  });
  it("keeps compact out of the known SessionEnd reasons", () => {
    // Claude Code の SessionEnd の reason の既知の値。compact が加わると契機を読み違える
    const sessionEndReasons = [
      "clear",
      "resume",
      "logout",
      "prompt_input_exit",
      "bypass_permissions_disabled",
      "other",
    ];
    strictEqual(sessionEndReasons.includes(PRECOMPACT_REASON), false);
  });
});

import { deepStrictEqual, ok } from "node:assert";
import {
  classifyCandidates,
  emptyReviewState,
  markReviewFailed,
  markReviewFinished,
  parseReviewState,
  reportFor,
  REVIEW_BATCH_SIZE,
  selectGroup,
  shouldRunReview,
  type TranscriptLocator,
} from "../../lib/agent-learnings/core/review.ts";
import type { LearningEntry } from "../../lib/agent-learnings/core/learnings-file.ts";

const KEY = "github.com/berlysia/foo";
const DAY = 86_400_000;
const NOW = new Date("2026-10-20T00:00:00Z");
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const entry = (
  n: number,
  extra: Array<[string, string]> = [],
): LearningEntry => ({
  id: `L-${n.toString(16).padStart(12, "0")}`,
  title: `title ${n}`,
  body: `body ${n}`,
  seen: 1,
  repos: [KEY],
  updated: "2026-10-01T00:00:00Z",
  extra,
});
const withSrc = (n: number, src: string, checked?: string): LearningEntry =>
  entry(n, [
    ["src", src],
    ...(checked === undefined
      ? []
      : [["checked", checked] as [string, string]]),
  ]);
const locateAll: TranscriptLocator = (session) => ({
  ok: true,
  size: 1_000_000,
  path: `/p/${session}.jsonl`,
});
const base = {
  trigger: "session-end" as const,
  repoKey: KEY,
  outcome: "applied" as const,
  now: NOW,
};

describe("shouldRunReview", () => {
  it("runs when the repo has no record", () => {
    strictEqual(shouldRunReview({ ...base, state: emptyReviewState() }), true);
  });
  it("does not touch another repo's record", () => {
    const state = markReviewFinished(emptyReviewState(), "github.com/x/y", NOW);
    strictEqual(shouldRunReview({ ...base, state }), true);
    deepStrictEqual(
      markReviewFinished(state, KEY, NOW).repos["github.com/x/y"],
      state.repos["github.com/x/y"],
    );
  });
  it("waits 7 days after a finished review", () => {
    const at = (ms: number) =>
      markReviewFinished(emptyReviewState(), KEY, new Date(NOW.getTime() - ms));
    strictEqual(shouldRunReview({ ...base, state: at(3 * DAY) }), false);
    strictEqual(shouldRunReview({ ...base, state: at(8 * DAY) }), true);
  });
  it("waits 24 hours after a failure without moving the finished time", () => {
    const failedAt = (ms: number) =>
      markReviewFailed(emptyReviewState(), KEY, new Date(NOW.getTime() - ms));
    strictEqual(
      shouldRunReview({ ...base, state: failedAt(12 * 3600_000) }),
      false,
    );
    strictEqual(
      shouldRunReview({ ...base, state: failedAt(24 * 3600_000) }),
      true,
    );
    strictEqual(failedAt(0).repos[KEY]?.finishedAt, undefined);
  });
  it("counts consecutive failures and resets them on success", () => {
    let state = markReviewFailed(emptyReviewState(), KEY, NOW);
    state = markReviewFailed(state, KEY, NOW);
    strictEqual(state.repos[KEY]?.failures, 2);
    strictEqual(markReviewFinished(state, KEY, NOW).repos[KEY]?.failures, 0);
  });
  it("does not run for PreCompact, outside a repo, or after a non-applied job", () => {
    const state = emptyReviewState();
    strictEqual(
      shouldRunReview({ ...base, state, trigger: "pre-compact" }),
      false,
    );
    strictEqual(shouldRunReview({ ...base, state, repoKey: null }), false);
    for (const outcome of ["skipped", "retry", "failed"] as const)
      strictEqual(shouldRunReview({ ...base, state, outcome }), false);
  });
  it("treats an unreadable state as empty", () => {
    deepStrictEqual(parseReviewState("{not json"), emptyReviewState());
    deepStrictEqual(parseReviewState(null), emptyReviewState());
    deepStrictEqual(parseReviewState('{"repos":[]}'), emptyReviewState());
  });
  it("finishes with 0 candidates: no src entries are not candidates and the clock still moves", () => {
    const report = classifyCandidates([entry(1), entry(2)], locateAll);
    strictEqual(report.candidates.length, 0);
    strictEqual(report.excluded["no-src"], 2);
    const state = markReviewFinished(emptyReviewState(), KEY, NOW);
    const later = (days: number) => ({
      ...base,
      state,
      now: new Date(NOW.getTime() + days * DAY),
    });
    strictEqual(shouldRunReview(later(3)), false);
    strictEqual(shouldRunReview(later(8)), true);
  });
});

describe("classifyCandidates", () => {
  it("excludes entries without a range, with 0 or 2 transcripts, or with a range past the file", () => {
    const locate: TranscriptLocator = (session) =>
      session === "aaaaaaaa"
        ? { ok: true, size: 100, path: "/p/a.jsonl" }
        : session === "bbbbbbbb"
          ? { ok: false, reason: "none" }
          : { ok: false, reason: "multiple" };
    const report = classifyCandidates(
      [
        withSrc(1, "aaaaaaaa@0-100"),
        withSrc(2, "aaaaaaaa@0-101"),
        withSrc(3, "bbbbbbbb@0-5"),
        withSrc(4, "cccccccc@0-5"),
        withSrc(5, "aaaaaaaa"),
        entry(6),
      ],
      locate,
    );
    deepStrictEqual(
      report.candidates.map((c) => c.entry.id),
      [entry(1).id],
    );
    deepStrictEqual(report.excluded, {
      "no-src": 1,
      "no-range": 1,
      "no-transcript": 1,
      "ambiguous-transcript": 1,
      "unreadable-transcript": 0,
      "range-outside-file": 1,
    });
    strictEqual(report.excludedTotal, 5);
  });
});

describe("selectGroup", () => {
  const SAME = "aaaaaaaa@10-900";
  it("takes 20 of 30 unchecked entries from one range, then unchecked first and oldest next", () => {
    const entries = Array.from({ length: 30 }, (_, i) => withSrc(i + 1, SAME));
    const first = selectGroup(
      classifyCandidates(entries, locateAll).candidates,
    );
    strictEqual(first.length, REVIEW_BATCH_SIZE);
    const picked = new Set(first.map((c) => c.entry.id));
    // 1 回目の 20 件に checked が入った後の 2 回目
    const checkedAt = (i: number) => ago((30 - i) * 1000);
    const after = entries.map((e) =>
      picked.has(e.id)
        ? withSrc(
            Number.parseInt(e.id.slice(2), 16),
            SAME,
            checkedAt(Number.parseInt(e.id.slice(2), 16)),
          )
        : e,
    );
    const second = selectGroup(classifyCandidates(after, locateAll).candidates);
    strictEqual(second.length, 20);
    const unchecked = second.filter(
      (c) => !c.entry.extra.some(([k]) => k === "checked"),
    );
    strictEqual(unchecked.length, 10);
    // 残りの 10 件は checked の古い順
    const rest = second
      .slice(10)
      .map((c) => c.entry.extra.find(([k]) => k === "checked")?.[1] ?? "");
    deepStrictEqual([...rest].sort(), rest);
  });
  it("takes only one group per call, the one with an unchecked entry first", () => {
    const entries = [
      withSrc(1, "aaaaaaaa@0-10", ago(DAY)),
      withSrc(2, "aaaaaaaa@0-10", ago(DAY)),
      withSrc(3, "bbbbbbbb@0-10"),
      withSrc(4, "bbbbbbbb@0-10", ago(2 * DAY)),
      withSrc(5, "bbbbbbbb@0-10", ago(3 * DAY)),
    ];
    const chosen = selectGroup(
      classifyCandidates(entries, locateAll).candidates,
    );
    deepStrictEqual(
      chosen.map((c) => c.entry.id),
      [entry(3).id, entry(5).id, entry(4).id],
    );
  });
  it("prefers the group with the oldest checked when all are checked", () => {
    const entries = [
      withSrc(1, "aaaaaaaa@0-10", ago(DAY)),
      withSrc(2, "bbbbbbbb@0-10", ago(5 * DAY)),
    ];
    const chosen = selectGroup(
      classifyCandidates(entries, locateAll).candidates,
    );
    deepStrictEqual(
      chosen.map((c) => c.entry.id),
      [entry(2).id],
    );
  });
  it("returns nothing for no candidates", () => {
    deepStrictEqual(selectGroup([]), []);
  });
});

describe("reportFor", () => {
  it("never makes candidates from common entries", () => {
    const e = withSrc(1, "aaaaaaaa@0-10");
    const common = { format: 2, key: "common", readOnly: false, entries: [e] };
    strictEqual(reportFor(common, locateAll).candidates.length, 0);
    const repo = { ...common, key: KEY };
    strictEqual(reportFor(repo, locateAll).candidates.length, 1);
  });
});
