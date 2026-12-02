import {
  invokeKnowledgeHook,
  type KnowledgeHookDeps,
} from "../lib/agent-knowledge-hook.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { isSafeSessionId } from "../lib/session-id.ts";

/**
 * Claude Code PreToolUse adapter for agent-knowledge small-push injection.
 * Emits additionalContext only (never permissionDecision) and always fails open.
 */

export const MAX_STDIN_BYTES = 1024 * 1024;
export const WATCHDOG_MS = 2000;
const MAX_ID_LENGTH = 128;

const SUPPORTED_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export type KnowledgePreToolOutput = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    additionalContext: string;
  };
};

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractTargetPaths(
  toolName: string,
  toolInput: unknown,
): string[] {
  if (!SUPPORTED_TOOLS.has(toolName)) return [];
  const obj = asPlainObject(toolInput);
  if (obj === null) return [];
  const candidates =
    toolName === "NotebookEdit"
      ? [obj.notebook_path, obj.file_path]
      : [obj.file_path];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return [candidate];
    }
  }
  return [];
}

export function run(
  rawStdin: string,
  deps: KnowledgeHookDeps = {},
): KnowledgePreToolOutput | null {
  try {
    const parsed: unknown = JSON.parse(rawStdin);
    const root = asPlainObject(parsed);
    if (root === null) return null;

    const hookEventName = root.hook_event_name;
    if (hookEventName !== undefined && hookEventName !== "PreToolUse") {
      return null;
    }

    const toolName = root.tool_name;
    if (typeof toolName !== "string" || !SUPPORTED_TOOLS.has(toolName)) {
      return null;
    }

    const sessionId = root.session_id;
    if (
      typeof sessionId !== "string" ||
      sessionId.length > MAX_ID_LENGTH ||
      !isSafeSessionId(sessionId)
    ) {
      return null;
    }

    const rawAgentId = root.agent_id;
    let agentId: string | undefined;
    if (rawAgentId !== undefined && rawAgentId !== null && rawAgentId !== "") {
      if (
        typeof rawAgentId !== "string" ||
        rawAgentId.length > MAX_ID_LENGTH ||
        !isSafeSessionId(rawAgentId)
      ) {
        return null;
      }
      agentId = rawAgentId;
    }

    const cwd = root.cwd;
    if (typeof cwd !== "string" || cwd.trim() === "") {
      return null;
    }

    const paths = extractTargetPaths(toolName, root.tool_input);
    if (paths.length === 0) {
      return null;
    }

    const hookArgs = [
      "pre-tool-use",
      "--reader",
      "claude",
      "--session-id",
      sessionId,
      ...(agentId !== undefined ? ["--agent-id", agentId] : []),
      "--cwd",
      cwd,
      ...paths.flatMap((p) => ["--path", p]),
    ];

    const text = invokeKnowledgeHook(hookArgs, deps);
    if (text === null) return null;

    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: text,
      },
    };
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null) {
      const output = run(raw);
      if (output !== null) {
        process.stdout.write(`${JSON.stringify(output)}\n`);
      }
    }
  } catch {
    // Fail-Open: emit nothing
  }
  process.exitCode = 0;
}

if (import.meta.main) {
  await main();
}
