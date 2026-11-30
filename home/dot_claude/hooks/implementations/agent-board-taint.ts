#!/usr/bin/env -S bun run --silent

import { boardRoot } from "../lib/agent-board/store.ts";
import { markTainted } from "../lib/agent-board/session.ts";
import { outsideContentReason } from "../lib/agent-board/taint.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { isSafeSessionId } from "../lib/session-id.ts";

/**
 * PostToolUse hook (matcher なし): 外の内容を読んだセッションに agent-board の印を付ける。
 * 印のあるセッションが書く件は段階 2 になり、他のセッションへ本文が自動で出なくなる。
 * subagent（agent_id あり）の呼び出しも、同じ session_id の印にする。
 *
 * 何も出力せず、失敗しても終了コード 0。run-guard を通さずに登録する（印の失敗で作業を止めない）。
 */

const MAX_STDIN_BYTES = 1024 * 1024;
const WATCHDOG_MS = 2000;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function run(
  input: unknown,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  try {
    const root = asRecord(input);
    const sessionId = root?.session_id;
    const toolName = root?.tool_name;
    if (typeof sessionId !== "string" || !isSafeSessionId(sessionId))
      return false;
    if (typeof toolName !== "string") return false;
    const reason = outsideContentReason(
      toolName,
      asRecord(root?.tool_input ?? null),
    );
    if (reason === null) return false;
    markTainted(boardRoot(env), sessionId, reason);
    return true;
  } catch {
    return false;
  }
}

if (import.meta.main) {
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null) run(JSON.parse(raw), process.env);
  } catch {
    // 何も出さずに終える
  }
  process.exitCode = 0;
}
