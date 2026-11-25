/**
 * offload-run core: the decisions of the sandboxed check runner, kept apart
 * from the entrance (offload-run.ts) so they can be tested without starting
 * anything. It depends on exposure-rules.ts, not on offload.ts.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsc,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { constants } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  matchesDeny,
  type ExposureRules,
  type RulesLoad,
} from "./exposure-rules.ts";

// ---- arguments and the exit contract --------------------------------------

export const CHECK_COMMANDS = [
  "test",
  "typecheck",
  "lint",
  "fmt",
  "fmt-diff",
] as const;
export type CheckCommand = (typeof CHECK_COMMANDS)[number];

export const READ_COMMANDS = [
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
export type ReadCommand = (typeof READ_COMMANDS)[number];

export type ParsedArgs =
  | { ok: true; kind: "check"; command: CheckCommand }
  | { ok: true; kind: "read"; command: ReadCommand; argv: string[] }
  | { ok: false; code: 64; reason: string };

const usage = (reason: string): ParsedArgs => ({
  ok: false,
  code: 64,
  reason,
});

function isCheckCommand(value: string): value is CheckCommand {
  return (CHECK_COMMANDS as readonly string[]).includes(value);
}

function isReadCommand(value: string): value is ReadCommand {
  return (READ_COMMANDS as readonly string[]).includes(value);
}

// A sed `w` / `W` command (`w file`, `s/a/b/w file`, `/x/w file`,
// `w/dev/stdout`) at the start of a script, after a separator, or after the
// closing delimiter of an `s` command. A bare `w` inside a path such as
// `src/web/x.ts` is not followed by a space or `/dev/`, so it does not match.
const SED_WRITE_COMMAND = /(^|[\s;{}!\d$,/])[wW]\s*(\/dev\/|\s\S)/;

function checkSedArgv(argv: readonly string[]): string | null {
  let quiet = false;
  for (const arg of argv) {
    if (arg === "--quiet" || arg === "--silent") quiet = true;
    if (/^-[A-Za-z]+$/.test(arg)) {
      if (arg.includes("n")) quiet = true;
      if (arg.includes("i")) return "sed -i は使えない";
    }
    if (arg.startsWith("--in-place")) return "sed --in-place は使えない";
    const script = arg.startsWith("--expression=")
      ? arg.slice("--expression=".length)
      : arg.startsWith("-e") && arg.length > 2
        ? arg.slice(2)
        : arg.startsWith("-")
          ? null
          : arg;
    if (script !== null && SED_WRITE_COMMAND.test(script)) {
      return "sed の w コマンドは使えない";
    }
  }
  return quiet ? null : "sed は -n が必要である";
}

/**
 * Parse the argv after `offload-run`. Anything the contract does not name is
 * a usage error: there are no flags and no environment variables that change
 * the mode or the target, so a caller cannot widen what a run may do.
 */
export function parseOffloadRunArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (command === undefined) return usage("サブコマンドが必要である");
  if (isCheckCommand(command)) {
    return rest.length === 0
      ? { ok: true, kind: "check", command }
      : usage(`${command} は追加の引数を受けない`);
  }
  if (isReadCommand(command)) {
    if (command === "sed") {
      const reason = checkSedArgv(rest);
      if (reason !== null) return usage(reason);
    }
    return { ok: true, kind: "read", command, argv: rest };
  }
  return usage("知らないサブコマンド");
}

export type ExitReason =
  | "pass"
  | "check-failed"
  | "no-script"
  | "usage"
  | "rejected"
  | "busy"
  | "timeout"
  | "output-cap"
  | "edit-deny"
  | "incomplete"
  | "passthrough";

export type ExitResult = { code: number; reason: ExitReason };

/** The notes that exist today; readers ignore the ones they do not know. */
export type ExitNote = "tmpfs-full" | "oom";

/** When several exit codes apply, the first of these wins. */
export const EXIT_PRIORITY = [70, 124, 71, 72, 1] as const;

/** Pick the one exit result of a check run: 70 > 124 > 71 > 72 > 1, else pass. */
export function pickExit(candidates: readonly ExitResult[]): ExitResult {
  for (const code of EXIT_PRIORITY) {
    const hit = candidates.find((c) => c.code === code);
    if (hit !== undefined) return { code: hit.code, reason: hit.reason };
  }
  return { code: 0, reason: "pass" };
}

/** The machine-readable last stderr line: `offload-run: <code> <reason> [<note> ...]`. */
export function formatResultLine(
  code: number,
  reason: ExitReason,
  notes: readonly ExitNote[] = [],
): string {
  return ["offload-run:", String(code), reason, ...notes].join(" ");
}

export type ParsedResultLine = {
  code: number;
  reason: string;
  notes: string[];
};

/** Read the last non-empty line of a stderr text; null if it is not a result line. */
export function parseResultLine(text: string): ParsedResultLine | null {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const last = lines[lines.length - 1];
  if (last === undefined) return null;
  const m = /^offload-run: (\d+) (\S+)((?: \S+)*)$/.exec(last);
  if (m === null) return null;
  return {
    code: Number(m[1]),
    reason: m[2] as string,
    notes: (m[3] as string).split(" ").filter((s) => s !== ""),
  };
}

// ---- check scripts and the runtime ----------------------------------------

export type PackageManager = "bun" | "pnpm" | "npm";
export type ToolName = "node" | "bun" | "pnpm" | "npm";
/** Resolve a tool to the realpath of its executable, or null. Never a shell function or shim name. */
export type ToolResolver = (tool: ToolName) => string | null;

/** The package.json script each check subcommand runs. */
export const SCRIPT_NAMES: Record<CheckCommand, string> = {
  test: "test",
  typecheck: "typecheck",
  lint: "lint",
  fmt: "format",
  "fmt-diff": "format",
};

/** bun.lock / bun.lockb -> bun, pnpm-lock.yaml -> pnpm, package-lock.json -> npm, none -> npm. */
export function detectPackageManager(
  lockfiles: Iterable<string>,
): PackageManager {
  const names = new Set(lockfiles);
  if (names.has("bun.lock") || names.has("bun.lockb")) return "bun";
  if (names.has("pnpm-lock.yaml")) return "pnpm";
  return "npm";
}

export type CheckPlan =
  | {
      ok: true;
      pm: PackageManager;
      scriptName: string;
      /** Absolute executable first; no shell is involved. */
      argv: string[];
      /** The resolved tools the run needs, for the list of host paths to show. */
      tools: Partial<Record<ToolName, string>>;
    }
  | { ok: false; code: 65 | 70; reason: string };

/**
 * Decide what a check subcommand runs. `pkg` is the parsed package.json of the
 * work tree (null when it has none). node is required for npm and pnpm, which
 * start through it; bun starts without it, so a missing node is not fatal
 * there (the scripts that need it fail inside the sandbox, as 1).
 */
