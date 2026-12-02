#!/usr/bin/env -S bun run --silent

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { getHomeDir } from "../lib/path-utils.ts";
import { type DispatchResult, dispatch } from "../lib/pretool-advisory.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";

/**
 * PreToolUse hook for every tool: runs the fail-open hooks listed in
 * lib/pretool-advisory.ts in this one process and prints their merged output.
 * Registered without run-guard.sh, like each of those hooks was: a failure
 * here must never block work, so anything unexpected prints nothing and
 * exits 0. Only a sub-hook's own blocking error exits 2.
 */

const MAX_STDIN_BYTES = 1024 * 1024;
const WATCHDOG_MS = 2000;
const TRACE_MAX_BYTES = 10_000_000;

/**
 * hook-timing sees this process as one hook, so the time of each sub-hook is
 * appended to pretool-advisory.jsonl next to hook-timing.jsonl. Best-effort:
 * a failed write changes nothing else.
 */
function recordTrace(raw: string, trace: DispatchResult["trace"]): void {
  try {
    if (trace.length === 0) return;
    const dir =
      process.env["CLAUDE_LOGS_DIR"] || join(getHomeDir(), ".claude", "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "pretool-advisory.jsonl");
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      // ids stay null
    }
    const id = (key: string) =>
      typeof parsed[key] === "string"
        ? (parsed[key] as string).slice(0, 64)
        : null;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      session_id: id("session_id"),
      tool_name: id("tool_name"),
      tool_use_id: id("tool_use_id"),
      hooks: trace.map((t) => ({
        name: t.name,
        outcome: t.outcome,
        ms: Math.round(t.ms),
      })),
    });
    appendFileSync(path, `${line}\n`, { mode: 0o600 });
    if (statSync(path).size > TRACE_MAX_BYTES) renameSync(path, `${path}.1`);
  } catch {
    // diagnostics only
  }
}

if (import.meta.main) {
  // A sub-hook or library that writes to stdout would corrupt the merged
  // JSON, so stdout is diverted to stderr until the result is printed.
  const writeStdout = process.stdout.write.bind(process.stdout);
  const writeStderr = process.stderr.write.bind(process.stderr);
  const divert = ((chunk: unknown, ...rest: unknown[]) =>
    writeStderr(
      chunk as string,
      ...(rest as [BufferEncoding]),
    )) as typeof process.stdout.write;
  process.stdout.write = divert;
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  let exitCode = 0;
  try {
    const raw = await readStdinLimited(MAX_STDIN_BYTES, WATCHDOG_MS);
    if (raw !== null) {
      const result = await dispatch(raw);
      recordTrace(raw, result.trace);
      if (result.stderr !== "") writeStderr(`${result.stderr}\n`);
      if (result.stdout !== "") writeStdout(result.stdout);
      exitCode = result.exitCode;
    }
  } catch {
    // print nothing and let the call through
  }
  process.exitCode = exitCode;
}
