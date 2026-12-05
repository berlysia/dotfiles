import { isValidRepoKey } from "../../repo-key.ts";
import {
  WINDOW_MS,
  isRecordedId,
  type InjectionLine,
  type RecordKind,
} from "./metrics.ts";
import {
  LOG_MAX_BYTES,
  appendLogLines,
  readLogTailInfo,
  storePaths,
} from "./store.ts";

// 「二度言われた」学びの記録（repeats.log）。worker が既存の学びの seen を増やした適用を
// 1 行ずつ残し、status が注入の記録と突き合わせて数える。
// 行の形・検査・集計は I/O を持たない関数、読み書きは load / append に分ける

export type RepeatOp = "add" | "update";
export type RepeatLine = {
  v: 1;
  at: string;
  sessionId: string;
  repoKey: string;
  id: string;
  op: RepeatOp;
};

// 正しい行は 512 字ほどに収まる。読む側はこれを超える行を JSON.parse に渡さない
const MAX_LINE_LENGTH = 2048;
// 読む側の上限で行ごと捨てられないよう、書く側で sessionId を絞る
export const MAX_SESSION_ID_LENGTH = 128;
export const MAX_REPEAT_LINES = 10;

const isIsoAt = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
};

const isSessionId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= MAX_SESSION_ID_LENGTH &&
  // 制御文字を含む値は記録しない（status に出さないが、ログを壊さないため）
  // oxlint-disable-next-line no-control-regex
  !/[\u0000-\u001f\u007f]/.test(value);

export function checkRepeat(raw: Record<string, unknown>): RepeatLine | null {
  if (raw["v"] !== 1) return null;
  const { at, sessionId, repoKey, id, op } = raw;
  if (!isIsoAt(at)) return null;
  if (!isSessionId(sessionId)) return null;
  if (typeof repoKey !== "string" || !isValidRepoKey(repoKey)) return null;
  if (!isRecordedId(id)) return null;
  if (op !== "add" && op !== "update") return null;
  return { v: 1, at, sessionId, repoKey, id, op };
}

export const formatRepeatLine = (line: RepeatLine): string =>
  JSON.stringify({
    v: 1,
    at: line.at,
    sessionId: line.sessionId,
    repoKey: line.repoKey,
    id: line.id,
    op: line.op,
  });

export function parseRepeatLines(text: string): {
  lines: RepeatLine[];
  unreadable: number;
} {
  const lines: RepeatLine[] = [];
  let unreadable = 0;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    if (line.length > MAX_LINE_LENGTH) {
      unreadable += 1;
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      unreadable += 1;
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      unreadable += 1;
      continue;
    }
    const checked = checkRepeat(raw as Record<string, unknown>);
    if (checked === null) unreadable += 1;
    else lines.push(checked);
  }
  return { lines, unreadable };
}

// 記録は指標であり、失敗しても worker の適用は変えない。形に合わない行は書かない
export function appendRepeats(
  store: string,
  lines: readonly RepeatLine[],
): boolean {
  const valid = lines.filter(
    (line) => checkRepeat(line as unknown as Record<string, unknown>) !== null,
  );
  if (valid.length === 0) return true;
  return appendLogLines(
    storePaths(store).repeatsLog,
    valid.map(formatRepeatLine).join("\n"),
  );
}

export function loadRepeats(store: string): {
  lines: RepeatLine[];
  unreadable: number;
} {
  const tail = readLogTailInfo(storePaths(store).repeatsLog, LOG_MAX_BYTES);
  if (tail === null) return { lines: [], unreadable: 0 };
  const parsed = parseRepeatLines(tail.text);
  // 末尾で切って読んだときの先頭の断片は数えない
  const firstUnreadable = tail.truncated
    ? parseRepeatLines(tail.text.split("\n", 1)[0] ?? "").unreadable
    : 0;
  return {
    lines: parsed.lines,
    unreadable: parsed.unreadable - firstUnreadable,
  };
}

// 適用の前後の学びを id で突き合わせ、両方にあって seen が増えた id を返す。
// title か本文が変わっていれば update、変わっていなければ add
export type RepeatSnapshot = {
  id: string;
  seen: number;
  title: string;
  body: string;
};

export function detectRepeats(
  before: readonly RepeatSnapshot[],
  after: readonly RepeatSnapshot[],
): { id: string; op: RepeatOp }[] {
  const prior = new Map(before.map((entry) => [entry.id, entry]));
  const result: { id: string; op: RepeatOp }[] = [];
  for (const entry of after) {
    const old = prior.get(entry.id);
    if (old === undefined || entry.seen <= old.seen) continue;
    const changed = old.title !== entry.title || old.body !== entry.body;
    result.push({ id: entry.id, op: changed ? "update" : "add" });
  }
  return result;
}