export function planCheckRun(
  command: CheckCommand,
  pkg: unknown,
  lockfiles: Iterable<string>,
  resolve: ToolResolver,
): CheckPlan {
  const pkgObject =
    typeof pkg === "object" && pkg !== null && !Array.isArray(pkg)
      ? (pkg as Record<string, unknown>)
      : undefined;
  let scriptName = SCRIPT_NAMES[command];
  // The repo may name another script of its own scripts for a subcommand
  // (package.json is editDeny, so it is fixed at start).
  const override = pkgObject?.["offload-run"];
  if (
    typeof override === "object" &&
    override !== null &&
    !Array.isArray(override)
  ) {
    const key = scriptName; // test / typecheck / lint / format
    if (Object.hasOwn(override, key)) {
      const named = (override as Record<string, unknown>)[key];
      if (typeof named !== "string") {
        return {
          ok: false,
          code: 70,
          reason: `package.json の offload-run.${key} が文字列ではない`,
        };
      }
      scriptName = named;
    }
  }
  const scripts = pkgObject?.scripts;
  const hasScript =
    typeof scripts === "object" &&
    scripts !== null &&
    !Array.isArray(scripts) &&
    typeof (scripts as Record<string, unknown>)[scriptName] === "string";
  if (!hasScript) {
    return {
      ok: false,
      code: 65,
      reason: `package.json に scripts.${scriptName} がない`,
    };
  }
  const pm = detectPackageManager(lockfiles);
  const exe = resolve(pm);
  if (exe === null) {
    return { ok: false, code: 70, reason: `${pm} の実体を解決できない` };
  }
  const node = resolve("node");
  if (node === null && pm !== "bun") {
    return { ok: false, code: 70, reason: "node の実体を解決できない" };
  }
  const tools: Partial<Record<ToolName, string>> = { [pm]: exe };
  if (node !== null) tools.node = node;
  return { ok: true, pm, scriptName, argv: [exe, "run", scriptName], tools };
}

/** The first executable regular file called `name` on `pathEnv`, as a realpath; relative PATH entries are ignored. */
export function findOnPath(name: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(":")) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsc.X_OK);
      return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The directory that holds a tool's install: the parent of the nearest `bin`
 * ancestor of its executable, else the executable's own directory.
 */
export function installDirOf(realExe: string): string {
  const parts = realExe.split(sep);
  for (let i = parts.length - 2; i > 0; i--) {
    if (parts[i] === "bin") return parts.slice(0, i).join(sep) || sep;
  }
  return dirname(realExe);
}

