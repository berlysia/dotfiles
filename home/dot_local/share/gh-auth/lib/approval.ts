import {
  type Stats,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { runtimeDir } from "./platform.ts";
import type { AuthSource } from "./source.ts";

// The one-time approval value (spec K6). The PreToolUse hook
// `gh-approval-mark.ts` issues it and this module uses it up. Both sides keep
// their own copy of the shape below because they deploy to different trees;
// the tests check the two copies against each other.
//   value: 32 random bytes as 64 lowercase hex characters
//   file:  $XDG_RUNTIME_DIR/gh-auth/approvals/<value>, dir 700, file 600
//   body:  the issue time (ISO); valid for 10 minutes from it (not mtime)

export const APPROVAL_VALUE_RE = /^[0-9a-f]{64}$/;
export const APPROVAL_TTL_MS = 10 * 60 * 1000;

export function approvalsDir(
  env: NodeJS.ProcessEnv = process.env,
  platform?: NodeJS.Platform,
): string {
  return path.join(runtimeDir(env, platform), "approvals");
}

export type ConsumeResult =
  | { ok: true }
  | {
      ok: false;
      reason: "malformed" | "no-runtime-dir" | "unsafe" | "unknown" | "expired";
    };

function ownedWithMode(st: Stats, mode: number): boolean {
  const uid = process.getuid?.();
  return (uid === undefined || st.uid === uid) && (st.mode & 0o777) === mode;
}

// Uses the value up: only the caller that renames the file away first wins,
// so two wrappers racing on one value cannot both pass.
export function consumeApproval(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
  platform?: NodeJS.Platform,
): ConsumeResult {
  if (!APPROVAL_VALUE_RE.test(value)) return { ok: false, reason: "malformed" };
  let dir: string;
  try {
    dir = approvalsDir(env, platform);
  } catch {
    return { ok: false, reason: "no-runtime-dir" };
  }
  try {
    const d = lstatSync(dir);
    if (!d.isDirectory() || !ownedWithMode(d, 0o700)) {
      return { ok: false, reason: "unsafe" };
    }
  } catch {
    return { ok: false, reason: "unknown" };
  }
  const file = path.join(dir, value);
  try {
    const st = lstatSync(file);
    if (!st.isFile() || !ownedWithMode(st, 0o600)) {
      return { ok: false, reason: "unsafe" };
    }
  } catch {
    return { ok: false, reason: "unknown" };
  }
  const claimed = path.join(dir, `.used-${process.pid}-${value}`);
  try {
    renameSync(file, claimed);
  } catch {
    return { ok: false, reason: "unknown" };
  }
  let body = "";
  try {
    body = readFileSync(claimed, "utf8").trim();
  } catch {
    // an unreadable body counts as expired below
  } finally {
    rmSync(claimed, { force: true });
  }
  const issued = Date.parse(body);
  if (
    Number.isNaN(issued) ||
    issued > now.getTime() ||
    now.getTime() - issued > APPROVAL_TTL_MS
  ) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true };
}

// The line shown when an AI's call lacks a valid value.
export const APPROVAL_REQUIRED_TAG = "gh-auth: approval-required";

export function approvalRetryLine(
  args: readonly string[],
  requested?: AuthSource,
): string {
  const source = requested ? ` GH_AUTH_SOURCE=${requested}` : "";
  const quoted = args
    .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
    .join(" ");
  return `${APPROVAL_REQUIRED_TAG}: this gh call needs the user's approval; rerun it as \`GH_APPROVED=1${source} gh ${quoted}\` through Claude Code's Bash. The hook requires GH_APPROVED= and the word gh in the same command string; gh calls inside scripts or aliases do not trigger it`;
}