export type RepeatDetail = {
  id: string;
  repoKey: string;
  count: number;
  injections: number;
  kinds: Partial<Record<RecordKind, number>>;
};

export type RepeatSummary = {
  add: number;
  update: number;
  scene: number;
  sessionOnly: number;
  none: number;
  details: RepeatDetail[];
};

const SCENE_KINDS: readonly RecordKind[] = ["pre", "path", "fail"];
const atMs = (at: string): number => new Date(at).getTime();

export function summarizeRepeats(input: {
  repeats: readonly RepeatLine[];
  injections: readonly InjectionLine[];
  now: Date;
}): RepeatSummary {
  const nowMs = input.now.getTime();
  const inWindow = (at: string): boolean => {
    const age = nowMs - atMs(at);
    return age >= 0 && age <= WINDOW_MS;
  };
  const injectionsByKey = new Map<string, InjectionLine[]>();
  for (const line of input.injections) {
    if (!inWindow(line.at)) continue;
    const key = `${line.repoKey}\u0000${line.id}`;
    const list = injectionsByKey.get(key);
    if (list === undefined) injectionsByKey.set(key, [line]);
    else list.push(line);
  }
  const summary: RepeatSummary = {
    add: 0,
    update: 0,
    scene: 0,
    sessionOnly: 0,
    none: 0,
    details: [],
  };
  const details = new Map<string, RepeatDetail>();
  for (const line of input.repeats) {
    if (!inWindow(line.at)) continue;
    if (line.op === "update") {
      summary.update += 1;
      continue;
    }
    summary.add += 1;
    const key = `${line.repoKey}\u0000${line.id}`;
    const earlier = (injectionsByKey.get(key) ?? []).filter(
      (injection) => atMs(injection.at) < atMs(line.at),
    );
    const sceneInjections = earlier.filter((injection) =>
      SCENE_KINDS.includes(injection.kind),
    );
    if (sceneInjections.length > 0) {
      summary.scene += 1;
      const kinds: Partial<Record<RecordKind, number>> = {};
      for (const injection of sceneInjections)
        kinds[injection.kind] = (kinds[injection.kind] ?? 0) + 1;
      const detail = details.get(key);
      if (detail === undefined)
        details.set(key, {
          id: line.id,
          repoKey: line.repoKey,
          count: 1,
          injections: sceneInjections.length,
          kinds,
        });
      else {
        detail.count += 1;
        // 最も遅い再抽出より前の注入を数える
        if (sceneInjections.length > detail.injections) {
          detail.injections = sceneInjections.length;
          detail.kinds = kinds;
        }
      }
    } else if (earlier.length > 0) summary.sessionOnly += 1;
    else summary.none += 1;
  }
  summary.details = [...details.values()].sort(
    (a, b) =>
      b.count - a.count ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
      (a.repoKey < b.repoKey ? -1 : a.repoKey > b.repoKey ? 1 : 0),
  );
  return summary;
}

export function formatRepeatStatusLines(input: {
  summary: RepeatSummary;
  unreadable: number;
  // injections を末尾で切って読んだときの、読めた範囲の日数
  injectionsCoverDays: number | null;
}): string[] {
  const { summary } = input;
  let head = `repeats (14d): add ${summary.add} update ${summary.update}（add のうち場面で注入済み ${summary.scene} 開始時の索引のみ ${summary.sessionOnly} 注入なし ${summary.none}）`;
  if (input.unreadable > 0) head += ` unreadable ${input.unreadable}`;
  if (input.injectionsCoverDays !== null)
    head += ` (injections cover ${input.injectionsCoverDays}d)`;
  const lines = [head];
  for (const detail of summary.details.slice(0, MAX_REPEAT_LINES)) {
    const kinds = (["pre", "path", "fail"] as const)
      .filter((kind) => (detail.kinds[kind] ?? 0) > 0)
      .map((kind) => `${kind} ${detail.kinds[kind]}`)
      .join(", ");
    lines.push(
      `repeat: ${detail.id}（再抽出 ${detail.count} / 先の場面注入 ${detail.injections}: ${kinds}）${detail.repoKey}`,
    );
  }
  if (summary.details.length > MAX_REPEAT_LINES)
    lines.push(`repeat: 他 ${summary.details.length - MAX_REPEAT_LINES} 件`);
  return lines;
}
