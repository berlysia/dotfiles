/**
 * offload-run: run a project's check scripts, or a read-only command, on a
 * throwaway copy of the git work tree. This file is the entrance (arguments,
 * git, processes, files); the decisions live in offload-run-core.ts.
 *
 * It is not on PATH. The only intended caller is the OpenCode `sandbox_run`
 * tool, which starts it by absolute path.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  constants as fsc,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { loadExposureRules } from "./exposure-rules.ts";
import {
  DEFAULT_ETC_ITEMS,
  DEFAULT_LIMITS,
  DEFAULT_SLOTS,
  buildBwrapArgs,
  buildLauncherArgv,
  buildWriteBackBwrapArgs,
  copyWorktree,
  decideFmtResult,
  decideOutcome,
  diffSnapshots,
  execEnvDirs,
  findHostOverlap,
  findOnPath,
  findProtectedPaths,
  formatResultLine,
  installDirOf,
  looksBinary,
  parseGitFileList,
  parseOffloadRunArgs,
  parseSandboxStatus,
  pickLang,
  pickStopReason,
  planCheckRun,
  planWriteBack,
  runPreflight,
  selectCopyPaths,
  snapshotTree,
  tmpfsOptions,
  wrapInMemoryScope,
  type CheckCommand,
  type CheckPlan,
  type ExitNote,
  type ExitReason,
  type ParsedArgs,
  type PreflightResult,
  type ReadCommand,
  type SandboxLimits,
  type SkippedPath,
  type StopEvent,
  type StopReason,
  type ToolName,
  type ToolResolver,
  type TreeChange,
  type TreeSnapshot,
  type WriteBackJob,
  type WriteOp,
} from "./offload-run-core.ts";

type Env = Record<string, string | undefined>;

const LOCKFILE_NAMES = [
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
];

function withoutGitVars(env: Env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith("GIT_")) out[k] = v;
  }
  return out;
}

/** The realpath of the git toplevel of `cwd`, or null outside a work tree. */
export function gitToplevel(cwd: string, env: Env): string | null {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    env: withoutGitVars(env),
    encoding: "utf8",
    timeout: 5000,
  });
  if (r.status !== 0) return null;
  try {
    return realpathSync(r.stdout.trim());
  } catch {
    return null;
  }
}

/** Tracked and untracked-but-not-ignored paths of the work tree. */
export function listWorktreeFiles(root: string, env: Env): string[] | null {
  const r = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      env: withoutGitVars(env),
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  return r.status === 0 ? parseGitFileList(r.stdout) : null;
}

/**
 * Resolve a tool to the realpath of its executable: `mise which` when mise
 * can answer, else the first executable file on PATH. A shell function or a
 * shim name never gets here, because both are looked up as files.
 */
export function makeToolResolver(cwd: string, env: Env): ToolResolver {
  const cache = new Map<ToolName, string | null>();
  return (tool) => {
    const known = cache.get(tool);
    if (known !== undefined) return known;
    let found: string | null = null;
    const mise = spawnSync("mise", ["which", tool], {
      cwd,
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 5000,
    });
    const answer = mise.status === 0 ? mise.stdout.trim() : "";
    if (isAbsolute(answer)) {
      try {
        found = realpathSync(answer);
      } catch {
        found = null;
      }
    }
    found ??= findOnPath(tool, env.PATH ?? "");
    cache.set(tool, found);
    return found;
  };
}

export type Failure = {
  ok: false;
  code: number;
  reason: ExitReason;
  message: string;
};

export type Prepared = {
  ok: true;
  root: string;
  parsed: Extract<ParsedArgs, { ok: true }>;
  /** Present for check subcommands. */
  plan: Extract<CheckPlan, { ok: true }> | null;
  preflight: Extract<PreflightResult, { ok: true }>;
  /** Host directory holding the copy (mode 0700); the caller removes it. */
  copyDir: string;
  copyStats: { files: number; symlinks: number; bytes: number };
};

/** Host directory for the copy and the mount points: the caller's TMPDIR when absolute. */
function hostTmpDir(env: Env): string {
  return env.TMPDIR !== undefined && isAbsolute(env.TMPDIR)
    ? env.TMPDIR
    : tmpdir();
}

const fail = (code: number, reason: ExitReason, message: string): Failure => ({
  ok: false,
  code,
  reason,
  message,
});

