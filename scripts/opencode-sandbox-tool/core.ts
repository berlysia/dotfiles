// Core of the `sandbox_run` tool for the offload agents. build.ts inlines this
// file into one self-contained plugin file, so it may import only `node:*`
// modules and must not use enums or other non-erasable syntax.
//
// The tool hands a subcommand to `offload-run` (the bubblewrap entrance under
// ~/.local/share/delegation). The plugin itself decides three things only:
// whether this agent may run the subcommand, whether the files that make up
// the sandbox are still the ones the containment check verified, and how a
// runaway child is stopped. Everything inside the sandbox is offload-run's.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

export const CHECK_SUBCOMMANDS = [
  "test",
  "typecheck",
  "lint",
  "fmt",
  "fmt-diff",
] as const;
export const READ_SUBCOMMANDS = [
  "grep",
  "rg",
  "sed",
  "cat",
  "ls",
  "find",
  "head",
  "tail",
  "wc",
] as const;

/** Only this agent (opencode.jsonc `worktree-edit`) may run the check subcommands. */
export const EDIT_AGENT = "worktree-edit";

/**
 * Larger than offload-run's own 120 s (`DEFAULT_LIMITS.timeMs`): offload-run
 * has to hit its limit first and clean up; this one only catches a hung child.
 */
export const PLUGIN_TIME_LIMIT_MS = 180_000;
export const KILL_GRACE_MS = 10_000;
/** offload-run cuts each stream at 8 MiB; the plugin allows 64 KiB more before it stops the child. */
export const STREAM_CAP_BYTES = 8 * 1024 * 1024 + 64 * 1024;
export const STDOUT_HEAD_BYTES = 32 * 1024;
export const STDERR_TAIL_BYTES = 16 * 1024;
export const MAX_ARGS = 64;
export const MAX_ARG_CHARS = 4096;
/** How long a closed child's pipes are waited for before they are dropped. */
const DRAIN_MS = 200;

export type SandboxOptions = {
  /** Environment to read HOME, XDG_DATA_HOME, PATH and LANG from. Default `process.env`. */
  env?: Record<string, string | undefined> | undefined;
  /** Directory holding offload-run.ts and its helpers. Default `<HOME>/.local/share/delegation`. */
  delegationDir?: string | undefined;
  /** Candidate for XDG_RUNTIME_DIR. Default `/run/user/<uid>`; `null` derives nothing. */
  runtimeDir?: string | null | undefined;
  uid?: number | undefined;
  timeoutMs?: number | undefined;
  graceMs?: number | undefined;
  streamCapBytes?: number | undefined;
  /** Tests only: told every chunk the child writes. */
  onOutput?: ((stream: "stdout" | "stderr", chunk: Buffer) => void) | undefined;
};

export type ToolContext = {
  agent?: string | undefined;
  signal?: AbortSignal | undefined;
};

export type StartDirectoryIdentity = {
  realpath: string;
  dev: number;
  ino: number;
};

/** Capture an absolute, non-symlinked directory for the plugin setup. */
export function captureStartDirectoryIdentity(
  directory: string,
): StartDirectoryIdentity | null {
  if (!isAbsolute(directory)) return null;
  try {
    const realpath = realpathSync(directory);
    if (realpath !== directory) return null;
    const st = lstatSync(directory);
    if (!st.isDirectory()) return null;
    return { realpath, dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/** Check that a setup directory still names the same ordinary directory. */
export function matchesStartDirectoryIdentity(
  directory: string,
  identity: StartDirectoryIdentity,
): boolean {
  if (!isAbsolute(directory)) return false;
  try {
    const realpath = realpathSync(directory);
    const st = lstatSync(directory);
    return (
      realpath === identity.realpath &&
      st.isDirectory() &&
      st.dev === identity.dev &&
      st.ino === identity.ino
    );
  } catch {
    return false;
  }
}

// ---- input ------------------------------------------------------------------

export type ParsedInput =
  | { ok: true; subcommand: string; args: string[] }
  | { ok: false; reason: string };

const isCheck = (s: string): boolean =>
  (CHECK_SUBCOMMANDS as readonly string[]).includes(s);
const isRead = (s: string): boolean =>
  (READ_SUBCOMMANDS as readonly string[]).includes(s);

export function parseInput(raw: unknown): ParsedInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "入力がオブジェクトでない" };
  }
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (key !== "subcommand" && key !== "args") {
      return { ok: false, reason: `知らない項目 ${key}` };
    }
  }
  const subcommand = o.subcommand;
  if (
    typeof subcommand !== "string" ||
    !(isCheck(subcommand) || isRead(subcommand))
  ) {
    return { ok: false, reason: "subcommand が許す値でない" };
  }
  const args = o.args === undefined ? [] : o.args;
  if (!Array.isArray(args) || args.length > MAX_ARGS) {
    return { ok: false, reason: `args は文字列 ${MAX_ARGS} 個までの配列` };
  }
  for (const a of args as unknown[]) {
    if (typeof a !== "string" || a.length > MAX_ARG_CHARS || a.includes("\0")) {
      return {
        ok: false,
        reason: `args の要素は ${MAX_ARG_CHARS} 文字までで NUL を含まない文字列`,
      };
    }
  }
  return { ok: true, subcommand, args: args as string[] };
}

