import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  dispatch,
  mergePreToolUseOutputs,
  runDefinedPreToolUse,
  selectSubHooks,
  SUB_HOOKS,
  type SubHook,
  type SubOutcome,
} from "../../lib/pretool-advisory.ts";

const hooksDir = join(import.meta.dirname, "../..");
const homes: string[] = [];
after(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

function input(tool: string, toolInput: Record<string, unknown>) {
  return {
    session_id: "adv-1",
    transcript_path: "/dev/null",
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: "tu-1",
  };
}

const fake = (
  name: SubHook["name"],
  outcome: SubOutcome | (() => Promise<SubOutcome>),
  tools: SubHook["tools"] = null,
): SubHook => ({
  name,
  tools,
  run: typeof outcome === "function" ? outcome : async () => outcome,
});

const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});
const context = (text: string) => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text },
});

describe("pretool-advisory selectSubHooks", () => {
  // The matchers each hook had in the settings template before it moved here.
  const expected: Record<string, string[]> = {
    Bash: [
      "repeat-failure",
      "skill-requires-gate",
      "skill-guide-gate",
      "block-tsx",
      "block-mise-direct-exec",
      "learnings-trigger",
      "agent-board-inject",
    ],
    Write: [
      "repeat-failure",
      "skill-requires-gate",
      "learnings-trigger",
      "agent-board-inject",
    ],
    Edit: ["repeat-failure", "learnings-trigger", "agent-board-inject"],
    MultiEdit: ["repeat-failure", "learnings-trigger", "agent-board-inject"],
    NotebookEdit: ["repeat-failure", "learnings-trigger", "agent-board-inject"],
    Read: ["agent-board-inject"],
    WebFetch: ["agent-board-inject"],
  };
  for (const [tool, names] of Object.entries(expected)) {
    it(`selects the hooks that matched ${tool}`, () => {
      deepStrictEqual(
        selectSubHooks(tool).map((h) => h.name),
        names,
      );
    });
  }

  it("matches tool names exactly, not as substrings", () => {
    deepStrictEqual(
      selectSubHooks("BashOutput").map((h) => h.name),
      ["agent-board-inject"],
    );
    deepStrictEqual(selectSubHooks(undefined), []);
  });
});

describe("pretool-advisory mergePreToolUseOutputs", () => {
  it("returns a single output unchanged", () => {
    const only = deny("x");
    strictEqual(mergePreToolUseOutputs([only]), only);
    strictEqual(mergePreToolUseOutputs([]), null);
  });

  it("keeps the strictest decision with its reasons and every context", () => {
    const merged = mergePreToolUseOutputs([
      context("hint A"),
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: "ask why",
        },
      },
      deny("deny one"),
      deny("deny two"),
      context("hint B"),
    ]);
    deepStrictEqual(merged, {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: "hint A\n\nhint B",
        permissionDecision: "deny",
        permissionDecisionReason: "deny one\n\ndeny two",
      },
    });
  });

  it("joins system messages and keeps a stop or a legacy block", () => {
    deepStrictEqual(
      mergePreToolUseOutputs([
        { systemMessage: "a", continue: false, stopReason: "s" },
        { systemMessage: "b", decision: "block", reason: "r" },
      ]),
      {
        systemMessage: "a\nb",
        continue: false,
        stopReason: "s",
        decision: "block",
        reason: "r",
      },
    );
  });
});