function readPackageJson(root: string): { value: unknown } | Failure {
  try {
    return {
      value: JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
    };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { value: null };
    return fail(70, "rejected", "package.json を読めない");
  }
}

/**
 * Everything that happens before a sandbox is started: parse, find the tree,
 * resolve the runtime, run the preflight and make the host-side copy. The
 * sandbox launcher takes a Prepared value; on a Failure nothing is left behind.
 */
export function prepareRun(
  argv: readonly string[],
  cwd: string,
  env: Env,
  mountinfo: string | null,
): Prepared | Failure {
  const parsed = parseOffloadRunArgs(argv);
  if (!parsed.ok) return fail(parsed.code, "usage", parsed.reason);
  const root = gitToplevel(cwd, env);
  if (root === null) {
    return fail(70, "rejected", "git の作業ツリーの中ではない");
  }
  const resolve = makeToolResolver(root, env);

  let plan: Prepared["plan"] = null;
  if (parsed.kind === "check") {
    const pkg = readPackageJson(root);
    if ("ok" in pkg) return pkg;
    const lockfiles = readdirSync(root).filter((n) =>
      LOCKFILE_NAMES.includes(n),
    );
    const checked = planCheckRun(
      parsed.command as CheckCommand,
      pkg.value,
      lockfiles,
      resolve,
    );
    if (!checked.ok) {
      return fail(
        checked.code,
        checked.code === 65 ? "no-script" : "rejected",
        checked.reason,
      );
    }
    plan = checked;
  }

  const preflight = runPreflight({
    root,
    kind: parsed.kind,
    mountinfo,
    rules: loadExposureRules(),
    execDirs: plan === null ? [] : execEnvDirs(plan.tools),
  });
  if (!preflight.ok) return fail(preflight.code, "rejected", preflight.reason);

  const listed = listWorktreeFiles(root, env);
  if (listed === null) {
    return fail(70, "rejected", "git ls-files に失敗した");
  }
  const copyDir = realpathSync(
    mkdtempSync(join(hostTmpDir(env), "offload-run-")),
  );
  const copied = copyWorktree(root, copyDir, selectCopyPaths(listed));
  if (!copied.ok) {
    rmSync(copyDir, { recursive: true, force: true });
    return fail(copied.code, "rejected", copied.reason);
  }
  return {
    ok: true,
    root,
    parsed,
    plan,
    preflight,
    copyDir,
    copyStats: {
      files: copied.files,
      symlinks: copied.symlinks,
      bytes: copied.bytes,
    },
  };
}

// ---- the sandbox -------------------------------------------------------------

const HELPERS = [
  "bwrap",
  "unshare",
  "setpriv",
  "flock",
  "systemd-run",
] as const;
type HelperName = (typeof HELPERS)[number];

/** Exit code `flock -n` uses here for "the lock is taken". */
const FLOCK_BUSY = 211;

export type RunOptions = {
  argv: readonly string[];
  cwd: string;
  env: Env;
  mountinfo: string | null;
  out: (chunk: Buffer) => void;
  err: (chunk: Buffer | string) => void;
  limits?: Partial<SandboxLimits>;
  slots?: number;
  /** Directory of the per-user lock files; default under XDG_STATE_HOME. */
  stateDir?: string;
  /** Executables to use in place of the ones found on PATH (tests). */
  exes?: Partial<Record<HelperName, string>>;
  /** Aborts the run (the process got a signal): the sandbox is killed and the result is 70. */
  abort?: AbortSignal;
  /** Test hooks. Not reachable from the command line. */
  inject?: {
    /** Run this command in the sandbox instead of the one chosen from the arguments. */
    command?: readonly string[];
    /** Wait this long after the first reason to stop before killing. */
    killDelayMs?: number;
    /** The time stamp of a stop reason; same stamps make `timeout` win. */
    eventClock?: (reason: StopReason) => number;
    /** fmt: runs after the sandbox is gone and before the write-back, with the real tree's root. */
    beforeWriteBack?: (root: string) => void;
    /** fmt: the write-back swaps the parent of each path for a symlink to `linkTo` after its check. */
    swapAfterParentCheck?: { path: string; linkTo: string }[];
  };
};

