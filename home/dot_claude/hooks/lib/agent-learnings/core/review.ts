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
