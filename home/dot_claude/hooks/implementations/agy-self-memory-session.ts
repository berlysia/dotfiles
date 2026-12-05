import { runSelfMemoryCli, type CliDeps } from "../lib/self-memory/cli.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";

/**
 * Antigravity SessionStart adapter for the self-memory index.
 * Always writes JSON (`{}` when there is nothing to inject) and exits 0,
 * the same shape as agy-knowledge-session.ts.
 */

export const MAX_STDIN_BYTES = 1024 * 1024;
export const WATCHDOG_MS = 2000;

export type AgySelfMemoryOutput =
  | { injectSteps: [{ systemMessage: { systemMessage: string } }] }
  | Record<string, never>;

export function run(deps: CliDeps = {}): AgySelfMemoryOutput {
  try {
    const index = runSelfMemoryCli(["index"], deps).stdout.trimEnd();
    if (index === "") return {};
    return { injectSteps: [{ systemMessage: { systemMessage: index } }] };
  } catch {
    return {};
  }
}

if (import.meta.main) {
  // stdin は読まない値でも読み切る（Antigravity が書き込みで止まらないように）
  await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS).catch(() => null);
  process.stdout.write(`${JSON.stringify(run())}\n`);
  process.exitCode = 0;
}
