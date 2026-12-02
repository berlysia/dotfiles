#!/usr/bin/env -S bun run --silent

import { buildInjection } from "../lib/agent-board/inject.ts";
import { boardRoot } from "../lib/agent-board/store.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { isSafeSessionId } from "../lib/session-id.ts";

/**
 * PreToolUse / UserPromptSubmit hook: 同じ作業場で他のセッションが書いた件を、
 * 実行中の Claude の文脈に足す（spec の WM-5）。subagent（agent_id あり）には何も出さない。
 * 見せるかどうかは呼び出し元が brief で決めるので、自動では入れない（spec の K2・K3）。
 *
 * 出力は additionalContext だけ。何も決めず、失敗しても何も出さず、終了コード 0。
 * run-guard を通さずに登録する（注入の失敗で作業を止めない）。
 */

const MAX_STDIN_BYTES = 1024 * 1024;
const WATCHDOG_MS = 2000;

export type BoardInjectOutput = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse" | "UserPromptSubmit";
    additionalContext: string;
  };
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export async function run(
  input: unknown,
  deps: { env: Readonly<Record<string, string | undefined>>; now: Date },
): Promise<BoardInjectOutput | null> {
  try {
    const root = asRecord(input);
    const event = root?.hook_event_name;
    if (event !== "PreToolUse" && event !== "UserPromptSubmit") return null;
    if (root?.agent_id !== undefined) return null;
    const session = root?.session_id;
    if (
      typeof session !== "string" ||
      session.length > 128 ||
      !isSafeSessionId(session)
    )
      return null;
    const additionalContext = await buildInjection({
      root: boardRoot(deps.env),
      session,
      env: deps.env,
      now: deps.now,
    });
    if (additionalContext === null) return null;
    return { hookSpecificOutput: { hookEventName: event, additionalContext } };
  } catch {
    return null;
  }
}

/** The hook for one raw stdin payload; also called by pretool-advisory. */
export function handle(raw: string): Promise<BoardInjectOutput | null> {
  return run(JSON.parse(raw), { env: process.env, now: new Date() });
}

if (import.meta.main) {
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null) {
      const output = await handle(raw);
      if (output !== null) process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  } catch {
    // 何も出さずに終える
  }
  process.exitCode = 0;
}
