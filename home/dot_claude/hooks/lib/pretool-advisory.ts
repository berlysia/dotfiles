/**
 * One process for the fail-open PreToolUse hooks.
 *
 * Each of these hooks used to start its own bun for every matching tool call,
 * so a Bash call started seven processes that each loaded the same modules.
 * Under parallel sessions that start-up work is what competed for CPU and
 * memory. pretool-advisory runs them one after another in one process and
 * merges their outputs the way Claude Code merges parallel hooks.
 *
 * Only fail-open hooks belong here: a sub-hook that throws, times out or
 * returns nothing is dropped, exactly as when its own process failed. The
 * guards that must fail closed stay on run-guard.sh in their own processes.
 *
 * Each entry's matcher must be the one it had in the settings template; the
 * template registers pretool-advisory for every tool and this table decides.
 */

export type SubHookName =
  | "repeat-failure"
  | "skill-requires-gate"
  | "skill-guide-gate"
  | "block-tsx"
  | "block-mise-direct-exec"
  | "learnings-trigger"
  | "agent-board-inject";

/** What one sub-hook produced, in the terms of a separate hook process. */
export type SubOutcome =
  | { kind: "output"; output: Record<string, unknown> }
  | { kind: "none" }
  | { kind: "block"; stderr: string }
  | { kind: "dropped"; reason: string };

export type SubHook = {
  name: SubHookName;
  /** Tool names this sub-hook runs for; null means every tool. */
  tools: ReadonlySet<string> | null;
  run: (raw: string, input: Record<string, unknown>) => Promise<SubOutcome>;
  /** Overrides SUB_HOOK_BUDGET_MS where the hook raced its own watchdog. */
  budgetMs?: number;
};

const tools = (...names: string[]): ReadonlySet<string> => new Set(names);
const WRITE_TOOLS = tools("Bash", "Edit", "Write", "MultiEdit", "NotebookEdit");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fromOutput(output: unknown): SubOutcome {
  return isRecord(output) ? { kind: "output", output } : { kind: "none" };
}

/** The sub-hooks in the order their outputs are merged. */
export const SUB_HOOKS: readonly SubHook[] = [
  {
    name: "repeat-failure",
    tools: WRITE_TOOLS,
    run: async (raw) =>
      fromOutput(
        (await import("../implementations/repeat-failure.ts")).handle(raw),
      ),
  },
  {
    name: "skill-requires-gate",
    tools: tools("Bash", "Write"),
    // Its main block raced the work against a 2 s watchdog.
    budgetMs: 2000,
    run: async (raw) =>
      fromOutput(
        await (
          await import("../implementations/skill-requires-gate.ts")
        ).handle(raw),
      ),
  },
  {
    name: "skill-guide-gate",
    tools: tools("Bash"),
    run: async (raw) =>
      fromOutput(
        await (
          await import("../implementations/skill-guide-gate.ts")
        ).handle(raw),
      ),
  },
  {
    name: "block-tsx",
    tools: tools("Bash"),
    run: async (_raw, input) =>
      runDefinedPreToolUse(
        (await import("../implementations/block-tsx.ts")).default,
        input,
      ),
  },
  {
    name: "block-mise-direct-exec",
    tools: tools("Bash"),
    run: async (raw) =>
      fromOutput(
        await (
          await import("../implementations/block-mise-direct-exec.ts")
        ).handle(raw),
      ),
  },
  {
    name: "learnings-trigger",
    tools: WRITE_TOOLS,
    run: async (raw) =>
      fromOutput(
        (await import("../implementations/learnings-trigger.ts")).handle(raw),
      ),
  },
  {
    name: "agent-board-inject",
    tools: null,
    run: async (raw) =>
      fromOutput(
        await (
          await import("../implementations/agent-board-inject.ts")
        ).handle(raw),
      ),
  },
];

/** The sub-hooks whose matcher selects this tool. */
export function selectSubHooks(
  toolName: unknown,
  hooks: readonly SubHook[] = SUB_HOOKS,
): SubHook[] {
  if (typeof toolName !== "string") return [];
  return hooks.filter((h) => h.tools === null || h.tools.has(toolName));
}

