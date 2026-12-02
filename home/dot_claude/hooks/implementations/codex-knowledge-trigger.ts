import { patchTargetPaths } from "../lib/agent-learnings/codex/patch-paths.ts";
import {
  invokeKnowledgeHook,
  type KnowledgeHookDeps,
} from "../lib/agent-knowledge-hook.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { isSafeSessionId } from "../lib/session-id.ts";

/**
 * Codex PreToolUse (apply_patch) adapter for agent-knowledge small-push injection.
 * Ignores Bash, caps patch payload size at 256 KiB before path extraction, and fails open.
 */

export const MAX_STDIN_BYTES = 1024 * 1024;
export const WATCHDOG_MS = 2000;
export const MAX_PATCH_BODY_BYTES = 256 * 1024;
export const MAX_PATCH_PATHS = 64;
const MAX_ID_LENGTH = 128;

export type CodexKnowledgeOutput = {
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

export function extractCodexPatchText(toolInput: unknown): string | null {
  if (typeof toolInput === "string") return toolInput;
  const obj = asPlainObject(toolInput);
  if (obj === null) return null;
  for (const key of ["command", "input", "patch", "raw"]) {
    const value = obj[key];
    if (typeof value === "string") return value;
  }
  return null;
}

export function run(
  rawStdin: string,
  deps: KnowledgeHookDeps = {},
): CodexKnowledgeOutput | null {
  try {
    const parsed: unknown = JSON.parse(rawStdin);
    const root = asPlainObject(parsed);
    if (root === null) return null;

    if (
      root.hook_event_name !== "PreToolUse" ||
      root.tool_name !== "apply_patch"
    ) {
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

    const cwd = root.cwd;
    if (typeof cwd !== "string" || cwd.trim() === "") {
      return null;
    }

    const patchText = extractCodexPatchText(root.tool_input);
    if (
      patchText === null ||
      patchText.length === 0 ||
      Buffer.byteLength(patchText, "utf8") > MAX_PATCH_BODY_BYTES
    ) {
      return null;
    }

    const paths = patchTargetPaths(patchText).slice(0, MAX_PATCH_PATHS);
    if (paths.length === 0) {
      return null;
    }

    const hookArgs = [
      "pre-tool-use",
      "--reader",
      "codex",
      "--session-id",
      sessionId,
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
