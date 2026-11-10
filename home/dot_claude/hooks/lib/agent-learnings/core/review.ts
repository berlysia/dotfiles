import { join } from "node:path";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
} from "node:fs";
import {
  COMMON_KEY,
  getExtra,
  parseSrc,
  type LearningEntry,
  type LearningsFile,
} from "./learnings-file.ts";
import type { LearningOp } from "./ops.ts";
import {
  appendLogLines,
  LOG_MAX_BYTES,
  storePaths,
  writeFileSyncAtomic,
} from "./store.ts";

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
  // 区間を再現できなかったまとまり（groupKey）。選ばない
  skip: ReadonlySet<string> = new Set(),
): Candidate[] {
  const groups = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    if (skip.has(candidate.groupKey)) continue;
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

// --- 応答の検査 -------------------------------------------------------------

export const REVIEW_EVIDENCE_MAX = 200;
const ID_PATTERN = /^L-[0-9a-f]{12}$/;
const FENCE = /```json[^\S\n]*\n([\s\S]*?)```/;

export type Verdict =
  | { id: string; verdict: "ok" }
  | { id: string; verdict: "fix"; body: string; evidence: string }
  | { id: string; verdict: "doubt" }
  | { id: string; verdict: "dup"; of: string };

export type VerdictsResult =
  | { ok: true; verdicts: Verdict[] }
  | { ok: false; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const onlyKeys = (
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean =>
  Object.keys(record).length === keys.length &&
  keys.every((key) => key in record);

// 応答は候補の id ごとにちょうど 1 つの判定。形・個数・id・根拠の長さ・dup の相手の
// どれか 1 つでも外れたら応答全体を捨てる（部分採用はしない）。理由は固定の文言
export function parseVerdicts(
  response: string,
  candidateIds: readonly string[],
  fileIds: ReadonlySet<string>,
): VerdictsResult {
  const fail = (reason: string): VerdictsResult => ({ ok: false, reason });
  const text = FENCE.exec(response)?.[1] ?? response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("not json");
  }
  if (!isRecord(parsed) || !onlyKeys(parsed, ["schemaVersion", "verdicts"]))
    return fail("top-level keys");
  if (parsed["schemaVersion"] !== 1) return fail("schemaVersion");
  const raw = parsed["verdicts"];
  if (!Array.isArray(raw)) return fail("verdicts is not an array");
  if (raw.length !== candidateIds.length) return fail("verdict count");
  const wanted = new Set(candidateIds);
  const seen = new Set<string>();
  const verdicts: Verdict[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return fail("verdict shape");
    const id = item["id"];
    if (typeof id !== "string" || !ID_PATTERN.test(id))
      return fail("verdict id");
    if (!wanted.has(id)) return fail("verdict for a non-candidate");
    if (seen.has(id)) return fail("duplicate verdict");
    seen.add(id);
    switch (item["verdict"]) {
      case "ok":
      case "doubt":
        if (!onlyKeys(item, ["id", "verdict"])) return fail("verdict keys");
        verdicts.push({ id, verdict: item["verdict"] });
        break;
      case "fix": {
        if (!onlyKeys(item, ["id", "verdict", "body", "evidence"]))
          return fail("verdict keys");
        const body = item["body"];
        const evidence = item["evidence"];
        if (typeof body !== "string" || body === "") return fail("fix body");
        if (
          typeof evidence !== "string" ||
          evidence.length < 1 ||
          evidence.length > REVIEW_EVIDENCE_MAX
        )
          return fail("fix evidence");
        verdicts.push({ id, verdict: "fix", body, evidence });
        break;
      }
      case "dup": {
        if (!onlyKeys(item, ["id", "verdict", "of"]))
          return fail("verdict keys");
        const of = item["of"];
        if (
          typeof of !== "string" ||
          of === id ||
          !ID_PATTERN.test(of) ||
          !fileIds.has(of)
        )
          return fail("dup partner");
        verdicts.push({ id, verdict: "dup", of });
        break;
      }
      default:
        // add・remove など、判定以外
        return fail("unknown verdict");
    }
  }
  return { ok: true, verdicts };
}

// --- 書き込みの前の照合 ------------------------------------------------------

// モデルに渡した時の entry の姿。応答の後に今の値と比べて、違えば判定を捨てる
export type ShownEntry = { title: string; body: string; on: string };
const onOf = (entry: LearningEntry): string =>
  JSON.stringify(entry.extra.filter(([k]) => k === "on").map(([, v]) => v));
export const snapshotOf = (entry: LearningEntry): ShownEntry => ({
  title: entry.title,
  body: entry.body,
  on: onOf(entry),
});
const sameAsShown = (entry: LearningEntry, shown: ShownEntry): boolean =>
  entry.title === shown.title &&
  entry.body === shown.body &&
  onOf(entry) === shown.on;

export type VerdictCounts = {
  ok: number;
  fix: number;
  doubt: number;
  dup: number;
};
export type ReviewPlan = {
  ops: LearningOp[];
  counts: VerdictCounts; // 書く判定の内訳
  dropped: number; // 呼び出しの間に変わった・消えたために捨てた判定の数
};

// 判定から op を作る（モデルの応答を op として受け付けない。作るのはここだけ）。
// 候補と dup の相手のどちらかが、渡した時と違う・消えている判定は捨てる
export function planReviewOps(input: {
  verdicts: readonly Verdict[];
  shown: ReadonlyMap<string, ShownEntry>; // 候補と dup の相手（渡した時の姿）
  current: LearningsFile;
  now: string; // 秒までの UTC 時刻
  src: string; // 見直した区間（fix の出典）
}): ReviewPlan {
  const byId = new Map(input.current.entries.map((e) => [e.id, e]));
  const intact = (id: string): boolean => {
    const entry = byId.get(id);
    const shown = input.shown.get(id);
    return (
      entry !== undefined && shown !== undefined && sameAsShown(entry, shown)
    );
  };
  const ops: LearningOp[] = [];
  const counts: VerdictCounts = { ok: 0, fix: 0, doubt: 0, dup: 0 };
  let dropped = 0;
  for (const v of input.verdicts) {
    if (!intact(v.id) || (v.verdict === "dup" && !intact(v.of))) {
      dropped += 1;
      continue;
    }
    counts[v.verdict] += 1;
    switch (v.verdict) {
      case "ok":
        ops.push({
          op: "review",
          id: v.id,
          checked: input.now,
          doubt: null,
          dup: null,
        });
        break;
      case "doubt":
        ops.push({
          op: "review",
          id: v.id,
          checked: input.now,
          doubt: input.now,
        });
        break;
      case "dup":
        ops.push({ op: "review", id: v.id, checked: input.now, dup: v.of });
        break;
      case "fix":
        ops.push({
          op: "review-fix",
          id: v.id,
          body: v.body,
          evidence: v.evidence,
          src: input.src,
        });
        break;
    }
  }
  return { ops, counts, dropped };
}

// --- 実行記録（.state/review-runs.log） --------------------------------------

// 通常の runs.log（集計に使う公開の形式）とは別のファイル。理由は固定の文言で、
// モデルや transcript の文字列を入れない
export type ReviewRunLine = {
  schemaVersion: 1;
  at: string;
  repo: string;
  result: "reviewed" | "no-candidates" | "failed";
  candidates: number;
  excluded: number;
  groupsSkipped: number;
  verdicts: VerdictCounts;
  dropped: number;
  reason?: string;
  costUsd?: number;
};

export const reviewRunsLogPath = (store: string): string =>
  join(storePaths(store).state, "review-runs.log");

// 失敗は握りつぶす（記録できなくても見直しの結果は変わらない）
export function appendReviewRun(store: string, line: ReviewRunLine): void {
  appendLogLines(reviewRunsLogPath(store), JSON.stringify(line));
}

// runs.log と同じ規則（1MB を超えたら .1 へ）。store lock の中から呼ぶ
export function rotateReviewRunsLog(store: string): void {
  const path = reviewRunsLogPath(store);
  try {
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let size: number;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return;
      size = stat.size;
    } finally {
      closeSync(fd);
    }
    if (size > LOG_MAX_BYTES) renameSync(path, `${path}.1`);
  } catch {
    // 無いログは回さない
  }
}