describe("pretool-advisory dispatch", () => {
  const raw = JSON.stringify(input("Bash", { command: "ls" }));

  it("prints nothing when no sub-hook has output", async () => {
    const result = await dispatch(raw, {
      hooks: [fake("repeat-failure", { kind: "none" })],
    });
    deepStrictEqual(
      { stdout: result.stdout, exitCode: result.exitCode },
      { stdout: "", exitCode: 0 },
    );
  });

  it("drops a sub-hook that throws or runs past its budget and keeps the rest", async () => {
    const result = await dispatch(raw, {
      hooks: [
        fake("repeat-failure", async () => {
          throw new Error("boom");
        }),
        fake("skill-guide-gate", () => new Promise<SubOutcome>(() => {})),
        fake("agent-board-inject", { kind: "output", output: context("kept") }),
      ],
      budgetMs: 20,
    });
    strictEqual(result.exitCode, 0);
    deepStrictEqual(JSON.parse(result.stdout), context("kept"));
    deepStrictEqual(
      result.trace.map((t) => t.outcome),
      ["dropped", "dropped", "output"],
    );
  });

  it("blocks with the stderr of a sub-hook's blocking error", async () => {
    const result = await dispatch(raw, {
      hooks: [
        fake("agent-board-inject", { kind: "output", output: context("x") }),
        fake("block-tsx", { kind: "block", stderr: "no tsx" }),
      ],
    });
    deepStrictEqual(
      {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      },
      { stdout: "", stderr: "no tsx", exitCode: 2 },
    );
  });

  it("runs only the sub-hooks whose matcher selects the tool", async () => {
    const result = await dispatch(JSON.stringify(input("Read", {})), {
      hooks: [
        fake(
          "block-tsx",
          { kind: "output", output: deny("bash only") },
          new Set(["Bash"]),
        ),
        fake("agent-board-inject", { kind: "none" }),
      ],
    });
    deepStrictEqual(
      result.trace.map((t) => t.name),
      ["agent-board-inject"],
    );
    strictEqual(result.stdout, "");
  });

  it("ignores malformed input and other events", async () => {
    for (const text of [
      "not json",
      JSON.stringify({ hook_event_name: "Stop" }),
    ]) {
      const result = await dispatch(text, {
        hooks: [fake("agent-board-inject", { kind: "block", stderr: "x" })],
      });
      strictEqual(result.exitCode, 0);
      strictEqual(result.trace.length, 0);
    }
  });
});

describe("pretool-advisory runDefinedPreToolUse", () => {
  const hook = (result: (ctx: any) => unknown) => ({ run: result });

  it("maps json, success and blocking results", async () => {
    deepStrictEqual(
      await runDefinedPreToolUse(
        hook((c) => c.json({ event: "PreToolUse", output: deny("d") })),
        input("Bash", {}),
      ),
      { kind: "output", output: deny("d") },
    );
    deepStrictEqual(
      await runDefinedPreToolUse(
        hook((c) => c.success({})),
        input("Bash", {}),
      ),
      { kind: "none" },
    );
    deepStrictEqual(
      await runDefinedPreToolUse(
        hook((c) => c.blockingError("stop")),
        input("Bash", {}),
      ),
      { kind: "block", stderr: "stop" },
    );
  });

  it("drops a payload the cc-hooks-ts schema would reject and strips unknown keys", async () => {
    const { tool_use_id: _, ...missing } = input("Bash", {});
    strictEqual(
      (
        await runDefinedPreToolUse(
          hook((c) => c.success({})),
          missing,
        )
      ).kind,
      "dropped",
    );
    let seen: Record<string, unknown> = {};
    await runDefinedPreToolUse(
      hook((c) => {
        seen = c.input;
        return c.success({});
      }),
      { ...input("Bash", {}), extra: 1 },
    );
    ok(!("extra" in seen));
    strictEqual(seen["tool_name"], "Bash");
  });
});

describe("pretool-advisory process", () => {
  const run = (payload: unknown) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "advisory-home-")));
    homes.push(home);
    return spawnSync(
      "bun",
      [join(hooksDir, "implementations/pretool-advisory.ts")],
      {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          CLAUDE_LOGS_DIR: join(home, "logs"),
        },
      },
    );
  };

  it("prints the same deny as block-tsx run alone", () => {
    const payload = input("Bash", { command: "npx tsx a.ts" });
    const alone = spawnSync(
      "bun",
      [join(hooksDir, "implementations/block-tsx.ts")],
      { input: JSON.stringify(payload), encoding: "utf8" },
    );
    const result = run(payload);
    strictEqual(result.status, 0);
    strictEqual(result.stdout, alone.stdout);
    strictEqual(
      JSON.parse(result.stdout).hookSpecificOutput.permissionDecision,
      "deny",
    );
  });

  it("exits 0 with no output for a plain command and for garbage", () => {
    for (const payload of [input("Bash", { command: "ls" }), "garbage"]) {
      const result = run(payload);
      strictEqual(result.status, 0);
      strictEqual(result.stdout, "");
    }
  });

  it("lists every sub-hook once", () => {
    strictEqual(new Set(SUB_HOOKS.map((h) => h.name)).size, SUB_HOOKS.length);
  });
});
