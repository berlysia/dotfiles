import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  COMMON_KEY,
  getExtra,
  parseSrc,
  type LearningEntry,
  type LearningsFile,
} from "./learnings-file.ts";
import { storePaths, writeFileSyncAtomic } from "./store.ts";

// 定期の見直し（dreaming）の、store にも claude CLI にも触れない部分。
// 走らせる判断・まとまりの選び方・状態の更新・候補の数え方は純関数にして、
// worker と status の両方から使う。transcript の探索は claude/ 側が関数として渡す

// PreCompact の job が持つ reason。SessionEnd の reason（hook の入力）には現れない値で、
// session-context.ts の COMPACT_REASON と同じ（テストで一致を固定する）。
// core は claude/ を import しないので、ここに値を持つ
export const PRECOMPACT_REASON = "compact";

export type ReviewTrigger = "session-end" | "pre-compact";

// job は契機を reason で区別している。新しい項目を足さない（足すと queue の完全一致の検査で
// 既存の job が読み捨てられ、新旧の hook と worker が混ざったときにも壊れるため）
export function triggerOfJob(reason: string): ReviewTrigger {
  return reason === PRECOMPACT_REASON ? "pre-compact" : "session-end";
}

// 件数・間隔・回数は仮の値。実装後に review-runs.log の費用を見て決め直す
export const REVIEW_INTERVAL_MS = 7 * 86_400_000;
export const REVIEW_RETRY_MS = 24 * 3_600_000;
export const REVIEW_BATCH_SIZE = 20;
export const REVIEW_FAILURE_ALERT = 3;

// --- 状態（.state/review.json） ---------------------------------------------

export type RepoReviewState = {
  finishedAt?: string; // 前回を終えた時刻（ISO 8601 UTC）
  triedAt?: string; // 前回試した時刻
  failures: number; // 続けて失敗した回数
};
export type ReviewState = { repos: Record<string, RepoReviewState> };

export const emptyReviewState = (): ReviewState => ({ repos: {} });

const isIso = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

// 読めない・壊れているときは空として扱う（すぐ対象になる）
export function parseReviewState(text: string | null): ReviewState {
  if (text === null) return emptyReviewState();
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as { repos?: unknown }).repos !== "object" ||
      (parsed as { repos?: unknown }).repos === null
    )
      return emptyReviewState();
    const repos: Record<string, RepoReviewState> = {};
    for (const [key, value] of Object.entries(
      (parsed as { repos: Record<string, unknown> }).repos,
    )) {
      if (typeof value !== "object" || value === null) continue;
      const v = value as Record<string, unknown>;
      const failures =
        typeof v["failures"] === "number" &&
        Number.isInteger(v["failures"]) &&
        v["failures"] >= 0
          ? v["failures"]
          : 0;
      repos[key] = {
        failures,
        ...(isIso(v["finishedAt"]) ? { finishedAt: v["finishedAt"] } : {}),
        ...(isIso(v["triedAt"]) ? { triedAt: v["triedAt"] } : {}),
      };
    }
    return { repos };
  } catch {
    return emptyReviewState();
  }
}

export const reviewStatePath = (store: string): string =>
  join(storePaths(store).state, "review.json");

export function readReviewState(store: string): ReviewState {
  try {
    return parseReviewState(readFileSync(reviewStatePath(store), "utf8"));
  } catch {
    return emptyReviewState();
  }
}

// 書く口はここ 1 か所。store の lock の中から呼ぶ。失敗は false
export function writeReviewState(store: string, state: ReviewState): boolean {
  try {
    writeFileSyncAtomic(reviewStatePath(store), JSON.stringify(state), 0o600);
    return true;
  } catch {
    return false;
  }
}

// 成功（候補 0 件を含む）。他の repo の記録は動かさない
export function markReviewFinished(
  state: ReviewState,
  repoKey: string,
  now: Date,
): ReviewState {
  const at = now.toISOString();
  return {
    repos: {
      ...state.repos,
      [repoKey]: { finishedAt: at, triedAt: at, failures: 0 },
    },
  };
}

// 失敗。終えた時刻は進めず、試した時刻と失敗の回数だけを進める
export function markReviewFailed(
  state: ReviewState,
  repoKey: string,
  now: Date,
): ReviewState {
  const before = state.repos[repoKey];
  return {
    repos: {
      ...state.repos,
      [repoKey]: {
        ...(before?.finishedAt === undefined
          ? {}
          : { finishedAt: before.finishedAt }),
        triedAt: now.toISOString(),
        failures: (before?.failures ?? 0) + 1,
      },
    },
  };
}

// --- 走らせる判断 -----------------------------------------------------------

export type JobOutcome = "applied" | "skipped" | "retry" | "failed";