function stateDirOf(env: Env): string | null {
  const home = env.HOME ?? homedir();
  const base =
    env.XDG_STATE_HOME !== undefined && isAbsolute(env.XDG_STATE_HOME)
      ? env.XDG_STATE_HOME
      : isAbsolute(home)
        ? join(home, ".local", "state")
        : null;
  return base === null ? null : join(base, "offload-run");
}

type Slot = { release: () => Promise<void> };

/**
 * Take one of `count` per-user slots with `flock -n`, without waiting. The
 * lock is held by a helper process that ends when we close its stdin, so it
 * is also released if this process dies. null when every slot is taken.
 */
async function acquireSlot(
  flock: string,
  dir: string,
  count: number,
): Promise<Slot | null | "error"> {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return "error";
  }
  for (let i = 0; i < count; i++) {
    const holder = spawn(
      flock,
      [
        "-n",
        "-E",
        String(FLOCK_BUSY),
        join(dir, `slot-${i}.lock`),
        "/usr/bin/sh",
        "-c",
        "printf L; read _",
      ],
      { stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin" } },
    );
    const closed = new Promise<number | null>((resolve) =>
      holder.once("close", (code) => resolve(code)),
    );
    const answer = await Promise.race([
      new Promise<"held">((resolve) =>
        holder.stdout?.once("data", () => resolve("held")),
      ),
      closed,
    ]);
    if (answer === "held") {
      return {
        release: async () => {
          holder.stdin?.end();
          await closed;
        },
      };
    }
    if (answer !== FLOCK_BUSY) return "error";
  }
  return null;
}

/** Read-run executable: /usr/bin first, else the one on PATH (shown as a single file). */
function resolveReadExe(
  command: string,
  pathEnv: string,
): { exe: string; extraPath: string | null } | null {
  const usr = `/usr/bin/${command}`;
  if (existsSync(usr)) return { exe: usr, extraPath: null };
  const found = findOnPath(command, pathEnv);
  if (found === null) return null;
  return { exe: found, extraPath: found.startsWith("/usr/") ? null : found };
}

function topLinksOfHost(): Record<string, string> {
  const links: Record<string, string> = {};
  for (const name of ["bin", "lib", "lib64", "sbin"]) {
    try {
      if (lstatSync(`/${name}`).isSymbolicLink()) {
        links[name] = readlinkSync(`/${name}`);
      }
    } catch {
      // absent on this host
    }
  }
  return links;
}

type Supervised = {
  launcherExit: number | null;
  /** The signal that ended the launcher process, if it died of one. */
  launcherSignal: string | null;
  statusText: string;
  stop: StopReason | null;
  stdoutCut: boolean;
  stderrCut: boolean;
};

/**
 * The environment of the launch chain, whose first process is systemd-run: it
 * needs these two variables to reach the user's systemd manager. They stay out
 * of the sandbox because bwrap starts with --clearenv.
 */
function systemdRunEnv(env: Env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

/** Start the launcher, stream its output within the caps, stop it on a limit. */
function supervise(
  exe: string,
  args: readonly string[],
  limits: SandboxLimits,
  opts: RunOptions,
): Promise<Supervised> {
  const child: ChildProcess = spawn(exe, args, {
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    detached: true,
    cwd: "/",
    env: systemdRunEnv(opts.env),
  });
  const events: StopEvent[] = [];
  const clock = opts.inject?.eventClock ?? (() => performance.now());
  let killTimer: NodeJS.Timeout | undefined;
  const killGroup = (): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  };
  const requestStop = (reason: StopReason): void => {
    events.push({ reason, at: clock(reason) });
    if (killTimer !== undefined) return;
    killTimer = setTimeout(killGroup, opts.inject?.killDelayMs ?? 0);
  };
  const timeoutTimer = setTimeout(() => requestStop("timeout"), limits.timeMs);
  opts.abort?.addEventListener("abort", killGroup, { once: true });
  if (opts.abort?.aborted === true) killGroup();

  const cut = { stdout: false, stderr: false };
  const sent = { stdout: 0, stderr: 0 };
  const feed = (
    which: "stdout" | "stderr",
    cap: number,
    sink: (chunk: Buffer) => void,
    chunk: Buffer,
  ): void => {
    if (cut[which]) return;
    const room = cap - sent[which];
    if (chunk.length <= room) {
      sent[which] += chunk.length;
      sink(chunk);
      return;
    }
    if (room > 0) sink(chunk.subarray(0, room));
    sent[which] = cap;
    cut[which] = true;
    requestStop("output-cap");
  };
  child.stdout?.on("data", (c: Buffer) =>
    feed("stdout", limits.stdoutBytes, opts.out, c),
  );
  child.stderr?.on("data", (c: Buffer) =>
    feed("stderr", limits.stderrBytes, opts.err, c),
  );
  let statusText = "";
  child.stdio[3]?.on("data", (c: Buffer) => {
    statusText += c.toString("utf8");
  });

  return new Promise((resolve) => {
    let exitCode: number | null = null;
    child.once("error", () => {
      clearTimeout(timeoutTimer);
      resolve({
        launcherExit: null,
        launcherSignal: null,
        statusText,
        stop: null,
        stdoutCut: false,
        stderrCut: false,
      });
    });
    child.once("close", (code, signal) => {
      exitCode = code;
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      // Whatever is left of the sandbox goes with its namespace.
      killGroup();
      resolve({
        launcherExit: exitCode,
        launcherSignal: signal,
        statusText,
        stop: pickStopReason(events),
        stdoutCut: cut.stdout,
        stderrCut: cut.stderr,
      });
    });
  });
}

