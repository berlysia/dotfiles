import { spawnSync } from "node:child_process";

// git execution layer for lib/claude-worktree.ts.
// Hardening is copied from lib/run-git.ts (env allow-list,
// fsmonitor / hooksPath / gpgsign off) on purpose instead of imported: that
// runner has a 5 s timeout and discards stderr, which does not fit writes.

export type GitKind = "read" | "branch" | "update-ref" | "add" | "remove";
export type GitResult =
  | { ok: true; stdout: string }
  | { ok: false; status: number | null; stderr: string; timedOut: boolean };
export type GitRunner = (
  args: readonly string[],
  opts: { cwd: string; kind: GitKind; timeoutMs: number; indexFile?: string },
) => GitResult;
// The time rules of dependency preparation inside the WorktreeCreate hook (ADR-0033 K5). Overridable in tests so
// that a short deadline can be exercised for real.
export type PrepTiming = {
  // The hook's timeout in .settings.hooks.json.tmpl.
  budgetMs: number;
  // The most the install gets, and how much of the hook's budget stays free after it.
  installCapSec: number;
  installReserveMs: number;
  // Below this the CLI is called with --no-install.
  minInstallSec: number;
  // The CLI as a whole stops this long before the hook's budget; below minCliMs it is not run.
  cliReserveMs: number;
  minCliMs: number;
};

export const PREP_TIMING: PrepTiming = {
  budgetMs: 240_000,
  installCapSec: 150,
  installReserveMs: 40_000,
  minInstallSec: 30,
  cliReserveMs: 10_000,
  minCliMs: 10_000,
};

export type Deps = {
  runGit: GitRunner;
  now: () => number;
  sleep?: (ms: number) => void;
  // Optional seams. Production leaves them out; existing fakes keep working without them.
  timing?: Partial<PrepTiming>;
  // The text of /proc/self/mountinfo; throws when it cannot be read.
  readMountinfo?: () => string;
};

// Must stay below the hook timeout (240 s in .settings.hooks.json.tmpl).
export const DEADLINE_MS = 200_000;

export const KIND_LIMIT_MS: Record<GitKind, number> = {
  read: 10_000,
  branch: 10_000,
  "update-ref": 10_000,
  add: 120_000,
  remove: 120_000,
};

const ENV_ALLOW = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER"] as const;

export function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOW) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // GIT_DIR / GIT_WORK_TREE / GIT_CONFIG_* / GIT_SSH_COMMAND are not on the
  // allow-list, so they never reach git.
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

// The repository's own .git/config may name programs git would start.
export const HARDENING_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
] as const;

export const defaultRunGit: GitRunner = (
  args,
  { cwd, timeoutMs, indexFile },
) => {
  const result = spawnSync("git", [...HARDENING_ARGS, ...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...gitEnv(),
      ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      status: null,
      stderr: result.error.message,
      timedOut: code === "ETIMEDOUT",
    };
  }
  // A signal means git did not finish on its own, so the outcome is unknown.
  if (result.signal) {
    return {
      ok: false,
      status: null,
      stderr: `git terminated by ${result.signal}`,
      timedOut: true,
    };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      status: result.status,
      stderr: result.stderr,
      timedOut: false,
    };
  }
  // Strip exactly one trailing newline: -z output has none, and a path that
  // itself ends in a newline must keep it so callers can reject it.
  const stdout = result.stdout.endsWith("\n")
    ? result.stdout.slice(0, -1)
    : result.stdout;
  return { ok: true, stdout };
};

export type ProcessOutcome = {
  status: number | null;
  signal: string | null;
  // stdout and stderr in the order they were written.
  output: string;
  timedOut: boolean;
  // Set when the process could not be started or its output could not be collected.
  failure: string | null;
};

// Runs a program as the leader of its own process group, with stderr merged into stdout, and stops it with SIGKILL
// at the deadline. Not `timeout(1)`: that may not exist, and it leaves a child that ignores TERM behind. The group is
// killed too (a negative pid), so what the program started goes with it. The merge is `exec ... 2>&1` in a shell that
// becomes the program, so the pid stays the group's leader.
export function runInOwnGroup(
  file: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): ProcessOutcome {
  // `detached` makes the child a session and group leader (setsid). Node and Bun both honour it for spawnSync, but
  // @types/node lists it for spawn only, so the options go in through a variable.
  const options = {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeoutMs,
    killSignal: "SIGKILL" as const,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8" as const,
    detached: true,
    stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
  };
  const result = spawnSync(
    "/bin/sh",
    ["-c", 'exec "$0" "$@" 2>&1', file, ...args],
    options,
  );
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = code === "ETIMEDOUT";
  if ((timedOut || code === "ENOBUFS") && result.pid) {
    try {
      process.kill(-result.pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  }
  return {
    status: result.status,
    signal: result.signal,
    output: result.stdout ?? "",
    timedOut,
    failure: result.error && !timedOut ? result.error.message : null,
  };
}

export function defaultDeps(): Deps {
  return { runGit: defaultRunGit, now: Date.now, sleep: sleepSync };
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// One call to create / remove / cleanup owns one deadline. Every git call goes
// through the function returned here, so the budget is shared.
export function createGit(
  deps: Deps,
  startedAt: number,
): (
  args: readonly string[],
  kind: GitKind,
  cwd: string,
  indexFile?: string,
) => GitResult {
  return (args, kind, cwd, indexFile) => {
    const remaining = DEADLINE_MS - (deps.now() - startedAt);
    if (remaining <= 0) {
      return {
        ok: false,
        status: null,
        stderr: "deadline exceeded before running git",
        timedOut: true,
      };
    }
    return deps.runGit(args, {
      cwd,
      kind,
      timeoutMs: Math.min(KIND_LIMIT_MS[kind], remaining),
      ...(indexFile === undefined ? {} : { indexFile }),
    });
  };
}

// C0 controls except "\n", plus DEL. C1 and U+2028/2029 are accepted (ADR).
// Apply at the boundary where text reaches stderr.
export function stripControlChars(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
}