/** Every install dir of the resolved tools, once each, in tool order. */
export function execEnvDirs(
  tools: Partial<Record<ToolName, string>>,
): string[] {
  const dirs: string[] = [];
  for (const exe of Object.values(tools)) {
    if (exe === undefined) continue;
    const dir = installDirOf(exe);
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

// ---- checks before anything starts -----------------------------------------

/** The /etc entries the sandbox shows (provisional; T8 fixes the list). */
export const DEFAULT_ETC_ITEMS = [
  "alternatives",
  "ssl",
  "ca-certificates",
  "passwd",
  "group",
  "localtime",
  "nsswitch.conf",
  "hosts",
] as const;

const SCAN_SKIPPED_NAMES = new Set(["node_modules", ".git"]);

function within(parent: string, child: string): boolean {
  return (
    child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`)
  );
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

/** `/proc/self/mountinfo` field 5, with the kernel's octal escapes decoded. */
function mountPoints(mountinfo: string): string[] {
  const points: string[] = [];
  for (const line of mountinfo.split("\n")) {
    const raw = line.split(" ")[4];
    if (raw === undefined || !raw.startsWith("/")) continue;
    points.push(
      raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
        String.fromCharCode(Number.parseInt(oct, 8)),
      ),
    );
  }
  return points;
}

/** Mount points strictly below `root` (the tree being a mount point itself is fine). */
export function findMountsBelow(mountinfo: string, root: string): string[] {
  return mountPoints(mountinfo).filter((p) => p !== root && within(root, p));
}

/**
 * The `packages` list of a pnpm-workspace.yaml: block (`- x`) or flow
 * (`["x"]`) form, quotes and trailing comments allowed. null when an item
 * cannot be read. A file without `packages:` declares nothing.
 */
export function parsePnpmWorkspaceYaml(text: string): string[] | null {
  const unquote = (raw: string): string | null => {
    const s = raw.trim();
    const q = s[0];
    if (q === '"' || q === "'") {
      return s.length >= 2 && s.endsWith(q) ? s.slice(1, -1) : null;
    }
    if (s === "" || /["']/.test(s)) return null;
    return s;
  };
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^packages\s*:/.test(l));
  if (start < 0) return [];
  const inline = (lines[start] as string)
    .replace(/^packages\s*:/, "")
    .replace(/\s+#.*$/, "")
    .trim();
  const out: string[] = [];
  if (inline !== "") {
    if (!inline.startsWith("[") || !inline.endsWith("]")) return null;
    const body = inline.slice(1, -1).trim();
    if (body === "") return [];
    for (const part of body.split(",")) {
      const item = unquote(part);
      if (item === null) return null;
      out.push(item);
    }
    return out;
  }
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const m = /^\s+-\s+(.*)$/.exec(line);
    if (m === null) return null;
    const item = unquote((m[1] as string).replace(/\s+#.*$/, ""));
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

type WorkspacePatterns =
  | { ok: true; include: string[]; exclude: string[] }
  | { ok: false; reason: string };

function readWorkspacePatterns(root: string): WorkspacePatterns {
  const patterns: string[] = [];
  const pkgPath = join(root, "package.json");
  try {
    const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    const ws =
      typeof pkg === "object" && pkg !== null
        ? (pkg as Record<string, unknown>).workspaces
        : undefined;
    const list = Array.isArray(ws)
      ? ws
      : typeof ws === "object" && ws !== null
        ? (ws as Record<string, unknown>).packages
        : ws === undefined
          ? []
          : null;
    if (!Array.isArray(list) || !list.every((p) => typeof p === "string")) {
      return {
        ok: false,
        reason: "package.json の workspaces の形式を読めない",
      };
    }
    patterns.push(...(list as string[]));
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") {
      return { ok: false, reason: "package.json を読めない" };
    }
  }
  try {
    const yaml = parsePnpmWorkspaceYaml(
      readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
    );
    if (yaml === null) {
      return {
        ok: false,
        reason: "pnpm-workspace.yaml の packages の形式を読めない",
      };
    }
    patterns.push(...yaml);
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") {
      return { ok: false, reason: "pnpm-workspace.yaml を読めない" };
    }
  }
  const include: string[] = [];
  const exclude: string[] = [];
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw)
      .replace(/^(\.\/)+/, "")
      .replace(/\/+$/, "");
    if (
      pattern === "" ||
      isAbsolute(pattern) ||
      pattern.split("/").includes("..")
    ) {
      return {
        ok: false,
        reason: `workspace のパターンが作業ツリーの外を指す: ${raw}`,
      };
    }
    (negated ? exclude : include).push(pattern);
  }
  return { ok: true, include, exclude };
}

function segmentRegExp(segment: string): RegExp {
  const escaped = segment
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

/** Directories (relative, `/`-joined) matching a workspace glob; symlinks are listed so they can be refused. */
function expandWorkspaceGlob(root: string, pattern: string): Set<string> {
  const found = new Set<string>();
  const walk = (relDir: string, segs: readonly string[]): void => {
    const [seg, ...rest] = segs;
    if (seg === undefined) {
      if (relDir !== "") found.add(relDir);
      return;
    }
    if (seg === "**") {
      walk(relDir, rest);
      for (const child of childDirs(relDir)) walk(child, segs);
      return;
    }
    if (!/[*?]/.test(seg)) {
      const child = relDir === "" ? seg : `${relDir}/${seg}`;
      if (SCAN_SKIPPED_NAMES.has(seg)) return;
      try {
        lstatSync(join(root, child));
      } catch {
        return;
      }
      walk(child, rest);
      return;
    }
    const re = segmentRegExp(seg);
    for (const child of childDirs(relDir)) {
      const name = child.slice(child.lastIndexOf("/") + 1);
      if (re.test(name)) walk(child, rest);
    }
  };
  const childDirs = (relDir: string): string[] => {
    try {
      return readdirSync(join(root, relDir), { withFileTypes: true })
        .filter(
          (d) =>
            (d.isDirectory() || d.isSymbolicLink()) &&
            !SCAN_SKIPPED_NAMES.has(d.name),
        )
        .map((d) => (relDir === "" ? d.name : `${relDir}/${d.name}`));
    } catch {
      return [];
    }
  };
  walk("", pattern.split("/"));
  return found;
}

export type NodeModulesPlan =
  | { ok: true; binds: string[] }
  | { ok: false; reason: string };

/**
 * The node_modules directories a check run may bind read-only: the one at the
 * root of the tree and those directly under a declared workspace. A
 * workspace, and each directory above it, must be a real directory inside the
 * tree that readDeny does not name; a node_modules must be a real directory.
 * Its contents are not checked by name (a package can carry a file called
 * `.env` or `credentials.js` that is not a secret). A node_modules that does
 * not exist is skipped.
 */
export function planNodeModulesBinds(root: string): NodeModulesPlan {
  const patterns = readWorkspacePatterns(root);
  if (!patterns.ok) return patterns;
  const excluded = new Set<string>();
  for (const p of patterns.exclude) {
    for (const d of expandWorkspaceGlob(root, p)) excluded.add(d);
  }
  const workspaces = new Set<string>();
  for (const p of patterns.include) {
    for (const d of expandWorkspaceGlob(root, p)) {
      if (excluded.has(d)) continue;
      try {
        if (statSync(join(root, d, "package.json")).isFile()) workspaces.add(d);
      } catch {
        // no package.json: a directory the pattern matched, not a workspace
      }
    }
  }
  const binds: string[] = [];
  for (const ws of ["", ...[...workspaces].sort()]) {
    const refusal = checkWorkspaceDir(root, ws);
    if (refusal !== null) return { ok: false, reason: refusal };
    const nm = ws === "" ? "node_modules" : `${ws}/node_modules`;
    let st;
    try {
      st = lstatSync(join(root, nm));
    } catch (e) {
      if (errnoCode(e) === "ENOENT") continue;
      return { ok: false, reason: `${nm} を調べられない` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, reason: `${nm} が symlink` };
    }
    if (!st.isDirectory()) {
      return { ok: false, reason: `${nm} が dir でない` };
    }
    binds.push(nm);
  }
  return { ok: true, binds };
}

/** A reason when the workspace dir (or the root, "") may not have a node_modules bound under it. */
function checkWorkspaceDir(root: string, ws: string): string | null {
  if (ws === "") return null;
  let cur = root;
  const parts = ws.split("/");
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i] as string);
    const here = parts.slice(0, i + 1).join("/");
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return `workspace ${ws} を調べられない`;
    }
    if (st.isSymbolicLink())
      return `workspace ${ws} の経路に symlink がある: ${here}`;
    if (!st.isDirectory())
      return `workspace ${ws} の経路に dir でないものがある: ${here}`;
  }
  let real: string;
  try {
    real = realpathSync(join(root, ws));
  } catch {
    return `workspace ${ws} を解決できない`;
  }
  if (real === root || !within(root, real)) {
    return `workspace ${ws} が作業ツリーの外にある`;
  }
  if (matchesDeny(ws, "read")) return `workspace ${ws} は読み取り拒否の対象`;
  return null;
}

/** Every host path the sandbox shows: /usr, each /etc item and the runtime install dirs. */
export function hostExposurePaths(
  execDirs: readonly string[],
  etcItems: readonly string[] = DEFAULT_ETC_ITEMS,
): string[] {
  return ["/usr", ...etcItems.map((i) => `/etc/${i}`), ...execDirs];
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The first shown host path that is under, over, or equal to the tree, or null. */
export function findHostOverlap(
  root: string,
  hostPaths: readonly string[],
): string | null {
  for (const host of hostPaths) {
    // Both spellings are compared: where a shown path is a symlink (/etc ->
    // /private/etc), a root spelled through the link only overlaps the
    // unresolved host path, while a canonical root only overlaps the real one.
    const real = realOrSelf(host);
    if (
      within(root, host) ||
      within(host, root) ||
      within(root, real) ||
      within(real, root)
    ) {
      return host;
    }
  }
  return null;
}

export type PreflightInput = {
  /** realpath of the work tree. */
  root: string;
  kind: "check" | "read";
  /** Text of /proc/self/mountinfo; null when it could not be read. */
  mountinfo: string | null;
  rules: RulesLoad;
  /** Install dirs of the resolved tools (execEnvDirs). */
  execDirs: readonly string[];
  etcItems?: readonly string[];
};

export type PreflightResult =
  | { ok: true; nodeModulesBinds: string[]; hostPaths: string[] }
  | { ok: false; code: 70; reason: string };

/**
 * Everything that can be refused before a copy is made. Any state that cannot
 * be judged (no mountinfo, broken rules, an unreadable dir) is a refusal.
 */
export function runPreflight(input: PreflightInput): PreflightResult {
  const refuse = (reason: string): PreflightResult => ({
    ok: false,
    code: 70,
    reason,
  });
  if (!input.rules.ok) return refuse(`ルールを読めない: ${input.rules.reason}`);
  if (input.mountinfo === null) return refuse("mountinfo を読めない");
  const mounts = findMountsBelow(input.mountinfo, input.root);
  if (mounts.length > 0) {
    return refuse(`作業ツリーの中に別の mount がある: ${mounts[0]}`);
  }
  const hostPaths = hostExposurePaths(input.execDirs, input.etcItems);
  const overlap = findHostOverlap(input.root, hostPaths);
  if (overlap !== null) {
    return refuse(`作業ツリーが sandbox に見せる場所と重なる: ${overlap}`);
  }
  if (input.kind === "read") {
    return { ok: true, nodeModulesBinds: [], hostPaths };
  }
  const plan = planNodeModulesBinds(input.root);
  if (!plan.ok) return refuse(plan.reason);
  return { ok: true, nodeModulesBinds: plan.binds, hostPaths };
}

// ---- the throwaway copy ----------------------------------------------------

/** Split `git ls-files -z` output into unique paths, in first-seen order. */
export function parseGitFileList(nulSeparated: string): string[] {
  const seen = new Set<string>();
  for (const p of nulSeparated.split("\0")) if (p !== "") seen.add(p);
  return [...seen];
}

/** The listed paths minus anything readDeny names and anything under a `.git`. */
export function selectCopyPaths(paths: readonly string[]): string[] {
  return paths.filter(
    (p) => !p.split("/").includes(".git") && !matchesDeny(p, "read"),
  );
}

export type CopyLimits = { maxFiles: number; maxBytes: number };

/** Kept below the work tmpfs so that the copy leaves room for outputs. */
export const DEFAULT_COPY_LIMITS: CopyLimits = {
  maxFiles: 20000,
  maxBytes: 256 * 1024 * 1024,
};

export type CopyResult =
  | {
      ok: true;
      files: number;
      symlinks: number;
      bytes: number;
      skipped: { path: string; reason: string }[];
    }
  | { ok: false; code: 70; reason: string };

type CopyEntry =
  | { kind: "file"; path: string; size: number }
  | { kind: "symlink"; path: string; text: string };

/**
 * Copy the listed paths of the work tree at `root` into `dest`.
 *
 * Regular files with a hard link count above 1 refuse the whole copy: the
 * copy would share an inode with something outside the tree. A symlink is
 * copied as a symlink only when it resolves, inside the tree, to something
 * readDeny does not name; any other symlink, a path under a directory that
 * is now a symlink, a deleted file and special files are skipped and listed.
 * Nothing is written before every entry has passed and the limits hold.
 */
export function copyWorktree(
  root: string,
  dest: string,
  paths: readonly string[],
  limits: CopyLimits = DEFAULT_COPY_LIMITS,
): CopyResult {
  const refuse = (reason: string): CopyResult => ({
    ok: false,
    code: 70,
    reason,
  });
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return refuse("作業ツリーを解決できない");
  }
  const parentOk = new Map<string, boolean>();
  const parentIsPlain = (dir: string): boolean => {
    if (dir === ".") return true;
    const known = parentOk.get(dir);
    if (known !== undefined) return known;
    let ok = false;
    try {
      ok = realpathSync(join(realRoot, dir)) === join(realRoot, dir);
    } catch {
      ok = false;
    }
    parentOk.set(dir, ok);
    return ok;
  };

  const entries: CopyEntry[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const hardlinked: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    if (isAbsolute(path) || path.split("/").includes("..")) {
      skipped.push({ path, reason: "作業ツリーの相対パスでない" });
      continue;
    }
    if (!parentIsPlain(dirname(path))) {
      skipped.push({ path, reason: "親が symlink かツリーの外" });
      continue;
    }
    const abs = join(realRoot, path);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      skipped.push({ path, reason: "作業ツリーにない" });
      continue;
    }
    if (st.isSymbolicLink()) {
      const entry = symlinkEntry(realRoot, path);
      if (typeof entry === "string") skipped.push({ path, reason: entry });
      else entries.push(entry);
    } else if (st.isFile()) {
      if (st.nlink > 1) {
        hardlinked.push(path);
        continue;
      }
      bytes += st.size;
      entries.push({ kind: "file", path, size: st.size });
    } else {
      skipped.push({ path, reason: "通常ファイルでも symlink でもない" });
    }
  }
  if (hardlinked.length > 0) {
    return refuse(
      `ハードリンク数が 2 以上のファイルがある: ${hardlinked.slice(0, 5).join(", ")}`,
    );
  }
  if (entries.length > limits.maxFiles) {
    return refuse(`写すファイルが ${limits.maxFiles} を超える`);
  }
  if (bytes > limits.maxBytes) {
    return refuse(`写す合計が ${limits.maxBytes} バイトを超える`);
  }

  let files = 0;
  let symlinks = 0;
  let copiedBytes = 0;
  for (const entry of entries) {
    const target = join(dest, entry.path);
    mkdirSync(dirname(target), { recursive: true });
    if (entry.kind === "symlink") {
      symlinkSync(entry.text, target);
      symlinks++;
      continue;
    }
    // O_NOFOLLOW and a check on the open descriptor: the path may have been
    // swapped for a symlink or gained a hard link since it was listed.
    let fd: number | undefined;
    try {
      fd = openSync(join(realRoot, entry.path), fsc.O_RDONLY | fsc.O_NOFOLLOW);
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink > 1) {
        return refuse(`写す間に変わった: ${entry.path}`);
      }
      copiedBytes += st.size;
      if (copiedBytes > limits.maxBytes) {
        return refuse(`写す合計が ${limits.maxBytes} バイトを超える`);
      }
      writeFileSync(target, readFileSync(fd), { mode: st.mode & 0o777 });
      files++;
    } catch {
      return refuse(`写せなかった: ${entry.path}`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return { ok: true, files, symlinks, bytes: copiedBytes, skipped };
}

/** The symlink to copy, or the reason it is skipped. */
function symlinkEntry(realRoot: string, path: string): CopyEntry | string {
  const abs = join(realRoot, path);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return "リンク先がない";
  }
  if (real === realRoot || !within(realRoot, real)) {
    return "リンク先が作業ツリーの外";
  }
  const rel = relative(realRoot, real);
  if (rel.split("/").includes(".git") || matchesDeny(rel, "read")) {
    return "リンク先が読み取り拒否の対象";
  }
  let text: string;
  try {
    text = readlinkSync(abs);
  } catch {
    return "リンクを読めない";
  }
  if (isAbsolute(text)) text = relative(dirname(abs), real);
  return { kind: "symlink", path, text };
}

// ---- the sandbox: limits, bwrap arguments, the launcher ---------------------

export type TmpfsLimit = {
  /** Total bytes the kernel lets the tmpfs hold. */
  bytes: number;
  /** Entries (files, directories, symlinks) a script can create in it. */
  files: number;
};

export type SandboxLimits = {
  timeMs: number;
  /** RLIMIT_NPROC: tasks (threads count) in the sandbox's user. */
  maxProcesses: number;
  /**
   * cgroup MemoryMax of the whole run: the processes' memory and the pages of
   * the three tmpfs. Reaching it stops the run (OOM), see decideOutcome.
   */
  memoryMaxBytes: number;
  /** RLIMIT_FSIZE: the largest file one process can write. */
  maxFileBytes: number;
  /** RLIMIT_NOFILE. */
  maxOpenFiles: number;
  stdoutBytes: number;
  stderrBytes: number;
  work: TmpfsLimit;
  home: TmpfsLimit;
  tmp: TmpfsLimit;
};

const MIB = 1024 * 1024;

/**
 * About twice what `bun run test` of this repo needed inside the sandbox
 * (T8, research.md). `memoryMaxBytes` is the cgroup peak of that run (about
 * 1.76 GiB, tmpfs pages included) plus headroom, 3 GiB: with the slots below
 * the worst case is 6 GiB of the host's 11.7 GiB, and two runs at once were
 * seen to take about 1.9 GiB.
 */
export const DEFAULT_LIMITS: SandboxLimits = {
  timeMs: 120_000,
  maxProcesses: 1024,
  memoryMaxBytes: 3072 * MIB,
  maxFileBytes: 2048 * MIB,
  maxOpenFiles: 256,
  stdoutBytes: 8 * MIB,
  stderrBytes: 8 * MIB,
  work: { bytes: 512 * MIB, files: 50_000 },
  home: { bytes: 32 * MIB, files: 5_000 },
  tmp: { bytes: 128 * MIB, files: 20_000 },
};

/** Concurrent runs one user may have; the host-wide memory bound is this times memoryMaxBytes (T8). */
export const DEFAULT_SLOTS = 2;

export const SANDBOX_WORK = "/work";
export const SANDBOX_HOME = "/home/sandbox";
export const SANDBOX_TMP = "/tmp";

/**
 * Mount options for one tmpfs. The root directory of a tmpfs takes one inode,
 * so `nr_inodes` is files + 1 for a script to be able to create `files` entries.
 */
export function tmpfsOptions(limit: TmpfsLimit): string {
  return `size=${limit.bytes},nr_inodes=${limit.files + 1},mode=0700,nosuid,nodev`;
}

/** prlimit arguments for the command inside the sandbox. */
export function prlimitArgs(limits: SandboxLimits): string[] {
  return [
    `--nproc=${limits.maxProcesses}`,
    `--fsize=${limits.maxFileBytes}`,
    `--nofile=${limits.maxOpenFiles}`,
    // Soft limit only ("0:"): a bare 0 would lower the hard limit as well and
    // a script could then not even raise its own `ulimit -c`.
    "--core=0:",
  ];
}

/** PATH inside the sandbox; a check run puts the copy's node_modules/.bin first. */
export function buildSandboxPath(
  mode: "check" | "read",
  toolBinDirs: readonly string[],
): string {
  const dirs =
    mode === "check"
      ? [`${SANDBOX_WORK}/node_modules/.bin`, ...toolBinDirs]
      : [];
  return [...dirs, "/usr/bin", "/bin"].join(":");
}

/** `LANG` for the sandbox: the caller's when it looks like a locale name, else C.UTF-8. */
export function pickLang(lang: string | undefined): string {
  return lang !== undefined && /^[A-Za-z0-9_.@-]{1,64}$/.test(lang)
    ? lang
    : "C.UTF-8";
}

export type BwrapInput = {
  mode: "check" | "read";
  /** Host directory with the `work`, `home` and `tmp` mount points. */
  stage: string;
  /** Host directory with the copy; a read run shows it read-only as /work. */
  material: string;
  /** Real work tree, only the source of the node_modules binds. */
  root: string;
  /** Host install dirs (or single executables) shown read-only at the same path. */
  execPaths: readonly string[];
  etcItems: readonly string[];
  /** Top-level symlinks of the host that point into /usr (name -> target), e.g. bin -> usr/bin. */
  topLinks: Readonly<Record<string, string>>;
  /** node_modules directories (relative to the tree) a check run binds read-only. */
  nodeModules: readonly string[];
  uid: number;
  gid: number;
  lang: string;
  toolBinDirs: readonly string[];
  /**
   * The package manager of a check run. pnpm gets `pnpm_config_pm_on_fail=ignore`:
   * when `packageManager` pins another pnpm version, pnpm would try to fetch
   * it over the network and hang in a sandbox that has none.
   */
  packageManager?: PackageManager | null;
  /** Absolute executable first. */
  command: readonly string[];
  limits: SandboxLimits;
};

/**
 * The bwrap arguments. Nothing of the host is shown beyond /usr, the listed
 * /etc items, the runtime paths, the copy and the node_modules binds; the
 * writable places are the three tmpfs the launcher mounts.
 */
export function buildBwrapArgs(input: BwrapInput): string[] {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--cap-drop",
    "ALL",
    "--uid",
    String(input.uid),
    "--gid",
    String(input.gid),
    "--clearenv",
    "--die-with-parent",
    "--new-session",
    "--disable-userns",
    "--assert-userns-disabled",
    "--json-status-fd",
    "3",
    "--ro-bind",
    "/usr",
    "/usr",
  ];
  for (const [name, target] of Object.entries(input.topLinks)) {
    args.push("--symlink", target, `/${name}`);
  }
  for (const item of input.etcItems) {
    args.push("--ro-bind-try", `/etc/${item}`, `/etc/${item}`);
  }
  args.push("--proc", "/proc", "--dev", "/dev");
  for (const p of input.execPaths) args.push("--ro-bind", p, p);
  if (input.mode === "check") {
    args.push("--bind", join(input.stage, "work"), SANDBOX_WORK);
    for (const nm of input.nodeModules) {
      args.push("--ro-bind", join(input.root, nm), `${SANDBOX_WORK}/${nm}`);
    }
  } else {
    args.push("--ro-bind", input.material, SANDBOX_WORK);
  }
  args.push(
    "--bind",
    join(input.stage, "home"),
    SANDBOX_HOME,
    "--bind",
    join(input.stage, "tmp"),
    SANDBOX_TMP,
    "--chdir",
    SANDBOX_WORK,
    "--setenv",
    "HOME",
    SANDBOX_HOME,
    "--setenv",
    "PATH",
    buildSandboxPath(input.mode, input.toolBinDirs),
    "--setenv",
    "LANG",
    input.lang,
    "--setenv",
    "TMPDIR",
    SANDBOX_TMP,
  );
  if (input.packageManager === "pnpm") {
    args.push("--setenv", "pnpm_config_pm_on_fail", "ignore");
  }
  args.push(
    "/usr/bin/prlimit",
    ...prlimitArgs(input.limits),
    "--",
    "/usr/bin/sh",
    // fd 3 is bwrap's status pipe; the command must not hold it.
    "-c",
    'exec 3>&-; exec "$@"',
    "sh",
    ...input.command,
  );
  return args;
}

/**
 * Runs inside a user + mount namespace created by `unshare -Urm`: mounts the
 * size- and inode-limited tmpfs, copies the material into the work one, runs
 * bwrap, and after the sandbox is gone reports which tmpfs were full. Fixed
 * text; every variable part arrives as a positional argument.
 */
export const LAUNCHER_SCRIPT = `
fail() { printf 'offload-run-setup-failed: %s\\n' "$1" >&3; exit 70; }
STAGE=$1; MATERIAL=$2; WORK_OPTS=$3; HOME_OPTS=$4; TMP_OPTS=$5; BWRAP=$6; OUT=$7
shift 7
if [ -n "$WORK_OPTS" ]; then
  mount -t tmpfs -o "$WORK_OPTS" tmpfs "$STAGE/work" || fail mount-work
fi
mount -t tmpfs -o "$HOME_OPTS" tmpfs "$STAGE/home" || fail mount-home
mount -t tmpfs -o "$TMP_OPTS" tmpfs "$STAGE/tmp" || fail mount-tmp
if [ -n "$MATERIAL" ]; then
  cp -a "$MATERIAL/." "$STAGE/work/" || fail copy
fi
"$BWRAP" "$@"
rc=$?
for m in work home tmp; do
  [ -d "$STAGE/$m" ] || continue
  set -- $(stat -f -c '%a %d' "$STAGE/$m" 2>/dev/null)
  if [ "\${1:-1}" = 0 ] || [ "\${2:-1}" = 0 ]; then
    printf 'offload-run-note: tmpfs-full %s\\n' "$m" >&3
  fi
done
if [ -n "$OUT" ] && [ "$rc" = 0 ]; then
  cp -a "$STAGE/work/." "$OUT/" && chmod -R u+rwX "$OUT" || fail copy-out
fi
exit "$rc"
`;

export type LauncherInput = {
  setpriv: string;
  unshare: string;
  sh: string;
  bwrap: string;
  stage: string;
  /** Empty for a read run (no work tmpfs; /work is the read-only copy). */
  material: string;
  workOptions: string;
  homeOptions: string;
  tmpOptions: string;
  /**
   * Host directory the work area is copied into after the sandbox has ended
   * and only when the command exited 0 (fmt, fmt-diff). Empty for none.
   */
  outDir?: string;
  bwrapArgs: readonly string[];
};

/**
 * The whole sandbox command: `setpriv --pdeathsig=kill` makes the chain die
 * with offload-run, `unshare -Urm` is the unprivileged namespace the tmpfs
 * live in (bwrap's --size cannot cap inodes), the launcher does the rest.
 */
export function buildLauncherArgv(input: LauncherInput): {
  exe: string;
  args: string[];
} {
  return {
    exe: input.setpriv,
    args: [
      "--pdeathsig=kill",
      input.unshare,
      "--user",
      "--mount",
      "--map-root-user",
      "--",
      input.sh,
      "-c",
      LAUNCHER_SCRIPT,
      "sh",
      input.stage,
      input.material,
      input.workOptions,
      input.homeOptions,
      input.tmpOptions,
      input.bwrap,
      input.outDir ?? "",
      ...input.bwrapArgs,
    ],
  };
}

export type MemoryScopeInput = {
  systemdRun: string;
  memoryMaxBytes: number;
  command: { exe: string; args: readonly string[] };
};

/**
 * Put a command in a transient systemd user scope with the memory limit.
 * systemd-run execs the command in place, so offload-run supervises the very
 * process that is in the cgroup. `--expand-environment=no` keeps systemd from
 * expanding `$1` and the like in the launcher's arguments (older systemd
 * default to expanding). `MemorySwapMax=0` keeps the run out of swap.
 * `OOMPolicy=kill` stops the whole scope when the kernel kills one process, so
 * the rest cannot go on to report success. `--collect` leaves no failed unit.
 */
export function wrapInMemoryScope(input: MemoryScopeInput): {
  exe: string;
  args: string[];
} {
  return {
    exe: input.systemdRun,
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--expand-environment=no",
      "--collect",
      "-p",
      `MemoryMax=${input.memoryMaxBytes}`,
      "-p",
      "MemorySwapMax=0",
      "-p",
      "OOMPolicy=kill",
      "--",
      input.command.exe,
      ...input.command.args,
    ],
  };
}

export type SandboxStatus = {
  setupFailed: string | null;
  /** bwrap reported the sandbox as started. */
  started: boolean;
  /** The command's exit code as bwrap reported it. */
  exitCode: number | null;
  /** Names of the tmpfs that were full when the sandbox ended. */
  fullTmpfs: string[];
};

/** Read what the launcher and bwrap wrote to the status pipe (fd 3). */
export function parseSandboxStatus(text: string): SandboxStatus {
  const status: SandboxStatus = {
    setupFailed: null,
    started: false,
    exitCode: null,
    fullTmpfs: [],
  };
  for (const line of text.split("\n")) {
    const failed = /^offload-run-setup-failed: (\S+)$/.exec(line);
    if (failed !== null) status.setupFailed = failed[1] as string;
    const full = /^offload-run-note: tmpfs-full (\S+)$/.exec(line);
    if (full !== null) status.fullTmpfs.push(full[1] as string);
    if (/"child-pid"\s*:/.test(line)) status.started = true;
    const exit = /"exit-code"\s*:\s*(\d+)/.exec(line);
    if (exit !== null) status.exitCode = Number(exit[1]);
  }
  return status;
}

export type StopReason = "timeout" | "output-cap";
export type StopEvent = { reason: StopReason; at: number };

/** The reason offload-run stopped the run: the earliest event; at the same time, `timeout`. */
export function pickStopReason(
  events: readonly StopEvent[],
): StopReason | null {
  let best: StopEvent | null = null;
  for (const e of events) {
    if (
      best === null ||
      e.at < best.at ||
      (e.at === best.at && e.reason === "timeout")
    ) {
      best = e;
    }
  }
  return best === null ? null : best.reason;
}

/**
 * A shell reports a command killed by signal N as 128+N, which a command that
 * exits with that number on its own also produces, so the name is a reading
 * of the status, not a fact.
 */
export function signalNameOf(code: number): string | null {
  if (code <= 128 || code > 128 + 64) return null;
  const n = code - 128;
  for (const [name, num] of Object.entries(constants.signals)) {
    if (num === n) return name;
  }
  return null;
}

export type RunOutcome = {
  mode: "check" | "read";
  status: SandboxStatus;
  /** Exit code of the launcher process, the fallback when bwrap reported none. */
  launcherExit: number | null;
  /**
   * The signal that ended the launcher process, when it died of one. Only
   * meaningful when offload-run itself sent none (no stop, no abort).
   */
  launcherSignal?: string | null;
  stop: StopReason | null;
};

/**
 * Signals that end the launcher when the cgroup is stopped for memory: the
 * kernel's group kill sends SIGKILL, systemd's OOMPolicy=kill sends SIGTERM
 * first (both were seen on systemd 255, which one wins is a race).
 */
const OOM_SIGNALS: readonly string[] = ["SIGKILL", "SIGTERM"];

export type Decision = {
  result: ExitResult;
  notes: ExitNote[];
  /** Lines for stderr before the result line. */
  messages: string[];
};

/** Turn what happened into the exit code, reason, notes and messages. */
export function decideOutcome(outcome: RunOutcome): Decision {
  const { status } = outcome;
  const notes: ExitNote[] = status.fullTmpfs.length > 0 ? ["tmpfs-full"] : [];
  const killedBySignal =
    outcome.launcherSignal !== undefined &&
    outcome.launcherSignal !== null &&
    OOM_SIGNALS.includes(outcome.launcherSignal);
  if (status.setupFailed !== null) {
    return {
      result: { code: 70, reason: "rejected" },
      notes,
      messages: [`sandbox を用意できなかった: ${status.setupFailed}`],
    };
  }
  if (outcome.stop !== null) {
    return {
      result: { code: 124, reason: outcome.stop },
      notes,
      messages: [
        outcome.stop === "timeout"
          ? "時間の上限を超えたので停止した"
          : "出力の上限を超えたので停止した",
      ],
    };
  }
  // The one case where a kernel limit changes the exit code: a run stopped for
  // memory is 1 whatever the script's processes reported, because the survivors
  // of a killed process (a parent that exits 0) must not read as success.
  if (killedBySignal) {
    return {
      result: { code: 1, reason: "check-failed" },
      notes: [...notes, "oom"],
      messages: [
        "メモリの上限（MemoryMax）に達したので実行全体を停止した（OOM）",
      ],
    };
  }
  if (!status.started) {
    return {
      result: { code: 70, reason: "rejected" },
      notes,
      messages: ["sandbox を起動できなかった"],
    };
  }
  const code = status.exitCode ?? outcome.launcherExit;
  if (code === null) {
    return {
      result: { code: 70, reason: "rejected" },
      notes,
      messages: ["command の終了コードを取れなかった"],
    };
  }
  const messages: string[] = [];
  if (outcome.mode === "read") {
    return { result: { code, reason: "passthrough" }, notes, messages };
  }
  if (code === 0)
    return { result: { code: 0, reason: "pass" }, notes, messages };
  const signal = signalNameOf(code);
  messages.push(
    signal === null
      ? `script の終了コード: ${code}`
      : `script の終了コード: ${code}（signal ${signal} で死んだ可能性）`,
  );
  return { result: { code: 1, reason: "check-failed" }, notes, messages };
}

// ---- fmt: reading the result, deciding, writing back -------------------------

export type TreeEntry =
  | { kind: "file"; sha256: string; size: number; mode: number }
  | { kind: "symlink"; target: string }
  | { kind: "dir" }
  | { kind: "other" };

/** Relative path -> entry. Directories are listed but never read through a symlink. */
export type TreeSnapshot = Map<string, TreeEntry>;

const HASH_CHUNK = 1 << 20;

function hashFd(fd: number): string {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  for (;;) {
    const n = readSync(fd, buf, 0, HASH_CHUNK, null);
    if (n === 0) break;
    hash.update(buf.subarray(0, n));
  }
  return hash.digest("hex");
}

/** O_NOFOLLOW (and O_NONBLOCK, so a fifo cannot block the open) read open. */
function openNoFollow(path: string): number {
  return openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
}

/**
 * Record the content of a directory without following anything: lstat for
 * every entry, a symlink is kept as its text, a regular file is hashed through
 * a descriptor opened with O_NOFOLLOW and checked with fstat, and anything
 * else (fifo, device, socket) is noted without being opened.
 */
export function snapshotTree(
  dir: string,
  maxEntries = 1_000_000,
): { ok: true; entries: TreeSnapshot } | { ok: false; reason: string } {
  const entries: TreeSnapshot = new Map();
  const walk = (rel: string): string | null => {
    let names: string[];
    try {
      names = readdirSync(rel === "" ? dir : join(dir, rel));
    } catch {
      return `読めない dir: ${rel === "" ? "." : rel}`;
    }
    for (const name of names.sort()) {
      const path = rel === "" ? name : `${rel}/${name}`;
      if (entries.size >= maxEntries) return `項目が ${maxEntries} を超える`;
      const abs = join(dir, path);
      try {
        const st = lstatSync(abs);
        if (st.isDirectory()) {
          entries.set(path, { kind: "dir" });
          const failed = walk(path);
          if (failed !== null) return failed;
        } else if (st.isSymbolicLink()) {
          entries.set(path, { kind: "symlink", target: readlinkSync(abs) });
        } else if (st.isFile()) {
          const fd = openNoFollow(abs);
          try {
            const opened = fstatSync(fd);
            entries.set(
              path,
              opened.isFile()
                ? {
                    kind: "file",
                    sha256: hashFd(fd),
                    size: opened.size,
                    mode: opened.mode & 0o777,
                  }
                : { kind: "other" },
            );
          } finally {
            closeSync(fd);
          }
        } else {
          entries.set(path, { kind: "other" });
        }
      } catch {
        return `読めない項目: ${path}`;
      }
    }
    return null;
  };
  const failed = walk("");
  return failed === null
    ? { ok: true, entries }
    : { ok: false, reason: failed };
}

export type FileAfter = { sha256: string; size: number; mode: number };

export type TreeChange =
  | { path: string; kind: "modified"; beforeSha: string; after: FileAfter }
  | { path: string; kind: "created"; after: FileAfter }
  | { path: string; kind: "deleted" }
  /** Not a regular file after the run, or a symlink changed: never read or written back. */
  | { path: string; kind: "unsupported"; reason: string };

function afterOf(entry: TreeEntry & { kind: "file" }): FileAfter {
  return { sha256: entry.sha256, size: entry.size, mode: entry.mode };
}

function describeEntry(entry: TreeEntry): string {
  switch (entry.kind) {
    case "symlink":
      return "symlink";
    case "dir":
      return "ディレクトリ";
    case "file":
      return "通常ファイル";
    default:
      return "通常ファイルでも symlink でもないもの";
  }
}

/**
 * The paths whose content differs between the copy before the run and the
 * work area after it. Directories alone are not changes (the empty mount
 * points of node_modules appear in the after side); a mode-only change is not
 * one either. Only regular files get `modified` / `created`; everything the
 * run turned into something else is `unsupported`.
 */
export function diffSnapshots(
  before: TreeSnapshot,
  after: TreeSnapshot,
): TreeChange[] {
  const changes: TreeChange[] = [];
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  for (const path of paths) {
    const b = before.get(path);
    const a = after.get(path);
    const bIsPlace = b === undefined || b.kind === "dir";
    const aIsPlace = a === undefined || a.kind === "dir";
    if (bIsPlace && aIsPlace) continue;
    if (b !== undefined && b.kind !== "dir") {
      if (a === undefined || a.kind === "dir") {
        changes.push({ path, kind: "deleted" });
      } else if (b.kind === "file" && a.kind === "file") {
        if (b.sha256 !== a.sha256) {
          changes.push({
            path,
            kind: "modified",
            beforeSha: b.sha256,
            after: afterOf(a),
          });
        }
      } else if (
        b.kind === "symlink" &&
        a.kind === "symlink" &&
        b.target === a.target
      ) {
        // unchanged
      } else {
        changes.push({
          path,
          kind: "unsupported",
          reason: `${describeEntry(b)}が${describeEntry(a)}に替わった`,
        });
      }
      continue;
    }
    // before: absent or a directory; after: something that is not a directory
    if (a === undefined || a.kind === "dir") continue;
    if (a.kind === "file" && b === undefined) {
      changes.push({ path, kind: "created", after: afterOf(a) });
    } else {
      changes.push({
        path,
        kind: "unsupported",
        reason:
          b === undefined
            ? `新しい${describeEntry(a)}`
            : `ディレクトリが${describeEntry(a)}に替わった`,
      });
    }
  }
  return changes;
}

export type WriteOp = {
  path: string;
  op: "replace" | "create";
  /** replace: the hash of the copy the run started from; the tree's file must still have it. */
  beforeSha: string | null;
  afterSha: string;
  afterMode: number;
};

export type SkippedPath = { path: string; reason: string };

export type WriteBackPlan = {
  /** Changed paths that edit-deny names: when any, nothing is written (71). */
  editDenied: string[];
  ops: WriteOp[];
  /** Changes that are never written back (deletes, non-regular files). */
  skipped: SkippedPath[];
};

/** Sort the changes into the edit-deny set, the writable operations and the ones only reported. */
export function planWriteBack(
  changes: readonly TreeChange[],
  isEditDeny: (path: string) => boolean = (p) => matchesDeny(p, "edit"),
): WriteBackPlan {
  const editDenied = changes
    .filter((c) => isEditDeny(c.path))
    .map((c) => c.path);
  if (editDenied.length > 0) return { editDenied, ops: [], skipped: [] };
  const ops: WriteOp[] = [];
  const skipped: SkippedPath[] = [];
  for (const c of changes) {
    if (c.kind === "modified") {
      ops.push({
        path: c.path,
        op: "replace",
        beforeSha: c.beforeSha,
        afterSha: c.after.sha256,
        afterMode: c.after.mode,
      });
    } else if (c.kind === "created") {
      ops.push({
        path: c.path,
        op: "create",
        beforeSha: null,
        afterSha: c.after.sha256,
        afterMode: c.after.mode,
      });
    } else if (c.kind === "deleted") {
      skipped.push({ path: c.path, reason: "削除は書き戻さない" });
    } else {
      skipped.push({ path: c.path, reason: c.reason });
    }
  }
  return { editDenied: [], ops, skipped };
}

/** 71 when edit-deny paths changed, else 72 when anything was left out, else pass. */
export function decideFmtResult(input: {
  editDenied: readonly string[];
  skipped: readonly SkippedPath[];
}): ExitResult {
  return pickExit([
    ...(input.editDenied.length > 0
      ? [{ code: 71, reason: "edit-deny" as const }]
      : []),
    ...(input.skipped.length > 0
      ? [{ code: 72, reason: "incomplete" as const }]
      : []),
  ]);
}

/** A NUL byte in the sampled start of a file: a diff cannot show it. */
export function looksBinary(sample: Buffer): boolean {
  return sample.subarray(0, 8000).includes(0);
}

export type ApplyInput = {
  /** Realpath of the work tree. */
  root: string;
  /** Directory holding the after state (read-only for this step). */
  outDir: string;
  ops: readonly WriteOp[];
  hooks?: {
    /** Test hook: runs after a parent chain is checked, before the write. */
    afterParentCheck?: (path: string) => void;
  };
};

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Write the operations into the work tree. For each one: every directory on
 * the way from the root must be a real directory (not a symlink) whose
 * realpath is itself; a replaced file must be a regular file with link count
 * 1 and still the content the run started from; the bytes come from outDir
 * through O_NOFOLLOW and must hash to what was recorded; they are written to
 * a temp file in the destination directory and moved in with rename (replace)
 * or link (create, which never overwrites).
 */
export function applyWriteBack(input: ApplyInput): {
  written: string[];
  skipped: SkippedPath[];
} {
  const written: string[] = [];
  const skipped: SkippedPath[] = [];
  for (const op of input.ops) {
    const reason = writeOne(input, op);
    if (reason === null) written.push(op.path);
    else skipped.push({ path: op.path, reason });
  }
  return { written, skipped };
}

function writeOne(input: ApplyInput, op: WriteOp): string | null {
  const parts = op.path.split("/");
  if (
    op.path === "" ||
    isAbsolute(op.path) ||
    parts.some((p) => p === "" || p === "." || p === "..")
  ) {
    return "作業ツリーの相対パスでない";
  }
  let parent = input.root;
  for (const part of parts.slice(0, -1)) {
    const next = join(parent, part);
    let st = lstatOrNull(next);
    if (st === null) {
      if (op.op === "replace") return "親が作業ツリーからなくなった";
      try {
        mkdirSync(next, { mode: 0o755 });
      } catch {
        return "親の dir を作れなかった";
      }
      st = lstatOrNull(next);
    }
    if (st === null || !st.isDirectory()) {
      return "親が実の dir でない（symlink に替わった）";
    }
    parent = next;
  }
  try {
    if (realpathSync(parent) !== parent) {
      return "親の realpath が作業ツリーの中の同じ場所でない";
    }
  } catch {
    return "親を解決できなかった";
  }
  input.hooks?.afterParentCheck?.(op.path);

  const base = parts[parts.length - 1] as string;
  const dest = join(parent, base);
  let mode = op.afterMode & 0o777;
  if (op.op === "replace") {
    let fd: number | undefined;
    try {
      fd = openNoFollow(dest);
      const st = fstatSync(fd);
      if (!st.isFile()) return "作業ツリーのパスが通常ファイルでない";
      if (st.nlink !== 1) return "作業ツリーのファイルがハードリンク数 2 以上";
      if (hashFd(fd) !== op.beforeSha) {
        return "走っている間に作業ツリーで変わった";
      }
      mode = st.mode & 0o777;
    } catch {
      return "作業ツリーのファイルを確認できなかった";
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  } else if (lstatOrNull(dest) !== null) {
    return "作業ツリーに同じパスができていた（上書きしない）";
  }

  const tmp = join(
    parent,
    `.offload-run-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  let src: number | undefined;
  let out: number | undefined;
  try {
    src = openNoFollow(join(input.outDir, op.path));
    if (!fstatSync(src).isFile()) return "結果が通常ファイルでない";
    out = openSync(
      tmp,
      fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW,
      0o600,
    );
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(HASH_CHUNK);
    for (;;) {
      const n = readSync(src, buf, 0, HASH_CHUNK, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      let at = 0;
      while (at < n) at += writeSync(out, buf, at, n - at);
    }
    if (hash.digest("hex") !== op.afterSha) {
      closeSync(out);
      out = undefined;
      unlinkSync(tmp);
      return "結果の内容が記録した hash と違う";
    }
    fchmodSync(out, mode);
    closeSync(out);
    out = undefined;
    if (op.op === "replace") {
      renameSync(tmp, dest);
    } else {
      linkSync(tmp, dest);
      unlinkSync(tmp);
    }
    return null;
  } catch (e) {
    if (out !== undefined) closeSync(out);
    if (lstatOrNull(tmp) !== null) {
      try {
        unlinkSync(tmp);
      } catch {
        // left behind; named by its prefix
      }
    }
    const code = errnoCode(e);
    return code === "EEXIST"
      ? "作業ツリーに同じパスができていた（上書きしない）"
      : `書き込めなかった（${code ?? "不明"}）`;
  } finally {
    if (src !== undefined) closeSync(src);
  }
}

/**
 * The work tree's existing paths that edit-deny names (`.git`, `.github`,
 * package.json, .env, ...), as relative paths: a directory is listed whole and
 * not searched further; symlinks are left out, because a bind would follow
 * them out of the tree.
 */
export function findProtectedPaths(
  root: string,
  isEditDeny: (path: string) => boolean = (p) => matchesDeny(p, "edit"),
): string[] {
  const found: string[] = [];
  const walk = (rel: string): void => {
    let names: string[];
    try {
      names = readdirSync(rel === "" ? root : join(root, rel));
    } catch {
      return;
    }
    for (const name of names) {
      const path = rel === "" ? name : `${rel}/${name}`;
      const st = lstatOrNull(join(root, path));
      if (st === null || st.isSymbolicLink()) continue;
      if (isEditDeny(path)) {
        if (st.isDirectory() || st.isFile()) found.push(path);
      } else if (st.isDirectory()) {
        walk(path);
      }
    }
  };
  walk("");
  return found;
}

export type WriteBackBwrapInput = {
  root: string;
  outDir: string;
  protectedPaths: readonly string[];
  /** Install dir of the runtime that runs the write-back code. */
  runtimeDir: string;
  /**
   * A host directory holding a copy of the modules the write-back code
   * imports, shown read-only at /mod. A copy, so that a work tree which
   * contains the modules themselves can still be written back to.
   */
  moduleDir: string;
  topLinks: Readonly<Record<string, string>>;
  /** Runtime executable first, then its arguments. */
  command: readonly string[];
};

/**
 * The bwrap arguments of the write-back step: only the work tree is
 * writable, with every existing protected path laid over it read-only, so a
 * parent swapped for a symlink to `.git` or `.github` still cannot be written
 * through. The only code that runs here is the write-back function.
 */
export function buildWriteBackBwrapArgs(input: WriteBackBwrapInput): string[] {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--die-with-parent",
    "--new-session",
    "--disable-userns",
    "--assert-userns-disabled",
    "--ro-bind",
    "/usr",
    "/usr",
  ];
  for (const [name, target] of Object.entries(input.topLinks)) {
    args.push("--symlink", target, `/${name}`);
  }
  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--bind",
    input.root,
    input.root,
  );
  for (const p of input.protectedPaths) {
    args.push("--ro-bind", join(input.root, p), join(input.root, p));
  }
  // After the tree, so a runtime that lives inside it is still shown.
  args.push(
    "--ro-bind",
    input.runtimeDir,
    input.runtimeDir,
    "--ro-bind",
    input.moduleDir,
    "/mod",
    "--ro-bind",
    input.outDir,
    "/out",
    "--chdir",
    "/",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    ...input.command,
  );
  return args;
}

export type WriteBackJob = {
  root: string;
  outDir: string;
  ops: WriteOp[];
  /** Test hook: swap `path` for a symlink to `linkTo` right after its parent check. */
  swap?: { path: string; linkTo: string }[];
};

/**
 * Entry of the write-back process (runs inside the write-back bwrap): reads a
 * job as JSON from stdin, applies it, prints the result as one JSON line.
 */
export async function writeBackMain(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const job = JSON.parse(
    Buffer.concat(chunks).toString("utf8"),
  ) as WriteBackJob;
  const swaps = new Map((job.swap ?? []).map((s) => [s.path, s.linkTo]));
  const result = applyWriteBack({
    root: job.root,
    outDir: job.outDir,
    ops: job.ops,
    hooks: {
      afterParentCheck: (path) => {
        const linkTo = swaps.get(path);
        if (linkTo === undefined) return;
        const parentPath = join(job.root, dirname(path));
        renameSync(parentPath, `${parentPath}.swapped`);
        symlinkSync(linkTo, parentPath);
      },
    },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
