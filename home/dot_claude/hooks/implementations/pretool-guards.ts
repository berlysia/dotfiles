#!/usr/bin/env -S bun run --silent

import { runGuards } from "../lib/pretool-guards.ts";

/**
 * PreToolUse entry for the fail-closed guards (see lib/pretool-guards.ts).
 * Started only through run-guard.sh, with the guard files as arguments:
 *   run-guard.sh pretool-guards.ts <guard.ts>...
 * Exits 0 or 2 only; anything unexpected blocks the call.
 */

if (import.meta.main) {
  // A guard or library that writes to stdout would corrupt the merged JSON,
  // so stdout goes to stderr until the result is printed.
  const writeStdout = process.stdout.write.bind(process.stdout);
  const writeStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
    writeStderr(
      chunk as string,
      ...(rest as [BufferEncoding]),
    )) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  let exitCode: 0 | 2 = 2;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const result = await runGuards(raw, process.argv.slice(2));
    if (result.stderr !== "") writeStderr(`${result.stderr}\n`);
    if (result.stdout !== "") writeStdout(result.stdout);
    exitCode = result.exitCode;
  } catch (error) {
    writeStderr(
      `pretool-guards: ${error instanceof Error ? error.message : String(error)}; blocking this tool call.\n`,
    );
  }
  process.exitCode = exitCode;
}