// ---- result line --------------------------------------------------------------

export function formatResultLine(
  code: number,
  reason: string,
  notes: readonly string[] = [],
): string {
  return ["offload-run:", String(code), reason, ...notes].join(" ");
}

const RESULT_LINE = /^offload-run: \d+ \S+(?: \S+)*$/;

/** The last non-empty line of `text`, when it is an offload-run result line. */
export function lastResultLine(text: string): string | null {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const last = lines[lines.length - 1];
  return last !== undefined && RESULT_LINE.test(last) ? last : null;
}

function refusal(sentence: string): { content: string } {
  return { content: `${sentence}\n${formatResultLine(70, "rejected")}` };
}

// ---- verification -----------------------------------------------------------

type Env = Record<string, string | undefined>;

/** Same rule as delegation/store.ts `resolveDataDir`, then the offload record. */
export function resolveVerifiedPath(env: Env): string | null {
  const xdg = env.XDG_DATA_HOME;
  const base =
    xdg !== undefined && xdg.startsWith("/")
      ? xdg
      : env.HOME !== undefined && isAbsolute(env.HOME)
        ? join(env.HOME, ".local", "share")
        : null;
  if (base === null) return null;
  return join(base, "delegation-ledger", "offload", "verified.json");
}

/** Same rule as offload-run-core `findOnPath`: absolute PATH entries only, realpath of the file. */
export function findOnPath(name: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(":")) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

const HELPERS = [
  "offload-run.ts",
  "offload-run-core.ts",
  "exposure-rules.ts",
  "exposure-rules.json",
] as const;

function sha256Of(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

export type Verification =
  | { ok: true; bun: string; script: string }
  | { ok: false; reason: string };

/**
 * The five files outside the plugin that make up the sandbox must match the
 * hashes the containment check recorded. The plugin is not checked here: a
 * file read back after it was loaded says nothing about the code that runs.
 */
export function verifySandboxFiles(
  env: Env,
  delegationDir: string,
): Verification {
  const recordPath = resolveVerifiedPath(env);
  if (recordPath === null) {
    return { ok: false, reason: "確認済みの記録の場所を決められない" };
  }
  let targets: Map<string, string>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, "utf8"));
    const list = (parsed as { targets?: unknown }).targets;
    if (!Array.isArray(list)) throw new Error("targets");
    targets = new Map();
    for (const t of list as unknown[]) {
      const { path, sha256 } = t as { path?: unknown; sha256?: unknown };
      if (typeof path !== "string" || typeof sha256 !== "string") {
        throw new Error("target");
      }
      targets.set(path, sha256);
    }
  } catch {
    return { ok: false, reason: "確認済みの記録を読めない" };
  }
  const pathEnv = env.PATH ?? "";
  const bwrap = findOnPath("bwrap", pathEnv);
  if (bwrap === null) return { ok: false, reason: "PATH に bwrap が無い" };
  const expected = [...HELPERS.map((n) => join(delegationDir, n)), bwrap];
  for (const path of expected) {
    const recorded = targets.get(path);
    if (recorded === undefined) {
      return { ok: false, reason: `${path} が記録に無い` };
    }
    if (sha256Of(path) !== recorded) {
      return { ok: false, reason: `${path} が記録と違う` };
    }
  }
  const bun = findOnPath("bun", pathEnv);
  if (bun === null) return { ok: false, reason: "PATH に bun が無い" };
  return { ok: true, bun, script: join(delegationDir, "offload-run.ts") };
}

/**
 * `/run/user/<uid>` for `systemd-run --user`, only when it is the caller's own
 * private directory. Anything else is not handed on; offload-run then ends 70.
 */