// cc-hooks-ts types its handler by trigger; this file only builds the
// PreToolUse context, so the handler is taken as a plain function.
type DefinedHook = { run: (context: any) => unknown; shouldRun?: unknown };

const PRE_TOOL_USE_KEYS = [
  "agent_id",
  "agent_type",
  "cwd",
  "effort",
  "permission_mode",
  "prompt_id",
  "session_id",
  "transcript_path",
  "hook_event_name",
  "tool_name",
  "tool_input",
  "tool_use_id",
  "mcp_server",
] as const;
const REQUIRED_STRINGS = [
  "cwd",
  "session_id",
  "transcript_path",
  "tool_name",
  "tool_use_id",
] as const;

/**
 * Runs a cc-hooks-ts `defineHook` PreToolUse hook without its runHook, which
 * reads stdin and calls process.exit. The input is reduced to the keys the
 * cc-hooks-ts schema keeps, and a payload that schema would reject is
 * dropped, as runHook's non-blocking error was.
 */
export async function runDefinedPreToolUse(
  hook: DefinedHook,
  input: Record<string, unknown>,
): Promise<SubOutcome> {
  if (input["hook_event_name"] !== "PreToolUse") {
    return { kind: "dropped", reason: "not PreToolUse" };
  }
  for (const key of REQUIRED_STRINGS) {
    if (typeof input[key] !== "string") {
      return { kind: "dropped", reason: `missing ${key}` };
    }
  }
  const shouldRun =
    typeof hook.shouldRun === "function"
      ? await hook.shouldRun()
      : (hook.shouldRun ?? true);
  if (!shouldRun) return { kind: "none" };
  const parsed: Record<string, unknown> = {};
  for (const key of PRE_TOOL_USE_KEYS) {
    if (key in input) parsed[key] = input[key];
  }
  const context = {
    input: parsed,
    success: (result?: { messageForUser?: string }) => ({
      kind: "success",
      payload: result ?? {},
    }),
    json: (payload: unknown) => ({ kind: "json-sync", payload }),
    blockingError: (error: string) => ({
      kind: "blocking-error",
      payload: error,
    }),
    nonBlockingError: (message: string) => ({
      kind: "non-blocking-error",
      payload: message,
    }),
    defer: () => ({ kind: "json-async" }),
  };
  const result = (await hook.run(context)) as {
    kind?: string;
    payload?: unknown;
  };
  switch (result?.kind) {
    case "json-sync":
      return fromOutput(
        isRecord(result.payload) ? result.payload["output"] : undefined,
      );
    case "blocking-error":
      return {
        kind: "block",
        stderr: typeof result.payload === "string" ? result.payload : "",
      };
    case "success":
      return { kind: "none" };
    default:
      return { kind: "dropped", reason: `result ${String(result?.kind)}` };
  }
}

const DECISION_RANK: Record<string, number> = { allow: 1, ask: 2, deny: 3 };

function joinStrings(values: unknown[], separator: string): string | undefined {
  const strings = values.filter(
    (v): v is string => typeof v === "string" && v !== "",
  );
  return strings.length > 0 ? strings.join(separator) : undefined;
}

/**
 * Merges PreToolUse outputs as Claude Code merges parallel hooks: the
 * strictest permission decision wins (deny > ask > allow) with the reasons of
 * the hooks that gave it, and context and messages from every hook are kept.
 * Returns null when nothing is left to print.
 */
