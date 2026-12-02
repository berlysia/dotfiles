import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { GUARDED_TOOLS } from "../../lib/guarded-tools.ts";
import type { SubOutcome } from "../../lib/pretool-advisory.ts";
import {
  type Guard,
  GUARDS,
  guardFromArgument,
  runGuards,
} from "../../lib/pretool-guards.ts";

const hooksDir = join(import.meta.dirname, "../..");
const runGuard = join(hooksDir, "executable_run-guard.sh");
const impl = (name: string) => join(hooksDir, `implementations/${name}.ts`);

const homes: string[] = [];
after(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

function input(tool: string, toolInput: Record<string, unknown>, cwd = "/tmp") {
  return {
    session_id: "guards-1",
    transcript_path: "/dev/null",
    cwd,
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: "tu-1",
  };
}

const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});

const fake = (
  name: Guard["name"],
  outcome: SubOutcome | (() => Promise<SubOutcome>),
  tools: string[] = ["Bash"],
): Guard => ({
  name,
  tools: new Set(tools),
  run: typeof outcome === "function" ? outcome : async () => outcome,
});

const bash = JSON.stringify(input("Bash", { command: "ls" }));

describe("pretool-guards guard selection", () => {
  it("keeps each guard's former settings matcher", () => {
    const tools = Object.fromEntries(GUARDS.map((g) => [g.name, [...g.tools]]));
    deepStrictEqual(tools, {
      "document-workflow-guard": [...GUARDED_TOOLS],
      "deny-node-modules": [
        "Write",
        "Edit",
        "MultiEdit",
        "NotebookEdit",
        "Bash",
      ],
      "home-destruction-guard": ["Bash"],
    });
  });

  it("finds a guard by its file name, with or without a path", () => {
    strictEqual(
      guardFromArgument("/x/implementations/deny-node-modules.ts")?.name,
      "deny-node-modules",
    );
    strictEqual(
      guardFromArgument("home-destruction-guard.ts")?.name,
      "home-destruction-guard",
    );
    strictEqual(guardFromArgument("deny-node-modules"), null);
    strictEqual(guardFromArgument("auto-approve.ts"), null);
  });
});

describe("pretool-guards runGuards fails closed", () => {
  const none = fake("deny-node-modules", { kind: "none" });

  for (const [label, raw, args] of [
    ["an unknown guard argument", bash, ["nope.ts"]],
    ["no guard argument", bash, []],
    ["input that is not JSON", "garbage", ["deny-node-modules.ts"]],
    ["input that is not an object", "[1]", ["deny-node-modules.ts"]],
  ] as const) {
    it(`blocks on ${label}`, async () => {
      const result = await runGuards(raw, args, [none]);
      strictEqual(result.exitCode, 2);
      strictEqual(result.stdout, "");
      ok(result.stderr.startsWith("pretool-guards:"), result.stderr);
    });
  }

  it("blocks naming the guard that throws or is dropped", async () => {
    for (const outcome of [
      async (): Promise<SubOutcome> => {
        throw new Error("boom");
      },
      { kind: "dropped", reason: "schema" } as SubOutcome,
    ]) {
      const result = await runGuards(
        bash,
        ["deny-node-modules.ts"],
        [fake("deny-node-modules", outcome)],
      );
      strictEqual(result.exitCode, 2);
      ok(result.stderr.includes("deny-node-modules failed"), result.stderr);
    }
  });

  it("blocks with a guard's blocking error even when another one allows", async () => {
    const result = await runGuards(
      bash,
      ["document-workflow-guard.ts", "deny-node-modules.ts"],
      [
        fake("document-workflow-guard", { kind: "block", stderr: "no plan" }),
        fake("deny-node-modules", { kind: "output", output: deny("x") }),
      ],
    );
    deepStrictEqual(result, { stdout: "", stderr: "no plan", exitCode: 2 });
  });
});

describe("pretool-guards runGuards merging", () => {
  it("runs only the named guards that match the tool and merges outputs", async () => {
    const ran: string[] = [];
    const tracking = (name: Guard["name"], tools: string[], reason: string) =>
      fake(
        name,
        async () => {
          ran.push(name);
          return { kind: "output", output: deny(reason) };
        },
        tools,
      );
    const guards = [
      tracking("document-workflow-guard", ["Bash", "Write"], "a"),
      tracking("deny-node-modules", ["Write"], "b"),
      tracking("home-destruction-guard", ["Bash"], "c"),
    ];
    const result = await runGuards(
      bash,
      ["document-workflow-guard.ts", "deny-node-modules.ts"],
      guards,
    );
    deepStrictEqual(ran, ["document-workflow-guard"]);
    strictEqual(result.exitCode, 0);
    deepStrictEqual(JSON.parse(result.stdout), deny("a"));
  });

  it("prints nothing when no guard has output", async () => {
    const result = await runGuards(
      bash,
      ["deny-node-modules.ts"],
      [fake("deny-node-modules", { kind: "none" })],
    );
    deepStrictEqual(result, { stdout: "", stderr: "", exitCode: 0 });
  });
});

describe("pretool-guards process through run-guard.sh", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "guards-home-")));
  homes.push(home);
  const project = join(home, "proj");
  mkdirSync(project);
  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_PROJECT_DIR: project,
    CLAUDE_TEST_MODE: "1",
    CLAUDE_TEST_ALLOW: "[]",
    CLAUDE_TEST_DENY: "[]",
  };
  const run = (args: string[], payload: unknown) =>
    spawnSync("sh", [runGuard, ...args], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env,
      timeout: 30_000,
    });
  const combined = [
    impl("pretool-guards"),
    impl("deny-node-modules"),
    impl("home-destruction-guard"),
  ];

  it("denies node_modules writes as deny-node-modules alone does", () => {
    const payload = input(
      "Write",
      { file_path: join(project, "node_modules/x/index.js"), content: "" },
      project,
    );
    const alone = run([impl("deny-node-modules")], payload);
    const together = run(combined, payload);
    strictEqual(alone.status, 0, alone.stderr);
    strictEqual(together.status, 0, together.stderr);
    deepStrictEqual(JSON.parse(together.stdout), JSON.parse(alone.stdout));
    strictEqual(
      JSON.parse(together.stdout).hookSpecificOutput.permissionDecision,
      "deny",
    );
  });

  it("denies a home delete as home-destruction-guard alone does", () => {
    const payload = input("Bash", { command: 'rm -rf "$HOME"' }, project);
    const alone = run([impl("home-destruction-guard")], payload);
    const together = run(combined, payload);
    strictEqual(together.status, alone.status, together.stderr);
    deepStrictEqual(JSON.parse(together.stdout), JSON.parse(alone.stdout));
  });

  it("allows a plain command with no output", () => {
    const result = run(combined, input("Bash", { command: "ls" }, project));
    strictEqual(result.status, 0, result.stderr);
    strictEqual(result.stdout, "");
  });

  it("blocks through run-guard when a guard argument is unknown", () => {
    const result = run(
      [impl("pretool-guards"), impl("auto-approve")],
      input("Bash", { command: "ls" }, project),
    );
    strictEqual(result.status, 2);
    ok(result.stderr.includes("unknown guard"), result.stderr);
  });
});
