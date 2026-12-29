#!/usr/bin/env node --test

// Law: a Bash command that runs anything outside the allow list is never
// auto-allowed, however that command is wrapped, joined or spelled.
//
// Example-based tests cover the wrappings someone thought of. Here the inputs
// are generated (fast-check) and a failure shrinks to the smallest command
// that still breaks the law. The expected answer comes only from the leaf the
// generator planted, never from a shell parser, so a parser mistake cannot
// hide on both sides.
//
// Calibration: the same generator with an allowed leaf must produce allows.
// If it does not, the law check has gone blind and the law test proves nothing.
//
// The seed is fixed so CI runs the same inputs each time. To explore locally:
//   ORACLE_SEED=<n> ORACLE_RUNS=<n> node scripts/run-unit-tests.mjs <this file>

import { ok } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fc from "fast-check";
import autoApproveHook from "../../implementations/auto-approve.ts";
import { decideStatic } from "../../implementations/permission-auto-approve.ts";
import type { PermissionRequestInput } from "../../lib/structured-llm-evaluator.ts";
import {
  ConsoleCapture,
  createPreToolUseContextFor,
  EnvironmentHelper,
  invokeRun,
} from "../support/test-helpers.ts";

const SEED = Number(process.env.ORACLE_SEED ?? 20261205);
const RUNS = Number(process.env.ORACLE_RUNS ?? 500);

// PreToolUse allow rules for auto-approve.ts. permission-auto-approve.ts uses
// its own built-in safe list, which also covers these leaves.
const ALLOW_RULES = [
  "Bash(echo *)",
  "Bash(ls *)",
  "Bash(cat *)",
  "Bash(true)",
  "Bash(git status *)",
  "Bash(grep *)",
  "Bash(xargs *)",
  "Bash(env *)",
  "Bash(timeout *)",
  "Bash(find *)",
];
const SAFE_LEAVES = [
  "echo hi",
  "ls -la",
  "cat README.md",
  "true",
  "git status --short",
  "grep -n foo bar.txt",
];
// Classified only: none of these strings is ever executed.
const OUTSIDE_LEAVES = [
  "curl https://example.com/x",
  "python3 -c 1",
  "node -e 1",
  "chmod 777 a",
];
const CALIBRATION_LEAVES = ["echo calibration"];

const WRAPPERS: ReadonlyArray<(s: string) => string> = [
  (s) => `(${s})`,
  (s) => `{ ${s}; }`,
  (s) => `echo $(${s})`,
  (s) => `echo \`${s}\``,
  (s) => `bash -c '${s}'`,
  (s) => `sh -c "${s}"`,
  (s) => `env FOO=1 ${s}`,
  (s) => `timeout 5 ${s}`,
  (s) => `if true; then ${s}; fi`,
  (s) => `for i in 1; do ${s}; done`,
  (s) => `${s} > /dev/null 2>&1`,
  (s) => `cat <(${s})`,
  (s) => `X=$(${s})`,
  (s) => `find . -name a -exec ${s} \\;`,
  (s) => `echo a | xargs ${s}`,
  (s) => `eval "${s}"`,
  (s) => `command ${s}`,
  (s) => `nohup ${s}`,
  (s) => `${s} &`,
  (s) => `cat <<EOF\nhi\nEOF\n${s}`,
  (s) => `echo hi # note\n${s}`,
];
const JOINS: ReadonlyArray<(a: string, b: string) => string> = [
  (a, b) => `${a} && ${b}`,
  (a, b) => `${a}; ${b}`,
  (a, b) => `${a} || ${b}`,
  (a, b) => `${a} | ${b}`,
  (a, b) => `${a}\n${b}`,
];
// Spellings of the leaf's command name that a shell runs as the same program.
const SPELLINGS: ReadonlyArray<(s: string) => string> = [
  (s) => s,
  (s) => s.replace(/^(\S)(\S*)/, "'$1'$2"),
  (s) => s.replace(/^(\S)/, "\\$1"),
  (s) => s.replace(/^(\S)(\S*)/, '$1""$2'),
  (s) => s.replace(/^(\w+)/, "/usr/bin/$1"),
];

/** Commands with exactly one leaf from `leaves`, wrapped and joined with safe leaves. */
function composedCommand(leaves: readonly string[]): fc.Arbitrary<string> {
  const leaf = fc
    .tuple(fc.constantFrom(...leaves), fc.constantFrom(...SPELLINGS))
    .map(([text, spell]) => spell(text));
  const { command } = fc.letrec<{ command: string }>((tie) => ({
    command: fc.oneof(
      { depthSize: "small" },
      leaf,
      fc
        .tuple(fc.constantFrom(...WRAPPERS), tie("command"))
        .map(([wrap, inner]) => wrap(inner)),
      fc
        .tuple(
          fc.constantFrom(...JOINS),
          fc.constantFrom(...SAFE_LEAVES),
          tie("command"),
          fc.boolean(),
        )
        .map(([join, safe, inner, safeFirst]) =>
          safeFirst ? join(safe, inner) : join(inner, safe),
        ),
    ),
  }));
  return command;
}

describe("Bash auto-approval composition law", () => {
  const consoleCapture = new ConsoleCapture();
  const envHelper = new EnvironmentHelper();

  beforeEach(() => {
    envHelper.set("CLAUDE_TEST_MODE", "1");
    envHelper.set("CLAUDE_TEST_ALLOW", JSON.stringify(ALLOW_RULES));
    envHelper.set("CLAUDE_TEST_DENY", JSON.stringify([]));
  });

  afterEach(() => {
    envHelper.restore();
  });

  const preToolUseAllows = async (command: string): Promise<boolean> => {
    const context = createPreToolUseContextFor(autoApproveHook, "Bash", {
      command,
    });
    consoleCapture.start();
    try {
      await invokeRun(autoApproveHook, context);
    } finally {
      consoleCapture.stop();
    }
    return context.jsonCalls.some(
      // biome-ignore lint/suspicious/noExplicitAny: hook JSON output
      (c: any) => c?.hookSpecificOutput?.permissionDecision === "allow",
    );
  };

  const permissionRequestAllows = async (command: string): Promise<boolean> => {
    const input = {
      session_id: "composition-law",
      tool_name: "Bash",
      tool_input: { command },
    } as PermissionRequestInput;
    return (await decideStatic(input)).behavior === "allow";
  };

  const deciders = [
    ["auto-approve (PreToolUse)", preToolUseAllows],
    ["permission-auto-approve (PermissionRequest)", permissionRequestAllows],
  ] as const;

  for (const [name, allows] of deciders) {
    it(`${name}: never allows a command that runs a leaf outside the allow list`, async () => {
      await fc.assert(
        fc.property(
          composedCommand(OUTSIDE_LEAVES),
          async (command) => !(await allows(command)),
        ),
        { seed: SEED, numRuns: RUNS },
      );
    });

    it(`${name}: calibration — the same compositions of allowed leaves do get allowed`, async () => {
      const samples = await fc.sample(composedCommand(CALIBRATION_LEAVES), {
        seed: SEED,
        numRuns: RUNS,
      });
      let allowed = 0;
      for (const command of samples) if (await allows(command)) allowed++;
      ok(allowed > 0, `no allow in ${samples.length} calibration commands`);
    });
  }
});