export function mergePreToolUseOutputs(
  outputs: readonly Record<string, unknown>[],
): Record<string, unknown> | null {
  if (outputs.length === 0) return null;
  if (outputs.length === 1) return outputs[0] ?? null;

  const specifics = outputs
    .map((o) => o["hookSpecificOutput"])
    .filter(isRecord);
  let decision: string | undefined;
  for (const s of specifics) {
    const d = s["permissionDecision"];
    if (typeof d !== "string" || !(d in DECISION_RANK)) continue;
    if (
      decision === undefined ||
      (DECISION_RANK[d] ?? 0) > (DECISION_RANK[decision] ?? 0)
    ) {
      decision = d;
    }
  }

  const merged: Record<string, unknown> = {};
  const specific: Record<string, unknown> = {};
  for (const s of specifics) {
    for (const [key, value] of Object.entries(s)) {
      if (!(key in specific)) specific[key] = value;
    }
  }
  if (decision !== undefined) {
    specific["permissionDecision"] = decision;
    const reason = joinStrings(
      specifics
        .filter((s) => s["permissionDecision"] === decision)
        .map((s) => s["permissionDecisionReason"]),
      "\n\n",
    );
    if (reason === undefined) delete specific["permissionDecisionReason"];
    else specific["permissionDecisionReason"] = reason;
  }
  const context = joinStrings(
    specifics.map((s) => s["additionalContext"]),
    "\n\n",
  );
  if (context === undefined) delete specific["additionalContext"];
  else specific["additionalContext"] = context;
  if (Object.keys(specific).length > 0) {
    specific["hookEventName"] = "PreToolUse";
    merged["hookSpecificOutput"] = specific;
  }

  const systemMessage = joinStrings(
    outputs.map((o) => o["systemMessage"]),
    "\n",
  );
  if (systemMessage !== undefined) merged["systemMessage"] = systemMessage;
  if (outputs.some((o) => o["continue"] === false)) {
    merged["continue"] = false;
    const stop = joinStrings(
      outputs.map((o) => o["stopReason"]),
      "\n",
    );
    if (stop !== undefined) merged["stopReason"] = stop;
  }
  if (outputs.some((o) => o["suppressOutput"] === true)) {
    merged["suppressOutput"] = true;
  }
  const legacyBlock = outputs.filter((o) => o["decision"] === "block");
  if (legacyBlock.length > 0) {
    merged["decision"] = "block";
    const reason = joinStrings(
      legacyBlock.map((o) => o["reason"]),
      "\n\n",
    );
    if (reason !== undefined) merged["reason"] = reason;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

export type DispatchResult = {
  stdout: string;
  stderr: string;
  exitCode: 0 | 2;
  /** Per sub-hook: what it did and how long it took, for diagnostics. */
  trace: { name: SubHookName; outcome: SubOutcome["kind"]; ms: number }[];
};

export type DispatchDeps = {
  hooks?: readonly SubHook[];
  budgetMs?: number;
  now?: () => number;
};

/**
 * Per sub-hook budget. Each one used to have a 5 s settings timeout; the
 * margin is for the shared process start and the hooks before it.
 */
export const SUB_HOOK_BUDGET_MS = 4000;

function withBudget<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs the selected sub-hooks one after another and merges what they print.
 * A sub-hook's blocking error (exit 2 when it ran alone) blocks the call with
 * its stderr, as before; everything else a failing sub-hook does is dropped.
 */
export async function dispatch(
  raw: string,
  deps: DispatchDeps = {},
): Promise<DispatchResult> {
  const now = deps.now ?? (() => performance.now());
  const budget = deps.budgetMs ?? SUB_HOOK_BUDGET_MS;
  const trace: DispatchResult["trace"] = [];
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { stdout: "", stderr: "", exitCode: 0, trace };
  }
  if (!isRecord(input) || input["hook_event_name"] !== "PreToolUse") {
    return { stdout: "", stderr: "", exitCode: 0, trace };
  }
  const outputs: Record<string, unknown>[] = [];
  const blocks: string[] = [];
  for (const hook of selectSubHooks(input["tool_name"], deps.hooks)) {
    const started = now();
    let outcome: SubOutcome;
    try {
      const result = await withBudget(
        hook.run(raw, input),
        hook.budgetMs ?? budget,
      );
      outcome =
        result === "timeout" ? { kind: "dropped", reason: "timeout" } : result;
    } catch (error) {
      outcome = { kind: "dropped", reason: String(error) };
    }
    trace.push({ name: hook.name, outcome: outcome.kind, ms: now() - started });
    if (outcome.kind === "output") outputs.push(outcome.output);
    if (outcome.kind === "block") blocks.push(outcome.stderr);
  }
  if (blocks.length > 0) {
    return {
      stdout: "",
      stderr: blocks.filter((b) => b !== "").join("\n"),
      exitCode: 2,
      trace,
    };
  }
  const merged = mergePreToolUseOutputs(outputs);
  return {
    stdout: merged === null ? "" : `${JSON.stringify(merged)}\n`,
    stderr: "",
    exitCode: 0,
    trace,
  };
}