export function deriveRuntimeDir(
  candidate: string | null,
  uid: number | undefined,
): string | null {
  if (candidate === null || uid === undefined) return null;
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (st.uid !== uid || (st.mode & 0o777) !== 0o700) return null;
    return candidate;
  } catch {
    return null;
  }
}

// ---- running the child --------------------------------------------------------

type StopCause = "timeout" | "output-cap" | "cancelled";

type ChildRun = {
  stdoutHead: Buffer;
  stdoutTotal: number;
  stderrTail: Buffer;
  stderrTotal: number;
  cause: StopCause | null;
  killed: boolean;
};

function runChild(p: {
  bun: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  graceMs: number;
  capBytes: number;
  signal: AbortSignal | undefined;
  onOutput: SandboxOptions["onOutput"];
}): Promise<ChildRun> {
  return new Promise((resolvePromise, reject) => {
    // No shell, and no execFile maxBuffer: that would stop the child on its
    // own, and the stop path below has to be the only one.
    const child = spawn(p.bun, p.argv, {
      cwd: p.cwd,
      env: p.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let stdoutTotal = 0;
    let stderrTotal = 0;
    let cause: StopCause | null = null;
    let killed = false;
    let exited = false;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const stop = (why: StopCause): void => {
      if (cause !== null || exited) return;
      cause = why;
      child.kill("SIGTERM");
      graceTimer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
      }, p.graceMs);
    };
    const timeoutTimer = setTimeout(() => stop("timeout"), p.timeoutMs);
    const onAbort = (): void => stop("cancelled");
    p.signal?.addEventListener("abort", onAbort, { once: true });

    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      clearTimeout(drainTimer);
      p.signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      resolvePromise({
        stdoutHead: head,
        stdoutTotal,
        stderrTail: tail,
        stderrTotal,
        cause,
        killed,
      });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutTotal += chunk.length;
      if (head.length < STDOUT_HEAD_BYTES) {
        head = Buffer.concat([head, chunk]).subarray(0, STDOUT_HEAD_BYTES);
      }
      p.onOutput?.("stdout", chunk);
      if (stdoutTotal > p.capBytes) stop("output-cap");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTotal += chunk.length;
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > STDERR_TAIL_BYTES) {
        tail = tail.subarray(tail.length - STDERR_TAIL_BYTES);
      }
      p.onOutput?.("stderr", chunk);
      if (stderrTotal > p.capBytes) stop("output-cap");
    });
    child.once("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      clearTimeout(drainTimer);
      p.signal?.removeEventListener("abort", onAbort);
      reject(e);
    });
    // 'close' waits for every holder of the pipes; a grandchild that outlives
    // the child must not hold the result back.
    child.once("exit", () => {
      exited = true;
      clearTimeout(graceTimer);
      drainTimer = setTimeout(settle, DRAIN_MS);
    });
    child.once("close", settle);
  });
}

const decode = (b: Buffer): string => b.toString("utf8");

function trimEnd(text: string): string {
  return text.replace(/\s+$/, "");
}

function composeContent(run: ChildRun): string {
  const parts: string[] = [];
  const out = trimEnd(decode(run.stdoutHead));
  if (out !== "") parts.push(out);
  if (run.stdoutTotal > run.stdoutHead.length) {
    parts.push(
      `（stdout は ${run.stdoutTotal} バイト。先頭 ${run.stdoutHead.length} バイトだけ返す）`,
    );
  }
  let errText = trimEnd(decode(run.stderrTail));
  const own = lastResultLine(errText);
  if (own !== null)
    errText = trimEnd(errText.slice(0, errText.lastIndexOf(own)));
  if (run.stderrTotal > run.stderrTail.length) {
    parts.push(
      `（stderr は ${run.stderrTotal} バイト。末尾 ${run.stderrTail.length} バイトだけ返す）`,
    );
  }
  if (errText !== "") parts.push(errText);
  if (run.killed) {
    parts.push(
      "sandbox_run: 子を SIGKILL で止めたので、作業ツリーの .offload-run-*.tmp と /tmp の一時 dir が残りうる",
    );
  }
  const notes = run.killed ? ["killed"] : [];
  let last: string;
  if (run.cause === "timeout" || run.cause === "output-cap") {
    last = formatResultLine(124, run.cause, notes);
  } else if (run.cause === "cancelled") {
    last = run.killed
      ? formatResultLine(124, "cancelled", notes)
      : (own ?? formatResultLine(70, "cancelled"));
  } else {
    last = own ?? formatResultLine(70, "rejected");
  }
  parts.push(last);
  return parts.join("\n");
}

