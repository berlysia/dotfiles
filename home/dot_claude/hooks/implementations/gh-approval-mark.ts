#!/usr/bin/env -S bun run --silent

/**
 * Issues the one-time approval value for the gh wrapper (gh-auth spec K6).
 *
 * When a Bash command sets `GH_APPROVED=` and runs gh, this hook always asks
 * the user, whatever the permission rules or mode say, and rewrites every
 * `GH_APPROVED=<anything>` in the command to one freshly issued value. The
 * wrapper (~/.local/share/gh-auth/lib/approval.ts) accepts that value once.
 * Plain text that mentions the variable without assigning it, or a command
 * without gh, is left alone.
 *
 * The value's shape is duplicated in approval.ts on purpose: the two files
 * deploy to different trees and neither imports the other. The tests check
 * both copies against each other.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const APPROVAL_VALUE_RE = /^[0-9a-f]{64}$/;

const ASSIGN_RE = /GH_APPROVED=("[^"]*"|'[^']*'|[^\s;&|()<>`'"]*)/g;
const GH_WORD_RE = /(^|[\s;&|()`'"=/])gh(?=$|[\s;&|()`'"])/;
const HOST_PLATFORM = process.platform;

// Kept independent of gh-auth: this hook is deployed to a different tree.
function runtimeDir(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  if (platform === "linux")
    return env.XDG_RUNTIME_DIR
      ? path.join(env.XDG_RUNTIME_DIR, "gh-auth")
      : null;
  if (platform === "darwin")
    return env.HOME ? path.join(env.HOME, ".cache", "gh-auth", "run") : null;
  return null;
}

export function needsApproval(command: string): boolean {
  return /GH_APPROVED=/.test(command) && GH_WORD_RE.test(command);
}

export function rewriteCommand(command: string, value: string): string {
  return command.replace(ASSIGN_RE, `GH_APPROVED=${value}`);
}

// Writes the value file and returns the value, or null when it cannot be
// issued (no runtime dir, or the dir is not ours).
export function issueApproval(
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
  platform: NodeJS.Platform = HOST_PLATFORM,
): string | null {
  const run = runtimeDir(env, platform);
  if (!run) return null;
  const dir = path.join(run, "approvals");
  try {
    mkdirSync(run, { recursive: true, mode: 0o700 });
    const runtime = lstatSync(run);
    const uid = process.getuid?.();
    if (
      !runtime.isDirectory() ||
      (runtime.mode & 0o777) !== 0o700 ||
      (uid !== undefined && runtime.uid !== uid)
    )
      return null;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return null;
    chmodSync(dir, 0o700);
    const value = randomBytes(32).toString("hex");
    writeFileSync(path.join(dir, value), `${now.toISOString()}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    return value;
  } catch {
    return null;
  }
}

const REASON =
  "gh-auth: this gh call carries GH_APPROVED and needs your approval (the value is valid once, for 10 minutes)";

export type HookOutput = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "ask";
    permissionDecisionReason: string;
    updatedInput?: Record<string, unknown>;
  };
};

export function decide(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
  platform: NodeJS.Platform = HOST_PLATFORM,
): HookOutput | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  if (record.tool_name !== "Bash") return null;
  const toolInput = record.tool_input;
  if (typeof toolInput !== "object" || toolInput === null) return null;
  const command = (toolInput as Record<string, unknown>).command;
  if (typeof command !== "string" || !needsApproval(command)) return null;
  const value = issueApproval(env, now, platform);
  const location =
    platform === "linux"
      ? "XDG_RUNTIME_DIR/gh-auth"
      : platform === "darwin"
        ? "HOME/.cache/gh-auth/run"
        : `unsupported OS: ${platform}`;
  const out: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: value
        ? REASON
        : `${REASON}; no value could be issued (${location}), so the wrapper will refuse it`,
    },
  };
  if (value) {
    out.hookSpecificOutput.updatedInput = {
      ...(toolInput as Record<string, unknown>),
      command: rewriteCommand(command, value),
    };
  }
  return out;
}

if (import.meta.main) {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let input: unknown = null;
  try {
    input = JSON.parse(raw);
  } catch {
    input = null;
  }
  const out = decide(input);
  if (out) process.stdout.write(JSON.stringify(out));
}
