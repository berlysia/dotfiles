/**
 * One process for the fail-closed PreToolUse guards that are started through
 * run-guard.sh: document-workflow-guard, deny-node-modules and (while the
 * auto-approval hooks are off) home-destruction-guard.
 *
 * Each guard used to be its own run-guard process, and each one compiled
 * web-tree-sitter's wasm again to parse the same Bash command. Run in one
 * process they share the parser and one bun start.
 *
 * The failure rule stays fail-closed: a guard that throws, returns an error
 * or gets a payload its cc-hooks-ts schema would reject blocks the call, as
 * run-guard did when that guard's own process exited abnormally. The
 * settings command lists the guard files to run, so the registration still
 * names each guard (session.ts audits document-workflow-guard's matcher by
 * that name).
 */

import { GUARDED_TOOLS } from "./guarded-tools.ts";
import {
  mergePreToolUseOutputs,
  runDefinedPreToolUse,
  type SubOutcome,
} from "./pretool-advisory.ts";

export type GuardName =
  | "document-workflow-guard"
  | "deny-node-modules"
  | "home-destruction-guard";

export type Guard = {
  name: GuardName;
  /** Tool names the guard ran for under its own settings matcher. */
  tools: ReadonlySet<string>;
  run: (input: Record<string, unknown>) => Promise<SubOutcome>;
};

export const GUARDS: readonly Guard[] = [
  {
    name: "document-workflow-guard",
    tools: GUARDED_TOOLS,
    run: async (input) =>
      runDefinedPreToolUse(
        (await import("../implementations/document-workflow-guard.ts")).default,
        input,
      ),
  },
  {
    name: "deny-node-modules",
    tools: new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"]),
    run: async (input) =>
      runDefinedPreToolUse(
        (await import("../implementations/deny-node-modules.ts")).default,
        input,
      ),
  },
  {
    name: "home-destruction-guard",
    tools: new Set(["Bash"]),
    run: async (input) =>
      runDefinedPreToolUse(
        (await import("../implementations/home-destruction-guard.ts")).default,
        input,
      ),
  },
];

/** The guard a settings argument names: its file name, with or without a path. */
export function guardFromArgument(
  argument: string,
  guards: readonly Guard[] = GUARDS,
): Guard | null {
  const file = argument.split("/").at(-1) ?? "";
  return guards.find((g) => `${g.name}.ts` === file) ?? null;
}

export type GuardResult = { stdout: string; stderr: string; exitCode: 0 | 2 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const block = (stderr: string): GuardResult => ({
  stdout: "",
  stderr,
  exitCode: 2,
});

/**
 * Runs each named guard that matches the tool, in order, and merges their
 * outputs (deny > ask > allow). Any guard failure blocks with its name.
 */
export async function runGuards(
  raw: string,
  argumentsList: readonly string[],
  guards: readonly Guard[] = GUARDS,
): Promise<GuardResult> {
  const selected: Guard[] = [];
  for (const argument of argumentsList) {
    const guard = guardFromArgument(argument, guards);
    if (guard === null) {
      return block(
        `pretool-guards: unknown guard ${JSON.stringify(argument)}; fix the settings command.`,
      );
    }
    selected.push(guard);
  }
  if (selected.length === 0) {
    return block("pretool-guards: no guard named; fix the settings command.");
  }
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return block("pretool-guards: the hook input is not JSON.");
  }
  if (!isRecord(input)) {
    return block("pretool-guards: the hook input is not an object.");
  }
  const toolName = input["tool_name"];
  const outputs: Record<string, unknown>[] = [];
  const blocks: string[] = [];
  for (const guard of selected) {
    if (typeof toolName !== "string" || !guard.tools.has(toolName)) continue;
    let outcome: SubOutcome;
    try {
      outcome = await guard.run(input);
    } catch (error) {
      outcome = {
        kind: "dropped",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (outcome.kind === "output") outputs.push(outcome.output);
    if (outcome.kind === "block") blocks.push(outcome.stderr);
    if (outcome.kind === "dropped") {
      blocks.push(
        `pretool-guards: ${guard.name} failed (${outcome.reason}); blocking this tool call.`,
      );
    }
  }
  if (blocks.length > 0) {
    return block(blocks.filter((b) => b !== "").join("\n"));
  }
  const merged = mergePreToolUseOutputs(outputs);
  return {
    stdout: merged === null ? "" : `${JSON.stringify(merged)}\n`,
    stderr: "",
    exitCode: 0,
  };
}
