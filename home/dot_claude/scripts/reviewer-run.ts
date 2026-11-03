#!/usr/bin/env -S bun run --silent

/**
 * The one entrance reviewer definitions call: `reviewer-run.ts <executor> <runner arguments...>`.
 * It owns the table from executor to runner; the runners own their own argument checks.
 * Imports have no side effects.
 */
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface ExecutorRow {
  executor: string;
  runner: string;
  /** The harness the delegation ledger records for this executor. */
  harness: "codex-cli" | "opencode";
  /** Reasons the runner returns before anything was launched (no ledger row is owed). */
  preLaunchFailures: readonly string[];
}

// The only copy of this table. capture.ts (delegation CLI) keeps its own
// executor-to-harness mapping because the two deploy to different directories;
// tests/delegation-capture.test.mjs checks they stay equal.
export const EXECUTORS: readonly ExecutorRow[] = [
  {
    executor: "codex",
    runner: "reviewer-codex-run.ts",
    harness: "codex-cli",
    preLaunchFailures: ["bad-arguments"],
  },
  {
    executor: "opencode",
    runner: "reviewer-opencode-run.ts",
    harness: "opencode",
    preLaunchFailures: [
      "bad-arguments",
      "brief-too-large",
      "not-own-repo",
      "owner-unverifiable",
    ],
  },
];

const errorName = (error: unknown): string =>
  error instanceof Error
    ? String((error as NodeJS.ErrnoException).code ?? error.name)
    : "Error";

// The value is echoed back, so anything that is not a plain word is not.
const printable = (value: string | undefined): string =>
  value !== undefined && /^[a-z][a-z0-9-]{0,15}$/.test(value)
    ? value
    : "unknown";

export async function runEntrance(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  scriptsDir: string = dirname(fileURLToPath(import.meta.url)),
): Promise<{ stdout: string; code: number }> {
  const [executor, ...rest] = args;
  const failure = (reason: string) => ({
    stdout: `reviewed-by: ${printable(executor)} failed\nreason: ${reason}\n`,
    code: 1,
  });
  const row = EXECUTORS.find((candidate) => candidate.executor === executor);
  if (!row) return failure("bad-arguments: executor");
  return await new Promise((done) => {
    const chunks: Buffer[] = [];
    const child = spawn("bun", [join(scriptsDir, row.runner), ...rest], {
      stdio: ["ignore", "pipe", "inherit"],
      env,
    });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (error) => {
      done(failure(`spawn-error: ${errorName(error)}`));
    });
    child.on("close", (code) => {
      done({
        stdout: Buffer.concat(chunks).toString("utf8"),
        code: code ?? 1,
      });
    });
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const result = await runEntrance(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.exitCode = result.code;
}