// ---- fmt: reading the result, the diff, the write-back ------------------------

type FmtResult = {
  code: number;
  reason: ExitReason;
  messages: string[];
};

const LIST_LIMIT = 20;

function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, LIST_LIMIT).join(", ");
  return paths.length > LIST_LIMIT
    ? `${shown} ほか ${paths.length - LIST_LIMIT} 件`
    : shown;
}

function skippedMessages(skipped: readonly SkippedPath[]): string[] {
  return skipped
    .slice(0, LIST_LIMIT)
    .map((s) => `書き戻さなかった: ${s.path}（${s.reason}）`);
}

function sampleOf(path: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
    const buf = Buffer.alloc(8000);
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** One unified diff per change; what a diff cannot show is returned as skipped. */
function renderDiff(
  changes: readonly TreeChange[],
  before: TreeSnapshot,
  copyDir: string,
  outDir: string,
  diffExe: string,
): { text: Buffer[]; skipped: SkippedPath[]; failed: string | null } {
  const text: Buffer[] = [];
  const skipped: SkippedPath[] = [];
  for (const c of changes) {
    if (c.kind === "unsupported") {
      skipped.push({ path: c.path, reason: c.reason });
      continue;
    }
    const was = before.get(c.path);
    if (c.kind === "deleted" && was?.kind !== "file") {
      skipped.push({ path: c.path, reason: "symlink の削除は差分に表せない" });
      continue;
    }
    const oldFile = c.kind === "created" ? null : join(copyDir, c.path);
    const newFile = c.kind === "deleted" ? null : join(outDir, c.path);
    const samples = [oldFile, newFile].map((f) =>
      f === null ? Buffer.alloc(0) : sampleOf(f),
    );
    if (samples.some((x) => x === null)) {
      return { text, skipped, failed: `読めなかった: ${c.path}` };
    }
    if (samples.some((x) => x !== null && looksBinary(x))) {
      skipped.push({ path: c.path, reason: "バイナリは差分に表せない" });
      continue;
    }
    const r = spawnSync(
      diffExe,
      [
        "-u",
        "--label",
        oldFile === null ? "/dev/null" : `a/${c.path}`,
        "--label",
        newFile === null ? "/dev/null" : `b/${c.path}`,
        oldFile ?? "/dev/null",
        newFile ?? "/dev/null",
      ],
      { env: { PATH: "/usr/bin:/bin" }, maxBuffer: 1024 * 1024 * 1024 },
    );
    if (r.status !== 0 && r.status !== 1) {
      return { text, skipped, failed: `diff に失敗した: ${c.path}` };
    }
    text.push(r.stdout);
  }
  return { text, skipped, failed: null };
}

type WriteBackOutcome =
  | { ok: true; written: string[]; skipped: SkippedPath[] }
  | { ok: false; reason: string };

/**
 * Write the operations into the real tree from inside a second bwrap that
 * shows only that tree (read-write, protected paths read-only), a copy of the
 * two modules and the after state. The only code run there is writeBackMain.
 */
async function runWriteBack(input: {
  root: string;
  outDir: string;
  ops: WriteOp[];
  bwrap: string;
  stageParent: string;
  swap?: { path: string; linkTo: string }[] | undefined;
}): Promise<WriteBackOutcome> {
  const modDir = realpathSync(
    mkdtempSync(join(input.stageParent, "offload-run-mod-")),
  );
  try {
    for (const f of ["offload-run-core.ts", "exposure-rules.ts"]) {
      copyFileSync(join(import.meta.dirname, f), join(modDir, f));
    }
    const runtime = realpathSync(process.execPath);
    const isBun = basename(runtime).startsWith("bun");
    const code =
      'import { writeBackMain } from "/mod/offload-run-core.ts"; await writeBackMain();';
    const args = buildWriteBackBwrapArgs({
      root: input.root,
      outDir: input.outDir,
      protectedPaths: findProtectedPaths(input.root),
      runtimeDir: installDirOf(runtime),
      moduleDir: modDir,
      topLinks: topLinksOfHost(),
      command: [
        runtime,
        ...(isBun ? ["-e", code] : ["--input-type=module", "-e", code]),
      ],
    });
    const job: WriteBackJob = {
      root: input.root,
      outDir: "/out",
      ops: input.ops,
      ...(input.swap !== undefined ? { swap: input.swap } : {}),
    };
    const r = spawnSync(input.bwrap, args, {
      input: JSON.stringify(job),
      env: { PATH: "/usr/bin:/bin" },
      cwd: "/",
      timeout: WRITE_BACK_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
    });
    const lines = (r.stdout ?? "").trim().split("\n");
    try {
      const parsed = JSON.parse(lines[lines.length - 1] ?? "") as {
        written: string[];
        skipped: SkippedPath[];
      };
      if (r.status === 0 && Array.isArray(parsed.written)) {
        return { ok: true, written: parsed.written, skipped: parsed.skipped };
      }
    } catch {
      // fall through to the failure below
    }
    const tail = (r.stderr ?? "").trim().split("\n").slice(-2).join(" | ");
    return {
      ok: false,
      reason: `書き戻しの sandbox が結果を返さなかった（終了 ${r.status ?? r.signal}）${tail === "" ? "" : `: ${tail}`}`,
    };
  } finally {
    rmSync(modDir, { recursive: true, force: true });
  }
}

const WRITE_BACK_TIMEOUT_MS = 120_000;

/**
 * After a successful fmt / fmt-diff run: read the after state, find what
 * changed against the copy, then 71 (edit-deny), the diff, or the write-back.
 */
async function finishFmt(input: {
  command: "fmt" | "fmt-diff";
  root: string;
  copyDir: string;
  outDir: string;
  before: TreeSnapshot;
  limits: SandboxLimits;
  opts: RunOptions;
  exes: Record<HelperName, string>;
}): Promise<FmtResult> {
  const { opts } = input;
  const rejected = (message: string): FmtResult => ({
    code: 70,
    reason: "rejected",
    messages: [message],
  });
  const after = snapshotTree(input.outDir);
  if (!after.ok) return rejected(`結果を読めない: ${after.reason}`);
  const changes = diffSnapshots(input.before, after.entries);
  const plan = planWriteBack(changes);
  if (plan.editDenied.length > 0) {
    const r = decideFmtResult(plan);
    return {
      ...r,
      reason: r.reason,
      messages: [
        `editDeny に当たるパスが変わったので何も書き戻さない: ${listPaths(plan.editDenied)}`,
      ],
    };
  }

  if (input.command === "fmt-diff") {
    const diffExe = findOnPath("diff", "/usr/bin:/bin");
    if (diffExe === null) return rejected("diff が見つからない");
    const rendered = renderDiff(
      changes,
      input.before,
      input.copyDir,
      input.outDir,
      diffExe,
    );
    if (rendered.failed !== null) return rejected(rendered.failed);
    const body = Buffer.concat(rendered.text);
    if (body.length > input.limits.stdoutBytes) {
      opts.out(body.subarray(0, input.limits.stdoutBytes));
      return {
        code: 124,
        reason: "output-cap",
        messages: [
          `差分が ${input.limits.stdoutBytes} バイトの上限を超えたので切った`,
        ],
      };
    }
    if (body.length > 0) opts.out(body);
    const r = decideFmtResult({ editDenied: [], skipped: rendered.skipped });
    return {
      ...r,
      messages: rendered.skipped.map(
        (s) => `差分に含めなかった: ${s.path}（${s.reason}）`,
      ),
    };
  }

  opts.inject?.beforeWriteBack?.(input.root);
  let written: string[] = [];
  let skipped: SkippedPath[] = [...plan.skipped];
  if (plan.ops.length > 0) {
    const wb = await runWriteBack({
      root: input.root,
      outDir: input.outDir,
      ops: plan.ops,
      bwrap: input.exes.bwrap,
      stageParent: hostTmpDir(opts.env),
      swap: opts.inject?.swapAfterParentCheck,
    });
    if (!wb.ok) return rejected(wb.reason);
    written = wb.written;
    skipped = [...skipped, ...wb.skipped];
  }
  const r = decideFmtResult({ editDenied: [], skipped });
  return {
    ...r,
    messages: [
      ...(written.length > 0 ? [`書き戻した: ${listPaths(written)}`] : []),
      ...skippedMessages(skipped),
    ],
  };
}

/** Run one offload-run invocation; resolves with the exit code. */
export async function runOffloadRun(opts: RunOptions): Promise<number> {
  const finish = (
    code: number,
    reason: ExitReason,
    message: string | null,
    notes: readonly ExitNote[] = [],
  ): number => {
    if (message !== null) opts.err(`offload-run: ${message}\n`);
    opts.err(`${formatResultLine(code, reason, notes)}\n`);
    return code;
  };
  const parsed = parseOffloadRunArgs(opts.argv);
  if (!parsed.ok) return finish(parsed.code, "usage", parsed.reason);
  const fmtCommand =
    parsed.kind === "check" &&
    (parsed.command === "fmt" || parsed.command === "fmt-diff")
      ? parsed.command
      : null;
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...opts.limits };

  const exes = {} as Record<HelperName, string>;
  for (const name of HELPERS) {
    const found = opts.exes?.[name] ?? findOnPath(name, opts.env.PATH ?? "");
    if (found === null || found === undefined) {
      return finish(70, "rejected", `${name} が見つからない`);
    }
    exes[name] = found;
  }

  const stateDir = opts.stateDir ?? stateDirOf(opts.env);
  if (stateDir === null)
    return finish(70, "rejected", "状態 dir を決められない");
  const slot = await acquireSlot(
    exes.flock,
    stateDir,
    opts.slots ?? DEFAULT_SLOTS,
  );
  if (slot === "error") {
    return finish(70, "rejected", "同時実行の枠を調べられない");
  }
  if (slot === null) {
    return finish(70, "busy", "同時実行の上限に達している");
  }

  let copyDir: string | null = null;
  let stage: string | null = null;
  let outDir: string | null = null;
  try {
    const prepared = prepareRun(opts.argv, opts.cwd, opts.env, opts.mountinfo);
    if (!prepared.ok)
      return finish(prepared.code, prepared.reason, prepared.message);
    copyDir = prepared.copyDir;

    const mode = prepared.parsed.kind === "check" ? "check" : "read";
    const execPaths: string[] = [];
    let toolBinDirs: string[] = [];
    let command: string[];
    if (prepared.plan !== null) {
      execPaths.push(...execEnvDirs(prepared.plan.tools));
      toolBinDirs = [
        ...new Set(
          Object.values(prepared.plan.tools).map((e) =>
            e.slice(0, e.lastIndexOf("/")),
          ),
        ),
      ];
      command = prepared.plan.argv;
    } else {
      const read = prepared.parsed;
      if (read.kind !== "read") return finish(70, "rejected", "内部の矛盾");
      const resolved = resolveReadExe(read.command, opts.env.PATH ?? "");
      if (resolved === null) {
        return finish(70, "rejected", `${read.command} の実体が見つからない`);
      }
      if (resolved.extraPath !== null) {
        const overlap = findHostOverlap(prepared.root, [resolved.extraPath]);
        if (overlap !== null) {
          return finish(
            70,
            "rejected",
            `作業ツリーが見せる場所と重なる: ${overlap}`,
          );
        }
        execPaths.push(resolved.extraPath);
      }
      command = [resolved.exe, ...read.argv];
    }

    if (opts.inject?.command !== undefined) command = [...opts.inject.command];

    let beforeTree: TreeSnapshot | null = null;
    if (fmtCommand !== null) {
      // Recorded before the sandbox starts: the copy is what the run began from.
      const snapped = snapshotTree(prepared.copyDir);
      if (!snapped.ok) {
        return finish(
          70,
          "rejected",
          `コピーを記録できない: ${snapped.reason}`,
        );
      }
      beforeTree = snapped.entries;
      outDir = realpathSync(
        mkdtempSync(join(hostTmpDir(opts.env), "offload-run-out-")),
      );
    }
    stage = realpathSync(
      mkdtempSync(join(hostTmpDir(opts.env), "offload-run-stage-")),
    );
    for (const d of ["work", "home", "tmp"]) mkdirSync(join(stage, d));

    const bwrapArgs = buildBwrapArgs({
      mode,
      stage,
      material: prepared.copyDir,
      root: prepared.root,
      execPaths,
      etcItems: DEFAULT_ETC_ITEMS,
      topLinks: topLinksOfHost(),
      nodeModules: prepared.preflight.nodeModulesBinds,
      uid: process.getuid?.() ?? 1000,
      gid: process.getgid?.() ?? 1000,
      lang: pickLang(opts.env.LANG),
      toolBinDirs,
      packageManager: prepared.plan?.pm ?? null,
      command,
      limits,
    });
    const launcher = buildLauncherArgv({
      setpriv: exes.setpriv,
      unshare: exes.unshare,
      sh: "/usr/bin/sh",
      bwrap: exes.bwrap,
      stage,
      material: mode === "check" ? prepared.copyDir : "",
      workOptions: mode === "check" ? tmpfsOptions(limits.work) : "",
      homeOptions: tmpfsOptions(limits.home),
      tmpOptions: tmpfsOptions(limits.tmp),
      outDir: outDir ?? "",
      bwrapArgs,
    });

    const scoped = wrapInMemoryScope({
      systemdRun: exes["systemd-run"],
      memoryMaxBytes: limits.memoryMaxBytes,
      command: launcher,
    });
    const ran = await supervise(scoped.exe, scoped.args, limits, opts);
    if (opts.abort?.aborted === true) {
      return finish(70, "rejected", "シグナルで止められた");
    }
    const decision = decideOutcome({
      mode,
      status: parseSandboxStatus(ran.statusText),
      launcherExit: ran.launcherExit,
      launcherSignal: ran.launcherSignal,
      stop: ran.stop,
    });
    if (ran.stdoutCut) {
      opts.err(
        `offload-run: stdout が ${limits.stdoutBytes} バイトの上限を超えたので切った\n`,
      );
    }
    if (ran.stderrCut) {
      opts.err(
        `\noffload-run: stderr が ${limits.stderrBytes} バイトの上限を超えたので切った\n`,
      );
    }
    if (
      fmtCommand !== null &&
      beforeTree !== null &&
      outDir !== null &&
      ran.stop === null &&
      decision.result.code === 0
    ) {
      const fmtResult = await finishFmt({
        command: fmtCommand,
        root: prepared.root,
        copyDir: prepared.copyDir,
        outDir,
        before: beforeTree,
        limits,
        opts,
        exes,
      });
      return finish(
        fmtResult.code,
        fmtResult.reason,
        fmtResult.messages.length > 0
          ? fmtResult.messages.join("\noffload-run: ")
          : null,
        decision.notes,
      );
    }
    return finish(
      decision.result.code,
      decision.result.reason,
      decision.messages.length > 0
        ? decision.messages.join("\noffload-run: ")
        : null,
      decision.notes,
    );
  } finally {
    if (outDir !== null) rmSync(outDir, { recursive: true, force: true });
    if (stage !== null) rmSync(stage, { recursive: true, force: true });
    if (copyDir !== null) rmSync(copyDir, { recursive: true, force: true });
    await slot.release();
  }
}

function readMountinfo(): string | null {
  try {
    return readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return null;
  }
}

export type { CheckCommand, ReadCommand };

async function main(): Promise<number> {
  const abort = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => abort.abort());
  }
  return runOffloadRun({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: process.env,
    mountinfo: readMountinfo(),
    out: (chunk) => process.stdout.write(chunk),
    err: (chunk) => process.stderr.write(chunk),
    abort: abort.signal,
  });
}

if (import.meta.main) {
  process.exitCode = await main();
}
