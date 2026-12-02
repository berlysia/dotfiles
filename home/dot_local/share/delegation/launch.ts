/**
 * General delegation launcher (`delegation launch`): validates pre-launch paths
 * and arguments, guards against C1-only casm builds before spawning, appends
 * test-scope constraints on write-capable Codex runs, monitors progress via C2
 * `wait`/`status` (`lastOutputAt`), handles signals with `casm cancel`, and
 * manages pending rows without double-counting in `capture.ts`.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
  type Stats,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import {
  checkHomeDirBoundary,
  sanitizeTerminalLine,
  within,
} from "./dir-guard.ts";
import {
  isSecretFilePath,
  loadExposureRules,
  type ExposureRules,
  type RulesLoad,
} from "./exposure-rules.ts";
import { GIT_REPO_VARS } from "./repo-visibility.ts";
import {
  displayModel,
  EFFORTS,
  isOneOf,
  isToolUseId,
  normalizeModel,
  type Effort,
  type EndReason,
  type Pending,
} from "./schema.ts";
import {
  createPending,
  ledgerIds,
  newDelegationId,
  openStore,
  readLedger,
  updatePending,
  type Store,
} from "./store.ts";

export const SESSION_ENV_PRECEDENCE = [
  "CODEX_THREAD_ID",
  "CLAUDE_CODE_SESSION_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
] as const;
export const PROMPT_MAX_BYTES = 102_400;
export const DEFAULT_TIMEOUT_SEC = 1800;
export const DEFAULT_STALL_SEC = 300;
export const CODEX_WRITE_TEST_FOOTER =
  "---\nテスト実行の制約: 依頼で名指ししたテストだけを実行し、全体テストと typecheck は実行しないこと。全体テストと typecheck は呼び出し元が sandbox 外で実行する。sandbox 制約（EPERM 等）で実行できないテストは編集のみ行い、その旨を報告すること。";

export const LAUNCH_READONLY_VALUE_FLAGS = [
  "--agent",
  "--model",
  "--effort",
  "--brief-file",
  "--dir",
  "--board",
  "--out",
  "--timeout",
  "--stall-sec",
  "--session",
] as const;

export const LAUNCH_WRITE_FLAGS = ["--write", "--in-place"] as const;

const EXTRA_GIT_VARS = [
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
] as const;

export const CASM_ENV_DROP_KEYS = [
  "CASM_SRC",
  "XDG_STATE_HOME",
  "DOCUMENT_WORKFLOW_DIR",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_TRAJECTORY_ID",
  ...GIT_REPO_VARS,
  ...EXTRA_GIT_VARS,
] as const;

export const CASM_ENV_DROP_PREFIXES = ["DELEGATION_", "ANTIGRAVITY_"] as const;

export type LaunchAgent = "codex" | "claude" | "agy";
export type LaunchHarness = "codex-cli" | "claude-cli" | "agy-cli";
export type LaunchMode = "read-only" | "worktree" | "in-place";
export type LaunchBoard = "none" | "write" | "rw";

export type LaunchIo = {
  env: Record<string, string | undefined>;
  cwd: string;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export type CasmCmdResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export type AbortSignalKind = "SIGINT" | "SIGTERM" | "SIGHUP";

export type LaunchDeps = {
  runCasm: (options: {
    bin: string;
    args: string[];
    env: Record<string, string | undefined>;
    stdin?: string;
    onAbortSignal: (handler: (signal: AbortSignalKind) => void) => () => void;
  }) => Promise<CasmCmdResult>;
  resolveGitTopLevel: (
    dirReal: string,
    env: Record<string, string | undefined>,
  ) => string | null;
  loadExposureRules: () => RulesLoad;
  listGitTrackedFiles: (
    dirReal: string,
    env: Record<string, string | undefined>,
  ) => { ok: true; paths: string[] } | { ok: false; reason: string };
  scanBudgetMs: number;
  scanEntryLimit: number;
  now: () => number;
  passwdHome: string;
  onAbortSignal: (handler: (signal: AbortSignalKind) => void) => () => void;
};

export type ParsedLaunchArgs = {
  agent: LaunchAgent;
  harness: LaunchHarness;
  model: string;
  // "unknown" only for agy launched without --effort.
  effort: Effort;
  briefFile: string;
  dir: string;
  mode: LaunchMode;
  board: LaunchBoard;
  out?: string;
  timeoutSec: number;
  stallSec: number;
  sessionId?: string;
};

const READONLY_FLAG_SET = new Set<string>(LAUNCH_READONLY_VALUE_FLAGS);
const WRITE_FLAG_SET = new Set<string>(LAUNCH_WRITE_FLAGS);
const VALID_EFFORTS = EFFORTS.filter(
  (effort): effort is Exclude<Effort, "unknown"> => effort !== "unknown",
);
const BOARDS: readonly LaunchBoard[] = ["none", "write", "rw"];

export function cleanGitEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = { ...env };
  for (const key of GIT_REPO_VARS) delete cleaned[key];
  for (const key of EXTRA_GIT_VARS) delete cleaned[key];
  return cleaned;
}

function defaultResolveGitTopLevel(
  dirReal: string,
  env: Record<string, string | undefined>,
): string | null {
  try {
    const out = execFileSync(
      "git",
      ["-C", dirReal, "rev-parse", "--show-toplevel"],
      {
        env: cleanGitEnv(env) as NodeJS.ProcessEnv,
        encoding: "utf8",
        timeout: 5000,
      },
    );
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function toNodeEnv(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function errorName(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ?? error.name;
  }
  return "Error";
}

function defaultRunCasm(options: {
  bin: string;
  args: string[];
  env: Record<string, string | undefined>;
  stdin?: string;
  onAbortSignal: (handler: (signal: AbortSignalKind) => void) => () => void;
}): Promise<CasmCmdResult> {
  if (options.stdin === undefined) {
    return new Promise((done) => {
      const child = execFile(
        options.bin,
        options.args,
        {
          env: toNodeEnv(options.env),
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          detach();
          if (!error) {
            done({ code: 0, signal: null, stdout, stderr });
            return;
          }
          const code = typeof error.code === "number" ? error.code : 1;
          const signal =
            typeof (error as { signal?: unknown }).signal === "string"
              ? ((error as { signal: NodeJS.Signals }).signal ?? null)
              : null;
          done({ code, signal, stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
      const detach = options.onAbortSignal((sig) => {
        try {
          child.kill(sig);
        } catch {
          // Child already exited.
        }
      });
    });
  }

  return new Promise((done) => {
    const child = spawn(options.bin, options.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: toNodeEnv(options.env),
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));
    const detach = options.onAbortSignal((sig) => {
      try {
        child.kill(sig);
      } catch {
        // Child already exited.
      }
    });
    child.on("error", (error) => {
      detach();
      done({
        code: 1,
        signal: null,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: `${Buffer.concat(errChunks).toString("utf8")}${errorName(error)}`,
      });
    });
    child.on("close", (code, signal) => {
      detach();
      done({
        code,
        signal,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.stdin);
  });
}

function defaultOnAbortSignal(
  handler: (signal: AbortSignalKind) => void,
): () => void {
  const onInt = () => handler("SIGINT");
  const onTerm = () => handler("SIGTERM");
  const onHup = () => handler("SIGHUP");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onHup);
  return () => {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("SIGHUP", onHup);
  };
}

function isNormalizedAbsFilePath(target: string): boolean {
  return (
    target.length > 1 &&
    isAbsolute(target) &&
    !target.endsWith("/") &&
    !target.split("/").includes("..") &&
    normalize(target) === target
  );
}

function isCleanAbsDirPath(target: string): boolean {
  return (
    target.length > 0 && isAbsolute(target) && !target.split("/").includes("..")
  );
}

function parseIntRange(raw: string, min: number, max: number): number | null {
  if (!/^[0-9]+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : null;
}

export function parseLaunchArgs(
  argv: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
): { ok: true; args: ParsedLaunchArgs } | { ok: false; error: string } {
  const seen = new Map<string, string>();
  const writeFlags = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--") {
      return { ok: false, error: "unexpected -- separator" };
    }
    if (token.startsWith("-") && token.includes("=")) {
      return { ok: false, error: `unsupported --flag=value syntax: ${token}` };
    }
    if (WRITE_FLAG_SET.has(token)) {
      if (writeFlags.has(token)) {
        return { ok: false, error: `duplicate flag: ${token}` };
      }
      writeFlags.add(token);
      continue;
    }
    if (READONLY_FLAG_SET.has(token)) {
      if (seen.has(token)) {
        return { ok: false, error: `duplicate flag: ${token}` };
      }
      const value = argv[i + 1];
      if (value === undefined) {
        return { ok: false, error: `missing value for ${token}` };
      }
      seen.set(token, value);
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return { ok: false, error: `unknown flag: ${token}` };
    }
    return { ok: false, error: `unexpected argument: ${token}` };
  }

  if (writeFlags.has("--write") && writeFlags.has("--in-place")) {
    return { ok: false, error: "cannot combine --write and --in-place" };
  }

  const rawAgent = seen.get("--agent") ?? "codex";
  if (rawAgent !== "codex" && rawAgent !== "claude" && rawAgent !== "agy") {
    return { ok: false, error: "--agent must be codex, claude, or agy" };
  }
  const agent: LaunchAgent = rawAgent;
  const harness: LaunchHarness =
    agent === "claude"
      ? "claude-cli"
      : agent === "agy"
        ? "agy-cli"
        : "codex-cli";

  const model = seen.get("--model");
  if (
    model === undefined ||
    model === "unknown" ||
    model === "inherit" ||
    normalizeModel(harness, model) === "unknown"
  ) {
    return { ok: false, error: `invalid --model for ${agent}` };
  }

  const rawEffort = seen.get("--effort");
  // agy models carry their effort in the model name, so --effort is optional
  // there; every other agent still requires it.
  let effort: Effort;
  if (rawEffort === undefined && agent === "agy") {
    effort = "unknown";
  } else if (isOneOf(VALID_EFFORTS, rawEffort)) {
    effort = rawEffort;
  } else {
    return {
      ok: false,
      error: `--effort must be one of: ${VALID_EFFORTS.join(", ")}`,
    };
  }

  const briefFile = seen.get("--brief-file");
  if (briefFile === undefined || !isNormalizedAbsFilePath(briefFile)) {
    return {
      ok: false,
      error: "--brief-file must be a normalized absolute file path",
    };
  }

  const dir = seen.get("--dir") ?? cwd;
  if (!isCleanAbsDirPath(dir)) {
    return { ok: false, error: "--dir must be an absolute directory path" };
  }

  const rawBoard = seen.get("--board") ?? "none";
  if (!isOneOf(BOARDS, rawBoard)) {
    return { ok: false, error: "--board must be one of: none, write, rw" };
  }

  const out = seen.get("--out");
  if (out !== undefined && !isNormalizedAbsFilePath(out)) {
    return {
      ok: false,
      error: "--out must be a normalized absolute file path",
    };
  }

  const rawTimeout = seen.get("--timeout");
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (rawTimeout !== undefined) {
    const parsedTimeout = parseIntRange(rawTimeout, 1, 3600);
    if (parsedTimeout === null) {
      return {
        ok: false,
        error: "--timeout must be an integer between 1 and 3600",
      };
    }
    timeoutSec = parsedTimeout;
  }

  const rawStall = seen.get("--stall-sec");
  let stallSec = DEFAULT_STALL_SEC;
  if (rawStall !== undefined) {
    if (rawStall === "0") {
      stallSec = 0;
    } else {
      const parsedStall = parseIntRange(rawStall, 10, 3600);
      if (parsedStall === null) {
        return {
          ok: false,
          error: "--stall-sec must be 0 or an integer between 10 and 3600",
        };
      }
      stallSec = parsedStall;
    }
  }

  let sessionId: string | undefined;
  const flagSession = seen.get("--session");
  if (flagSession !== undefined) {
    if (!isToolUseId(flagSession)) {
      return { ok: false, error: "invalid --session id" };
    }
    sessionId = flagSession;
  } else {
    const envSession = SESSION_ENV_PRECEDENCE.map((key) =>
      env[key]?.trim(),
    ).find((value) => value !== undefined && value.length > 0);
    if (envSession !== undefined) {
      if (!isToolUseId(envSession)) {
        return { ok: false, error: "invalid session id in environment" };
      }
      sessionId = envSession;
    }
  }

  const mode: LaunchMode = writeFlags.has("--write")
    ? "worktree"
    : writeFlags.has("--in-place")
      ? "in-place"
      : "read-only";

  return {
    ok: true,
    args: {
      agent,
      harness,
      model,
      effort,
      briefFile,
      dir,
      mode,
      board: rawBoard,
      timeoutSec,
      stallSec,
      ...(out === undefined ? {} : { out }),
      ...(sessionId === undefined ? {} : { sessionId }),
    },
  };
}

export function composeLaunchPrompt(
  briefText: string,
  agent: LaunchAgent,
  mode: LaunchMode,
): string {
  const trimmed = briefText.trimEnd();
  if (agent === "codex" && mode !== "read-only") {
    if (trimmed.includes("テスト実行の制約:")) return trimmed;
    return `${trimmed}\n\n${CODEX_WRITE_TEST_FOOTER}`;
  }
  return trimmed;
}

function sameFileIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function isUnderOrEqual(child: string, base: string): boolean {
  const sep = base === "/" ? "/" : `${base}/`;
  return child === base || child.startsWith(sep);
}

function readSafeBrief(
  briefPath: string,
): { ok: true; text: string } | { ok: false; error: string } {
  let lstat: Stats;
  try {
    lstat = lstatSync(briefPath);
  } catch (error) {
    return {
      ok: false,
      error: `cannot inspect --brief-file (${errorName(error)})`,
    };
  }
  const uid = process.getuid?.();
  if (
    lstat.isSymbolicLink() ||
    !lstat.isFile() ||
    (uid !== undefined && lstat.uid !== uid)
  ) {
    return {
      ok: false,
      error: "--brief-file must be an owned non-symlink regular file",
    };
  }
  let fd: number;
  try {
    fd = openSync(
      briefPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    return {
      ok: false,
      error: `cannot open --brief-file (${errorName(error)})`,
    };
  }
  try {
    const fstat = fstatSync(fd);
    if (
      !fstat.isFile() ||
      !sameFileIdentity(lstat, fstat) ||
      (uid !== undefined && fstat.uid !== uid)
    ) {
      return {
        ok: false,
        error: "--brief-file changed or is not an owned regular file",
      };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(8192);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > PROMPT_MAX_BYTES) {
        return {
          ok: false,
          error: `--brief-file exceeds ${PROMPT_MAX_BYTES} bytes`,
        };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total === 0) {
      return { ok: false, error: "--brief-file is empty" };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks),
      );
    } catch {
      return { ok: false, error: "--brief-file must be valid UTF-8" };
    }
    if (text.trim().length === 0) {
      return { ok: false, error: "--brief-file is empty" };
    }
    return { ok: true, text };
  } finally {
    closeSync(fd);
  }
}

function checkOutParentDir(
  outPath: string,
  dirRaw: string,
  dirReal: string,
): { ok: true; parentReal: string } | { ok: false; error: string } {
  const parent = dirname(outPath);
  let parentLst: Stats;
  try {
    parentLst = lstatSync(parent);
  } catch (error) {
    return {
      ok: false,
      error: `cannot inspect --out parent directory (${errorName(error)})`,
    };
  }
  const dotTmpRaw = join(dirRaw, ".tmp");
  const dotTmpRealCandidate = join(dirReal, ".tmp");
  const isAllowedSymlinkParent =
    isUnderOrEqual(parent, dotTmpRaw) ||
    isUnderOrEqual(parent, dotTmpRealCandidate) ||
    parent === "/tmp" ||
    parent.startsWith("/tmp/");
  if (parentLst.isSymbolicLink() && !isAllowedSymlinkParent) {
    return {
      ok: false,
      error: "--out parent directory must not be a symlink",
    };
  }
  try {
    if (!statSync(parent).isDirectory()) {
      return { ok: false, error: "--out parent is not a directory" };
    }
    return { ok: true, parentReal: realpathSync(parent) };
  } catch (error) {
    return {
      ok: false,
      error: `cannot inspect --out parent (${errorName(error)})`,
    };
  }
}

function validateOutTarget(
  outPath: string,
  dirRaw: string,
  dirReal: string,
): string | null {
  const parentCheck = checkOutParentDir(outPath, dirRaw, dirReal);
  if (!parentCheck.ok) return parentCheck.error;
  const { parentReal } = parentCheck;

  if (isUnderOrEqual(parentReal, dirReal)) {
    let dotTmpReal: string | null = null;
    try {
      dotTmpReal = realpathSync(join(dirReal, ".tmp"));
    } catch {
      dotTmpReal = null;
    }
    if (dotTmpReal === null || !isUnderOrEqual(parentReal, dotTmpReal)) {
      return "--out cannot target inside git worktree outside .tmp/; use .tmp/ or /tmp/";
    }
  }

  let outLst: Stats | null = null;
  try {
    outLst = lstatSync(outPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return `cannot inspect --out (${errorName(error)})`;
    }
  }
  const uid = process.getuid?.();
  if (outLst !== null) {
    if (
      outLst.isSymbolicLink() ||
      !outLst.isFile() ||
      outLst.nlink !== 1 ||
      (uid !== undefined && outLst.uid !== uid)
    ) {
      return "--out must not be a symlink, hardlink, or non-regular file";
    }
  }
  return null;
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) {
      throw new Error("short write to --out file");
    }
    offset += written;
  }
}

function writeSafeOutFile(
  outPath: string,
  dirRaw: string,
  dirReal: string,
  text: string,
): string | null {
  const parentCheck = checkOutParentDir(outPath, dirRaw, dirReal);
  if (!parentCheck.ok) return parentCheck.error;
  let fd: number;
  try {
    fd = openSync(
      outPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    return `cannot open --out (${errorName(error)})`;
  }
  try {
    const uid = process.getuid?.();
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      (uid !== undefined && st.uid !== uid)
    ) {
      return "--out must be an owned single-link regular file";
    }
    ftruncateSync(fd, 0);
    const trimmed = text.trimEnd();
    const content = trimmed.length > 0 ? `${trimmed}\n` : "";
    writeAll(fd, Buffer.from(content, "utf8"));
    return null;
  } catch (error) {
    return `cannot write --out (${errorName(error)})`;
  } finally {
    closeSync(fd);
  }
}

function buildCasmEnv(
  env: Record<string, string | undefined>,
  passwdHome: string,
): { casmBin: string; casmEnv: Record<string, string | undefined> } {
  const casmEnv: Record<string, string | undefined> = { ...env };
  for (const key of CASM_ENV_DROP_KEYS) {
    delete casmEnv[key];
  }
  for (const key of Object.keys(casmEnv)) {
    if (CASM_ENV_DROP_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete casmEnv[key];
    }
  }
  casmEnv.HOME = passwdHome;
  return { casmBin: join(passwdHome, ".local/bin/casm"), casmEnv };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasContractV1(
  obj: Record<string, unknown> | null,
): obj is Record<string, unknown> {
  return (
    obj !== null &&
    typeof obj.schemaVersion === "number" &&
    Number.isSafeInteger(obj.schemaVersion) &&
    obj.schemaVersion >= 1
  );
}

function supportsC2Help(stdout: string): boolean {
  return (
    /\bcancel\s+<handle>/.test(stdout) &&
    /\bwait\b[^\n]*--timeout\b/.test(stdout)
  );
}

function signalExitCode(signal: AbortSignalKind): number {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  return 129;
}

function computeNextWaitSec(
  nowMs: number,
  deadlineMs: number,
  lastActivityMs: number,
  stallSec: number,
): number {
  const remainingSec = Math.ceil((deadlineMs - nowMs) / 1000);
  if (remainingSec <= 0) return 0;
  if (stallSec === 0) return remainingSec;
  const silentSec = Math.max(0, Math.floor((nowMs - lastActivityMs) / 1000));
  const untilStall = silentSec >= stallSec ? stallSec : stallSec - silentSec;
  return Math.min(remainingSec, Math.max(1, untilStall));
}

function formatWorktreeLine(worktree: unknown): string | null {
  if (!isObject(worktree)) return null;
  const branch = typeof worktree.branch === "string" ? worktree.branch : "";
  const path = typeof worktree.path === "string" ? worktree.path : "";
  const commits =
    typeof worktree.commits === "number" && Number.isFinite(worktree.commits)
      ? worktree.commits
      : 0;
  if (!branch || !path) return null;
  return `worktree: ${branch} (${commits} commits) ${path}`;
}

function checkHomeBoundaryForLaunch(
  dirReal: string,
  io: LaunchIo,
  deps: LaunchDeps,
): string | null {
  const homes = new Set<string>();
  const candidates = [io.env.HOME, deps.passwdHome].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  try {
    for (const candidate of new Set(candidates)) {
      homes.add(realpathSync(candidate));
    }
  } catch {
    return "cannot inspect home directory";
  }
  if (homes.size === 0) return "cannot inspect home directory";
  for (const home of homes) {
    const boundary = checkHomeDirBoundary(dirReal, home);
    if (!boundary.ok) {
      return boundary.kind === "home-or-ancestor"
        ? "--dir cannot be HOME or an ancestor of HOME"
        : "--dir cannot target a hidden subdirectory under HOME (except .local/share/chezmoi)";
    }
  }
  return null;
}

function inspectSymlinkSecret(
  dirReal: string,
  rel: string,
  rules: ExposureRules,
  matches: Set<string>,
): void {
  if (matches.has(rel)) return;
  try {
    const target = realpathSync(join(dirReal, rel));
    if (!within(dirReal, target)) {
      matches.add(`${rel} (symlink outside --dir)`);
      return;
    }
    if (target !== dirReal) {
      const targetRel = relative(dirReal, target);
      if (isSecretFilePath(rules, targetRel, statSync(target).isDirectory())) {
        matches.add(`${rel} -> ${targetRel}`);
      }
    }
  } catch {
    // Broken or inaccessible symlinks are ignored without failing launch.
  }
}

function scanTrackedGitForSecretWarnings(
  dirReal: string,
  io: LaunchIo,
  deps: LaunchDeps,
  rules: ExposureRules,
  matches: Set<string>,
): void {
  // ls-files reports index-tracked paths (HEAD + staged), excluding untracked files.
  const tracked = deps.listGitTrackedFiles(dirReal, io.env);
  if (!tracked.ok) {
    io.stderr.write(
      `delegation launch: warning: skipped tracked secret scan (${sanitizeTerminalLine(tracked.reason)})\n`,
    );
    return;
  }
  for (const rel of tracked.paths) {
    if (isSecretFilePath(rules, rel, false)) matches.add(rel);
    try {
      if (lstatSync(join(dirReal, rel)).isSymbolicLink()) {
        inspectSymlinkSecret(dirReal, rel, rules, matches);
      }
    } catch {
      // Virtual test paths or vanished entries are ignored.
    }
  }
}

function scanDirForSecretWarnings(
  dirReal: string,
  deps: LaunchDeps,
  rules: ExposureRules,
  matches: Set<string>,
): { truncated: boolean; unreadableDirs: number } {
  const stack: { rel: string; namesOnly: boolean }[] = [
    { rel: "", namesOnly: false },
  ];
  const deadline = deps.now() + deps.scanBudgetMs;
  let visitedEntries = 0;
  let truncated = false;
  let unreadableDirs = 0;
  while (stack.length > 0 && !truncated) {
    const current = stack.pop();
    if (current === undefined) break;
    try {
      const dir = opendirSync(join(dirReal, current.rel));
      try {
        while (true) {
          if (deps.now() >= deadline || visitedEntries >= deps.scanEntryLimit) {
            truncated = true;
            break;
          }
          const entry = dir.readSync();
          if (entry === null) break;
          visitedEntries++;
          const rel = join(current.rel, entry.name);
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          if (entry.name === ".tmp") {
            if (entry.isDirectory()) stack.push({ rel, namesOnly: true });
            continue;
          }
          if (isSecretFilePath(rules, rel, !entry.isFile())) matches.add(rel);
          if (!current.namesOnly && entry.isSymbolicLink()) {
            inspectSymlinkSecret(dirReal, rel, rules, matches);
          }
          if (entry.isDirectory())
            stack.push({ rel, namesOnly: current.namesOnly });
        }
      } finally {
        dir.closeSync();
      }
    } catch {
      unreadableDirs++;
    }
  }
  return { truncated, unreadableDirs };
}

// Advisory only: this does not isolate OS reads or scrub parent environment
// secrets; buildCasmEnv forwards the parent environment except its drop lists.
function emitSecretWarnings(
  dirReal: string,
  mode: LaunchMode,
  rules: ExposureRules,
  deps: LaunchDeps,
  io: LaunchIo,
): void {
  const matches = new Set<string>();
  let truncated = false;
  let unreadableDirs = 0;
  if (mode === "worktree") {
    scanTrackedGitForSecretWarnings(dirReal, io, deps, rules, matches);
  } else {
    ({ truncated, unreadableDirs } = scanDirForSecretWarnings(
      dirReal,
      deps,
      rules,
      matches,
    ));
  }
  const candidates = [...matches];
  if (candidates.length > 0) {
    const rest =
      candidates.length > 5 ? ` (+${candidates.length - 5} more)` : "";
    io.stderr.write(
      `delegation launch: warning: potential secret files in --dir (${mode}; non-blocking): ${candidates.slice(0, 5).map(sanitizeTerminalLine).join(", ")}${rest}\n`,
    );
  }
  if (truncated || unreadableDirs > 0) {
    io.stderr.write(
      `delegation launch: warning: secret scan incomplete (truncated: ${truncated}, unreadable directories: ${unreadableDirs})\n`,
    );
  }
}

export async function runLaunchWithIo(
  argv: readonly string[],
  io: LaunchIo,
  overrides: Partial<LaunchDeps> = {},
): Promise<number> {
  const deps: LaunchDeps = {
    runCasm: defaultRunCasm,
    resolveGitTopLevel: defaultResolveGitTopLevel,
    loadExposureRules,
    listGitTrackedFiles: (dirReal, env) => {
      try {
        const output = execFileSync("git", ["-C", dirReal, "ls-files", "-z"], {
          env: cleanGitEnv(env) as NodeJS.ProcessEnv,
          encoding: "utf8",
          timeout: 5000,
          maxBuffer: 16 * 1024 * 1024,
        });
        return { ok: true, paths: output.split("\0").filter(Boolean) };
      } catch (err) {
        return { ok: false, reason: errorName(err) };
      }
    },
    scanBudgetMs: 1000,
    scanEntryLimit: 10_000,
    now: () => Date.now(),
    passwdHome: userInfo().homedir,
    onAbortSignal: defaultOnAbortSignal,
    ...overrides,
  };
  const fail = (message: string, code: 1 | 2 = 2): number => {
    io.stderr.write(`delegation launch: ${message}\n`);
    return code;
  };

  if (typeof io.env.CASM_SELF === "string" && io.env.CASM_SELF.length > 0) {
    return fail("refused inside CASM_SELF worker", 2);
  }

  const parsedResult = parseLaunchArgs(argv, io.cwd, io.env);
  if (!parsedResult.ok) {
    return fail(parsedResult.error, 2);
  }
  const parsed = parsedResult.args;

  let dirReal: string;
  try {
    if (!statSync(parsed.dir).isDirectory()) {
      return fail("--dir must exist and be a directory", 2);
    }
    dirReal = realpathSync(parsed.dir);
  } catch (error) {
    return fail(`cannot inspect --dir (${errorName(error)})`, 2);
  }

  const topLevel = deps.resolveGitTopLevel(dirReal, io.env);
  if (topLevel === null) {
    return fail("--dir must be inside a git repository", 2);
  }
  let topLevelReal: string;
  try {
    topLevelReal = realpathSync(topLevel);
  } catch {
    return fail("--dir git toplevel could not be resolved", 2);
  }
  if (topLevelReal !== dirReal) {
    return fail(
      `--dir (${dirReal}) must match git worktree toplevel (${topLevelReal})`,
      2,
    );
  }

  const homeErr = checkHomeBoundaryForLaunch(dirReal, io, deps);
  if (homeErr !== null) {
    return fail(homeErr, 2);
  }

  const briefRead = readSafeBrief(parsed.briefFile);
  if (!briefRead.ok) {
    return fail(briefRead.error, 2);
  }

  if (parsed.out !== undefined) {
    const outErr = validateOutTarget(parsed.out, parsed.dir, dirReal);
    if (outErr !== null) {
      return fail(outErr, 2);
    }
  }

  const prompt = composeLaunchPrompt(briefRead.text, parsed.agent, parsed.mode);
  if (Buffer.byteLength(prompt, "utf8") > PROMPT_MAX_BYTES) {
    return fail(`composed prompt exceeds ${PROMPT_MAX_BYTES} bytes`, 2);
  }

  const rulesRes = deps.loadExposureRules();
  if (!rulesRes.ok)
    return fail(`cannot load exposure rules: ${rulesRes.reason}`, 2);
  for (const shape of rulesRes.rules.secretShapes) {
    if (shape.pattern.test(briefRead.text))
      return fail(
        `--brief-file matches disallowed secret shape (${shape.name})`,
        2,
      );
  }
  emitSecretWarnings(dirReal, parsed.mode, rulesRes.rules, deps, io);

  const { casmBin, casmEnv } = buildCasmEnv(io.env, deps.passwdHome);
  const runSanitizedCasm = (
    args: string[],
    stdin?: string,
  ): Promise<CasmCmdResult> =>
    deps.runCasm({
      bin: casmBin,
      args,
      env: casmEnv,
      onAbortSignal: deps.onAbortSignal,
      ...(stdin === undefined ? {} : { stdin }),
    });

  const helpRes = await runSanitizedCasm(["--help"]);
  if (helpRes.code !== 0 || !supportsC2Help(helpRes.stdout)) {
    return fail(
      "casm C2 (wait --timeout / cancel) is not installed; run `chezmoi apply --refresh-externals`",
      1,
    );
  }

  let abortedSignal: AbortSignalKind | null = null;
  let activeHandle: string | null = null;
  let cancelPromise: Promise<void> | null = null;
  const cancelOnce = (): Promise<void> => {
    if (cancelPromise !== null) return cancelPromise;
    const target = activeHandle;
    if (target === null) {
      cancelPromise = Promise.resolve();
      return cancelPromise;
    }
    cancelPromise = deps
      .runCasm({
        bin: casmBin,
        args: ["cancel", target],
        env: casmEnv,
        onAbortSignal: () => () => undefined,
      })
      .then(() => undefined)
      .catch(() => undefined);
    return cancelPromise;
  };
  const detachAbort = deps.onAbortSignal((sig) => {
    abortedSignal ??= sig;
    if (activeHandle !== null) {
      void cancelOnce();
    }
  });

  let store: Store | null = null;
  let pendingId: string | undefined;
  let startedAtMs: number | undefined;
  let endReason: EndReason = "error";
  let timedOut = false;
  let unexpectedFailure = false;
  let finalJson: Record<string, unknown> | null = null;

  try {
    const casmTimeout = Math.min(3600, parsed.timeoutSec + 15);
    const modeArgs =
      parsed.mode === "read-only"
        ? ["--read-only"]
        : parsed.mode === "in-place"
          ? ["--in-place"]
          : [];
    const spawnRes = await runSanitizedCasm(
      [
        "spawn",
        parsed.agent,
        "--model",
        parsed.model,
        ...(parsed.effort === "unknown" ? [] : ["--effort", parsed.effort]),
        ...modeArgs,
        "--board",
        parsed.board,
        "--cwd",
        dirReal,
        "--timeout",
        String(casmTimeout),
        "--background",
        "--",
        "-",
      ],
      prompt,
    );

    if (spawnRes.signal !== null && abortedSignal === null) {
      const sig = spawnRes.signal;
      if (sig === "SIGINT" || sig === "SIGTERM" || sig === "SIGHUP") {
        abortedSignal = sig;
      }
    }

    const spawnJson = parseJsonObject(spawnRes.stdout);
    const parsedHandle =
      typeof spawnJson?.handle === "string" && spawnJson.handle.length > 0
        ? spawnJson.handle
        : null;
    if (parsedHandle !== null) {
      activeHandle = parsedHandle;
    }

    if (abortedSignal !== null) {
      await cancelOnce();
      return signalExitCode(abortedSignal);
    }

    if (spawnRes.code !== 0) {
      if (spawnRes.stderr.trim().length > 0) {
        io.stderr.write(
          spawnRes.stderr.endsWith("\n")
            ? spawnRes.stderr
            : `${spawnRes.stderr}\n`,
        );
      } else {
        fail(`casm spawn failed (exit ${spawnRes.code ?? 1})`, 1);
      }
      return 1;
    }

    if (!hasContractV1(spawnJson) || parsedHandle === null) {
      return fail(
        "casm returned outdated pre-v1 output; run `chezmoi apply --refresh-externals`",
        1,
      );
    }

    const handle = parsedHandle;
    startedAtMs = deps.now();
    if (parsed.sessionId !== undefined) {
      store = openStore(io.env);
      const id = newDelegationId(store, ledgerIds(readLedger(store).rows));
      const pending: Pending = {
        v: 1,
        id,
        openedAt: new Date(startedAtMs).toISOString(),
        sessionId: parsed.sessionId,
        toolUseId: `launch-${id}`,
        harness: parsed.harness,
        invocation: [
          "delegation launch",
          `agent:${parsed.agent}`,
          `mode:${parsed.mode}`,
        ],
        model: parsed.model,
        effort: parsed.effort,
        agentId: null,
        closedAt: null,
        endReason: null,
        durationMs: null,
      };
      if (!createPending(store, pending)) {
        throw new Error("could not create launch pending");
      }
      pendingId = id;
      io.stderr.write(
        `[delegation] ${id} (${parsed.harness}/${displayModel(parsed.model)}/${parsed.effort}) 開始 (handle=${handle}; cancel: casm cancel ${handle})\n`,
      );
    } else {
      io.stderr.write(
        `delegation: no session id (handle=${handle}; cancel: casm cancel ${handle})\n`,
      );
    }

    const deadlineMs = startedAtMs + parsed.timeoutSec * 1000;
    let lastActivityMs = startedAtMs;

    if (spawnJson.status !== "running") {
      finalJson = spawnJson;
    } else {
      while (abortedSignal === null) {
        const nowMs = deps.now();
        const stepSec = computeNextWaitSec(
          nowMs,
          deadlineMs,
          lastActivityMs,
          parsed.stallSec,
        );
        if (stepSec <= 0) {
          await cancelOnce();
          timedOut = true;
          fail(
            `timed out after ${parsed.timeoutSec}s (handle=${handle}; cancel: casm cancel ${handle})`,
            1,
          );
          break;
        }

        const waitRes = await runSanitizedCasm([
          "wait",
          handle,
          "--timeout",
          String(stepSec),
        ]);

        if (waitRes.signal !== null && abortedSignal === null) {
          const sig = waitRes.signal;
          if (sig === "SIGINT" || sig === "SIGTERM" || sig === "SIGHUP") {
            abortedSignal = sig;
          }
        }
        if (abortedSignal !== null) {
          await cancelOnce();
          break;
        }

        if (waitRes.code === 10) {
          const statusRes = await runSanitizedCasm(["status", handle]);
          const statusJson = parseJsonObject(statusRes.stdout);
          if (statusRes.code !== 0 || statusJson === null) {
            await cancelOnce();
            unexpectedFailure = true;
            fail(
              `casm status failed (handle=${handle}; check with \`casm status ${handle}\` or run \`chezmoi apply --refresh-externals\`)`,
              1,
            );
            break;
          }
          if (statusJson.status !== "running") {
            finalJson = statusJson;
            break;
          }
          const activityIso =
            typeof statusJson.lastOutputAt === "string"
              ? statusJson.lastOutputAt
              : typeof statusJson.startedAt === "string"
                ? statusJson.startedAt
                : undefined;
          if (activityIso !== undefined) {
            const parsedActivity = Date.parse(activityIso);
            if (Number.isFinite(parsedActivity)) {
              lastActivityMs = Math.max(startedAtMs, parsedActivity);
            }
          }
          const silentSec = Math.max(
            0,
            Math.floor((deps.now() - lastActivityMs) / 1000),
          );
          if (parsed.stallSec > 0 && silentSec >= parsed.stallSec) {
            io.stderr.write(
              `delegation launch: stall warning (${silentSec}s without output; handle=${handle}; cancel with: casm cancel ${handle})\n`,
            );
          }
          continue;
        }

        const waitJson = parseJsonObject(waitRes.stdout);
        if (waitJson !== null) {
          finalJson = waitJson;
          break;
        }
        const fallbackStatus = await runSanitizedCasm(["status", handle]);
        const fallbackJson = parseJsonObject(fallbackStatus.stdout);
        if (fallbackStatus.code === 0 && fallbackJson !== null) {
          finalJson = fallbackJson;
          break;
        }
        await cancelOnce();
        unexpectedFailure = true;
        fail(
          `casm wait failed unexpectedly (handle=${handle}; check with \`casm status ${handle}\` or run \`chezmoi apply --refresh-externals\`)`,
          1,
        );
        break;
      }
    }

    let exitCode: number;
    if (abortedSignal !== null) {
      endReason = "aborted";
      exitCode = signalExitCode(abortedSignal);
    } else if (timedOut || finalJson?.reason === "timeout") {
      if (finalJson?.reason === "timeout" && !timedOut) {
        fail(
          `worker timed out (handle=${handle}; cancel: casm cancel ${handle})`,
          1,
        );
      }
      endReason = "aborted";
      exitCode = 124;
    } else if (!unexpectedFailure && finalJson?.status === "done") {
      endReason = "answer";
      exitCode = 0;
    } else {
      endReason = "error";
      exitCode = 1;
    }

    let wroteOut = false;
    if (parsed.out !== undefined && typeof finalJson?.result === "string") {
      const writeErr = writeSafeOutFile(
        parsed.out,
        parsed.dir,
        dirReal,
        finalJson.result,
      );
      if (writeErr !== null) {
        fail(writeErr, 1);
        exitCode = 1;
        endReason = "error";
      } else {
        wroteOut = true;
      }
    }

    const effectiveStatus =
      typeof finalJson?.status === "string"
        ? finalJson.status
        : abortedSignal !== null
          ? "aborted"
          : timedOut
            ? "timeout"
            : "failed";
    const effectiveReason =
      typeof finalJson?.reason === "string"
        ? finalJson.reason
        : abortedSignal !== null
          ? abortedSignal
          : timedOut
            ? "timeout"
            : null;
    const headerLines: string[] = [];
    if (pendingId !== undefined) headerLines.push(`delegation: ${pendingId}`);
    headerLines.push(`handle: ${handle}`);
    headerLines.push(`status: ${effectiveStatus}`);
    headerLines.push(`mode: ${parsed.mode}`);
    if (effectiveReason !== null)
      headerLines.push(`reason: ${effectiveReason}`);
    const wtLine = formatWorktreeLine(finalJson?.worktree);
    if (wtLine !== null) headerLines.push(wtLine);
    if (wroteOut && parsed.out !== undefined) {
      headerLines.push(`out: ${parsed.out}`);
    }
    io.stdout.write(`${headerLines.join("\n")}\n`);
    if (
      parsed.out === undefined &&
      typeof finalJson?.result === "string" &&
      finalJson.result.trimEnd().length > 0
    ) {
      io.stdout.write(`\n${finalJson.result.trimEnd()}\n`);
    }

    return exitCode;
  } finally {
    detachAbort();
    if (
      store !== null &&
      pendingId !== undefined &&
      startedAtMs !== undefined
    ) {
      const startMs = startedAtMs;
      const endMs = deps.now();
      updatePending(store, pendingId, (current) =>
        current.closedAt !== null
          ? null
          : {
              ...current,
              closedAt: new Date(endMs).toISOString(),
              endReason,
              durationMs: Math.max(0, endMs - startMs),
            },
      );
      io.stderr.write(
        `[delegation] ${pendingId} (${parsed.harness}/${displayModel(parsed.model)}/${parsed.effort}) 完了。delegation record ${pendingId} --kind <k> --size <S|M|L> --verdict <v> --reworks <回数> で記録\n`,
      );
    }
  }
}