export function shouldRunReview(input: {
  trigger: ReviewTrigger;
  repoKey: string | null; // repo の外のセッションは null
  outcome: JobOutcome; // その回の通常の job の終わり方
  state: ReviewState;
  now: Date;
}): boolean {
  if (input.trigger !== "session-end") return false;
  if (input.repoKey === null) return false;
  if (input.outcome !== "applied") return false;
  const record = input.state.repos[input.repoKey];
  const elapsed = (at: string | undefined): number =>
    at === undefined ? Infinity : input.now.getTime() - Date.parse(at);
  if (elapsed(record?.finishedAt) < REVIEW_INTERVAL_MS) return false;
  if (elapsed(record?.triedAt) < REVIEW_RETRY_MS) return false;
  return true;
}

// --- 候補と選び方 -----------------------------------------------------------

export type TranscriptLookup =
  | { ok: true; size: number; path: string }
  | { ok: false; reason: "none" | "multiple" | "unreadable" };
// session id の先頭 8 桁から transcript を探す関数。claude/ が実装して core に渡す
export type TranscriptLocator = (session: string) => TranscriptLookup;

export type ExcludedReason =
  | "no-src"
  | "no-range"
  | "no-transcript"
  | "ambiguous-transcript"
  | "unreadable-transcript"
  | "range-outside-file";

export type Candidate = {
  entry: LearningEntry;
  session: string;
  start: number;
  end: number;
  transcriptPath: string;
  groupKey: string; // session@start-end
};
export type CandidateReport = {
  candidates: Candidate[];
  excluded: Record<ExcludedReason, number>;
  excludedTotal: number;
};

// repo のファイルの entry だけを渡す（common は呼び出し側が渡さない）。
// 出典が無い・区間が無い・transcript がちょうど 1 つ見つからない・区間がファイルを超える entry は数えない
export function classifyCandidates(
  entries: readonly LearningEntry[],
  locate: TranscriptLocator,
): CandidateReport {
  const excluded: Record<ExcludedReason, number> = {
    "no-src": 0,
    "no-range": 0,
    "no-transcript": 0,
    "ambiguous-transcript": 0,
    "unreadable-transcript": 0,
    "range-outside-file": 0,
  };
  const candidates: Candidate[] = [];
  const lookups = new Map<string, TranscriptLookup>();
  for (const entry of entries) {
    const raw = getExtra(entry, "src");
    const ref = raw === undefined ? null : parseSrc(raw);
    if (ref === null) {
      excluded["no-src"] += 1;
      continue;
    }
    if (ref.range === null) {
      excluded["no-range"] += 1;
      continue;
    }
    let found = lookups.get(ref.session);
    if (found === undefined) {
      found = locate(ref.session);
      lookups.set(ref.session, found);
    }
    if (!found.ok) {
      excluded[
        found.reason === "none"
          ? "no-transcript"
          : found.reason === "multiple"
            ? "ambiguous-transcript"
            : "unreadable-transcript"
      ] += 1;
      continue;
    }
    if (ref.range.end > found.size || ref.range.start > ref.range.end) {
      excluded["range-outside-file"] += 1;
      continue;
    }
    candidates.push({
      entry,
      session: ref.session,
      start: ref.range.start,
      end: ref.range.end,
      transcriptPath: found.path,
      groupKey: `${ref.session}@${ref.range.start}-${ref.range.end}`,
    });
  }
  const excludedTotal = Object.values(excluded).reduce((a, b) => a + b, 0);
  return { candidates, excluded, excludedTotal };
}

// 見直しの対象は repo のファイルだけ。common は見ない（common の修正は投票による）
export const reportFor = (
  file: LearningsFile,
  locate: TranscriptLocator,
): CandidateReport =>
  classifyCandidates(file.key === COMMON_KEY ? [] : file.entries, locate);

const checkedOf = (candidate: Candidate): string | undefined =>
  getExtra(candidate.entry, "checked");

// checked の無いものが先、次に古い順（同じなら元の順）
const byCheckedAscending = (a: Candidate, b: Candidate): number => {
  const ca = checkedOf(a);
  const cb = checkedOf(b);
  if (ca === undefined && cb === undefined) return 0;
  if (ca === undefined) return -1;
  if (cb === undefined) return 1;
  return Date.parse(ca) - Date.parse(cb);
};

// 1 回の見直しで見る 1 つのまとまり。checked の無い entry を含むまとまりが先、
// 次に中の entry の最も古い checked が古いまとまり。まとまりの中は上限まで
export function selectGroup(
  candidates: readonly Candidate[],
  limit: number = REVIEW_BATCH_SIZE,
): Candidate[] {
  const groups = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const list = groups.get(candidate.groupKey);
    if (list === undefined) groups.set(candidate.groupKey, [candidate]);
    else list.push(candidate);
  }
  let best: Candidate[] | null = null;
  for (const members of groups.values()) {
    const sorted = [...members].sort(byCheckedAscending);
    if (best === null || byCheckedAscending(sorted[0]!, best[0]!) < 0)
      best = sorted;
  }
  return best === null ? [] : best.slice(0, limit);
}
