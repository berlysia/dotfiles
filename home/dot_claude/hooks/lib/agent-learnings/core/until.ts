import {
  COMMON_KEY,
  isValidUntilDate,
  localDateOf,
  type UntilState,
} from "./learnings-file.ts";

// 期限を付ける・変える操作の規則。純関数で、ファイルも環境も読まない（呼び出し側が actor を渡す）

export type UntilDateProblem = "invalid" | "past";

// 新しく付ける日付の検査。ローカルの今日を含み、過去は拒否する
export function checkUntilDate(
  value: string,
  now: Date,
): { ok: true } | { ok: false; reason: UntilDateProblem } {
  if (!isValidUntilDate(value)) return { ok: false, reason: "invalid" };
  const today = localDateOf(now);
  if (today === null || value < today) return { ok: false, reason: "past" };
  return { ok: true };
}

export type UntilChangeDecision =
  | { ok: true }
  | { ok: false; reason: UntilDateProblem | "human-only" };

// 人だけの操作: 期限を外す・延ばす、common への操作、不正な期限の付け直し
// （権限を広げる学びほど期限を外す操作が効くため。エージェントは付ける・縮めるだけ）。
// 「人」の判定そのものは呼び出し側（isHumanCaller）で、ここは判定結果を受け取る
export function checkUntilChange(input: {
  actor: "human" | "agent";
  fileKey: string;
  current: UntilState;
  next: string | null; // null は外す
  now: Date;
}): UntilChangeDecision {
  if (input.next !== null) {
    const date = checkUntilDate(input.next, input.now);
    if (!date.ok) return date;
  }
  if (input.actor === "human") return { ok: true };
  if (input.fileKey === COMMON_KEY || input.next === null)
    return { ok: false, reason: "human-only" };
  if (input.current.kind === "none") return { ok: true };
  if (input.current.kind === "valid" && input.next <= input.current.date)
    return { ok: true };
  return { ok: false, reason: "human-only" };
}
