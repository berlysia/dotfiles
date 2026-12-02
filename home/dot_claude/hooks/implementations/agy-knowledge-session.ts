import {
  invokeKnowledgeHook,
  type KnowledgeHookDeps,
} from "../lib/agent-knowledge-hook.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";

/**
 * Antigravity SessionStart adapter for agent-knowledge small-push injection.
 * Always writes JSON (`{}` when skipped/failed) and exits 0.
 */

export const MAX_STDIN_BYTES = 1024 * 1024;
export const WATCHDOG_MS = 2000;

export type AgySessionKnowledgeOutput = {
  injectSteps: [
    {
      systemMessage: {
        systemMessage: string;
      };
    },
  ];
};

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function resolveAgyCwd(root: Record<string, unknown>): string | null {
  if (typeof root.cwd === "string" && root.cwd.trim() !== "") {
    return root.cwd;
  }
  if (Array.isArray(root.workspacePaths)) {
    for (const candidate of root.workspacePaths) {
      if (typeof candidate === "string" && candidate.trim() !== "") {
        return candidate;
      }
    }
  }
  return null;
}

export function run(
  rawStdin: string,
  deps: KnowledgeHookDeps = {},
): AgySessionKnowledgeOutput | null {
  try {
    const parsed: unknown = JSON.parse(rawStdin);
    const root = asPlainObject(parsed);
    if (root === null) return null;

    const cwd = resolveAgyCwd(root);
    if (cwd === null) return null;

    const text = invokeKnowledgeHook(
      ["session-start", "--reader", "agy", "--cwd", cwd],
      deps,
    );
    if (text === null) return null;

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: text,
          },
        },
      ],
    };
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  let output: AgySessionKnowledgeOutput | null = null;
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null) {
      output = run(raw);
    }
  } catch {
    output = null;
  }
  process.stdout.write(`${JSON.stringify(output ?? {})}\n`);
  process.exitCode = 0;
}

if (import.meta.main) {
  await main();
}
