#!/usr/bin/env -S bun run --silent

import { buildInjection } from "../lib/agent-board/inject.ts";
import { boardRoot } from "../lib/agent-board/store.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { isSafeSessionId } from "../lib/session-id.ts";

/**
 * Codex の PreToolUse（Bash・apply_patch）hook: 同じ作業場で他のセッションが書いた件を、
 * 実行中の Codex の文脈に足す。Codex の入力には subagent の印が無いので、すべて main として扱う。
 *
 * 出力は additionalContext だけ。失敗しても何も出さず、終了コード 0。
 */

const MAX_STDIN_BYTES = 1024 * 1024;
const WATCHDOG_MS = 2000;

export type CodexBoardOutput = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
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
): Promise<CodexBoardOutput | null> {
  try {
    const root = asRecord(input);
    if (root?.hook_event_name !== "PreToolUse") return null;
    const tool = root.tool_name;
    if (tool !== "Bash" && tool !== "apply_patch") return null;
    const session = root.session_id;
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
    return {
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext },
    };
  } catch {
    return null;
  }
}

if (import.meta.main) {
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null) {
      const output = await run(JSON.parse(raw), {
        env: process.env,
        now: new Date(),
      });
      if (output !== null) process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  } catch {
    // 何も出さずに終える
  }
  process.exitCode = 0;
}