// ---- the tool -----------------------------------------------------------------

export const TOOL_DESCRIPTION =
  "Run a command on a throwaway copy of the working tree inside a sandbox (bubblewrap): no network, an empty HOME and /tmp, and no .git directory. " +
  "Read subcommands (grep, rg, sed -n, cat, ls, find, head, tail, wc) work for every agent. " +
  "Check subcommands (test, typecheck, lint, fmt, fmt-diff) run the repository's own scripts and are only available to the editing agent; fmt writes back only formatting changes to files that the sandbox is allowed to change. " +
  "A test that needs git history, a populated HOME, /tmp contents or the network fails inside the sandbox; when a failure looks unrelated to your change, do not try to fix it, and report the test name and the last lines of the output. " +
  "lint may run only part of the repository's checks (the repository chooses which), so a passing lint does not replace the full lint that is run outside. " +
  "The last line of the result is `offload-run: <code> <reason>`: 0 pass, 1 the check failed, 64 usage, 65 no such script, 70 rejected, 71 edit denied, 124 timeout or output cap.";

export const TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    subcommand: {
      type: "string",
      enum: [...CHECK_SUBCOMMANDS, ...READ_SUBCOMMANDS],
      description: "Which offload-run subcommand to run",
    },
    args: {
      type: "array",
      items: { type: "string", maxLength: MAX_ARG_CHARS },
      maxItems: MAX_ARGS,
      description:
        "Arguments for a read subcommand (for example a pattern and paths). Check subcommands take none.",
    },
  },
  required: ["subcommand"],
  additionalProperties: false,
} as const;

/**
 * One call. `launchDir`/`identity` come from setup; they are re-checked here
 * because the directory could have been swapped since.
 */
export async function runSandboxTool(
  rawArgs: unknown,
  context: ToolContext,
  launchDir: string,
  identity: StartDirectoryIdentity,
  options: SandboxOptions = {},
): Promise<{ content: string }> {
  const parsed = parseInput(rawArgs);
  if (!parsed.ok) return refusal(`sandbox_run: ${parsed.reason}`);
  const { subcommand, args } = parsed;
  if (isCheck(subcommand) && context.agent !== EDIT_AGENT) {
    return refusal(
      `sandbox_run: ${subcommand} は agent ${context.agent ?? "(未定義)"} では使えない`,
    );
  }
  if (!matchesStartDirectoryIdentity(launchDir, identity)) {
    return refusal("sandbox_run: 起動した dir が変わっている");
  }
  if (context.signal?.aborted === true) {
    return { content: formatResultLine(70, "cancelled") };
  }
  const env = options.env ?? process.env;
  const home = env.HOME;
  const delegationDir =
    options.delegationDir ??
    (home !== undefined && isAbsolute(home)
      ? join(home, ".local", "share", "delegation")
      : null);
  if (delegationDir === null)
    return refusal("sandbox_run: HOME が絶対パスでない");
  const verified = verifySandboxFiles(env, delegationDir);
  if (!verified.ok) return refusal(`sandbox_run: ${verified.reason}`);

  const uid = options.uid ?? process.getuid?.();
  const runtimeDir = deriveRuntimeDir(
    options.runtimeDir === undefined
      ? uid === undefined
        ? null
        : `/run/user/${uid}`
      : options.runtimeDir,
    uid,
  );
  const childEnv: Record<string, string> = {};
  if (env.PATH !== undefined) childEnv.PATH = env.PATH;
  if (home !== undefined) childEnv.HOME = home;
  if (env.LANG !== undefined) childEnv.LANG = env.LANG;
  if (runtimeDir !== null) childEnv.XDG_RUNTIME_DIR = runtimeDir;

  let run: ChildRun;
  try {
    run = await runChild({
      bun: verified.bun,
      argv: [verified.script, subcommand, ...args],
      cwd: identity.realpath,
      env: childEnv,
      timeoutMs: options.timeoutMs ?? PLUGIN_TIME_LIMIT_MS,
      graceMs: options.graceMs ?? KILL_GRACE_MS,
      capBytes: options.streamCapBytes ?? STREAM_CAP_BYTES,
      signal: context.signal,
      onOutput: options.onOutput,
    });
  } catch {
    return refusal("sandbox_run: offload-run を起動できない");
  }
  return { content: composeContent(run) };
}
