#!/usr/bin/env -S bun run --silent

import { join } from "node:path";
import {
  evaluateMiseDirectExecGuard,
  type MiseGuardDeps,
} from "../lib/mise-direct-exec-guard.ts";
import { getHomeDir } from "../lib/path-utils.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { logStoreError } from "../lib/session-jsonl-store.ts";

interface AgyMisePreToolUseInput {
  conversationId?: unknown;
  hookEventName?: unknown;
  toolCall?: {
    id?: unknown;
    name?: unknown;
    args?: unknown;
  };
}

export interface AgyMisePreToolUseOutput {
  decision: "allow" | "deny" | "ask";
  reason?: string;
}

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
 * Evaluate an Antigravity PreToolUse(run_command) payload and return decision JSON.
 */
export async function run(
  input: unknown,
  deps?: MiseGuardDeps,
): Promise<AgyMisePreToolUseOutput> {
  if (!isRecord(input)) return { decision: "allow" };
  const typed = input as AgyMisePreToolUseInput;
  if (
    typed.hookEventName !== undefined &&
    typed.hookEventName !== "PreToolUse"
  ) {
    return { decision: "allow" };
  }
  const toolCall = isRecord(typed.toolCall) ? typed.toolCall : null;
  if (!toolCall || toolCall.name !== "run_command") {
    return { decision: "allow" };
  }
  const args = isRecord(toolCall.args) ? toolCall.args : null;
  if (!args || typeof args.CommandLine !== "string") {
    return { decision: "allow" };
  }

  const sessionId =
    typeof typed.conversationId === "string" ? typed.conversationId : undefined;
  const callId = typeof toolCall.id === "string" ? toolCall.id : undefined;
  const resolvedDeps = deps ?? defaultDeps();

  try {
    const result = await evaluateMiseDirectExecGuard(
      {
        harness: "agy",
        sessionId,
        callId,
        command: args.CommandLine,
      },
      resolvedDeps,
    );
    switch (result.decision) {
      case "pass":
      case "allow-retry":
        return { decision: "allow" };
      case "deny":
        return { decision: "deny", reason: result.reason };
      case "ask":
        return { decision: "ask", reason: result.reason };
    }
  } catch (error) {
    logStoreError(resolvedDeps, "agy-hook-error", error);
    return { decision: "ask", reason: FALLBACK_ASK_REASON };
  }
}

if (import.meta.main) {
  let output: AgyMisePreToolUseOutput = { decision: "allow" };
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null && raw.trim().length > 0) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      if (parsed !== null) {
        output = await run(parsed);
      }
    }
  } catch {
    output = { decision: "allow" };
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = 0;
}
