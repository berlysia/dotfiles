#!/usr/bin/env -S bun run --silent

import { join } from "node:path";
import {
  evaluateMiseDirectExecGuard,
  type MiseGuardDeps,
} from "../lib/mise-direct-exec-guard.ts";
import { getHomeDir } from "../lib/path-utils.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { logStoreError } from "../lib/session-jsonl-store.ts";

const MAX_STDIN_BYTES = 1024 * 1024;
const WATCHDOG_MS = 2000;
const FALLBACK_ASK_REASON =
  "mise の直接実行ガード内部エラーのため確認を求めます。通常は PATH 上の素のコマンド名を使ってください。";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function defaultDeps(): MiseGuardDeps {
  return {
    stateDir: join(getHomeDir(), ".claude/state/mise-direct-exec"),
    now: Date.now,
  };
}

/**
 * Evaluate a Claude Code PreToolUse(Bash) payload and return a hook response JSON object or null to pass.
 */
export async function run(
  input: unknown,
  deps?: MiseGuardDeps,
): Promise<object | null> {
  if (!isRecord(input)) return null;
  if (
    input.hook_event_name !== undefined &&
    input.hook_event_name !== "PreToolUse"
  ) {
    return null;
  }
  if (input.tool_name !== "Bash") return null;

  const toolInput = isRecord(input.tool_input) ? input.tool_input : null;
  if (!toolInput || typeof toolInput.command !== "string") return null;

  const sessionId =
    typeof input.session_id === "string" ? input.session_id : undefined;
  const agentId =
    typeof input.agent_id === "string" && input.agent_id.length > 0
      ? input.agent_id
      : undefined;
  const callId =
    typeof input.tool_use_id === "string" ? input.tool_use_id : undefined;
  const resolvedDeps = deps ?? defaultDeps();

  try {
    const result = await evaluateMiseDirectExecGuard(
      {
        harness: "claude",
        sessionId,
        agentId,
        callId,
        command: toolInput.command,
      },
      resolvedDeps,
    );
    switch (result.decision) {
      case "pass":
        return null;
      case "allow-retry":
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: result.notice,
          },
        };
      case "deny":
      case "ask":
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: result.decision,
            permissionDecisionReason: result.reason,
          },
        };
    }
  } catch (error) {
    logStoreError(resolvedDeps, "claude-hook-error", error);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: FALLBACK_ASK_REASON,
      },
    };
  }
}

/** The hook for one raw stdin payload; also called by pretool-advisory. */
export async function handle(raw: string): Promise<object | null> {
  if (raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null) return null;
  return run(parsed);
}

if (import.meta.main) {
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null) {
      const output = await handle(raw);
      if (output !== null) {
        process.stdout.write(`${JSON.stringify(output)}\n`);
      }
    }
  } catch {
    /* fail-open on malformed or timed-out stdin */
  }
  process.exitCode = 0;
}
