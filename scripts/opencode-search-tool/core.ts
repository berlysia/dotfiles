// Core of the `safe_grep` tool for the offload agents. build.ts inlines this
// file into one self-contained tool file, so it may import only `node:*`
// modules and must not use enums or other non-erasable syntax.
//
// Why not opencode's built-in grep: it bypasses the read deny. This search
// applies the same deny list itself and never lets a masked line (key
// material, secret shapes, over-long lines) reach the regular expression,
// because a match/no-match answer on a masked line would leak its content
// one guess at a time.

import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";

export type SecretShape = { name: string; pattern: string; flags: string };

export type SearchLimits = {
  /** Files looked at. */
  maxFiles: number;
  /** Lines returned. */
  maxLines: number;
  /** Bytes of output. */
  maxOutputBytes: number;
  /** A longer line is masked. */
  maxLineBytes: number;
  /** Wall clock for the whole search, including the child process. */
  wallClockMs: number;
  /** A larger file is skipped (counted as truncation). */
  maxFileBytes: number;
  /** Bytes of visible text handed to the child process. */
  maxTotalBytes: number;
};

// Provisional values; the verification run and the Luna trial count how often
// the truncation mark appears before they are revisited.
export const DEFAULT_LIMITS: SearchLimits = {
  maxFiles: 5000,
  maxLines: 200,
  maxOutputBytes: 64 * 1024,
  maxLineBytes: 8 * 1024,
  wallClockMs: 10_000,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
};

export type SearchRequest = {
  /** Absolute launch directory (opencode plugin `location.directory`). */
  launchDir: string;
  pattern: string;
  /** Relative path to narrow the search to. */
  path?: string | undefined;
  ignoreCase?: boolean | undefined;
  readDeny: readonly string[];
  secretShapes: readonly SecretShape[];
  /** Defaults to `process.env.PATH`; tests inject their own. */
  pathEnv?: string | undefined;
  limits?: Partial<SearchLimits> | undefined;
  /** Tests only: told the child's pid so they can check it is gone. */
  onSpawn?: ((pid: number) => void) | undefined;
};

export type SearchResult =
  | { status: "ok"; lines: string[]; truncated: boolean }
  | { status: "unavailable"; reason: string; lines: string[]; truncated: false }
  | { status: "error"; reason: string; lines: string[]; truncated: false };

// ---- read deny ------------------------------------------------------------

// Same rule as offload.ts `globToRegExp` (opencode `Wildcard.match`): `*` and
// `**` both become `.*`, `?` one character, anchored. Both sides are
// lowercased by the caller: opencode's match is case-sensitive, so the tool
// refuses more than opencode does, never less.
function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "s");
}

/** True when the path (or something beneath it, if a directory) is denied. */
export function buildDenyMatcher(
  globs: readonly string[],
): (relPath: string) => boolean {
  const res = globs.map((g) => globToRegExp(g.toLowerCase()));
  return (relPath) => {
    const low = relPath.toLowerCase();
    return res.some((re) => re.test(low) || re.test(`${low}/x`));
  };
}

// ---- path handling --------------------------------------------------------

type Start = { abs: string; rel: string };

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

/**
 * The directory or file the search starts from. Every refusal (absolute,
 * `..`, symlink in the middle, denied, missing) returns null, which the
 * caller reports exactly like an empty result so the answer cannot tell a
 * denied path from an absent one.
 */
function resolveStart(
  root: string,
  path: string | undefined,
  isDenied: (rel: string) => boolean,
): Start | null {
  if (path === undefined || path === "" || path === ".") {
    return { abs: root, rel: "" };
  }
  if (isAbsolute(path)) return null;
  const parts = path.split("/").filter((c) => c !== "" && c !== ".");
  if (parts.includes("..")) return null;
  let abs = root;
  let rel = "";
  for (const part of parts) {
    abs = join(abs, part);
    rel = rel === "" ? part : `${rel}/${part}`;
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) return null;
      if (!st.isDirectory() && !st.isFile()) return null;
    } catch {
      return null;
    }
    if (isDenied(rel)) return null;
  }
  return { abs, rel };
}

// ---- walking and masking --------------------------------------------------

type Candidate = { abs: string; rel: string };

function collectFiles(
  start: Start,
  isDenied: (rel: string) => boolean,
  maxFiles: number,
  deadline: number,
): { files: Candidate[]; truncated: boolean } {
  const files: Candidate[] = [];
  let startIsFile = false;
  try {
    startIsFile = lstatSync(start.abs).isFile();
  } catch {
    return { files, truncated: false };
  }
  if (startIsFile) {
    return { files: [{ abs: start.abs, rel: start.rel }], truncated: false };
  }
  const stack: Candidate[] = [{ abs: start.abs, rel: start.rel }];
  while (stack.length > 0) {
    const dir = stack.pop() as Candidate;
    if (Date.now() > deadline) return { files, truncated: true };
    let entries;
    try {
      entries = readdirSync(dir.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: Candidate[] = [];
    for (const entry of entries) {
      const rel = dir.rel === "" ? entry.name : `${dir.rel}/${entry.name}`;
      // Dirent types come from lstat semantics: a symlink is neither
      // isFile() nor isDirectory(), so links are never followed.
      if (entry.isSymbolicLink()) continue;
      if (isDenied(rel)) continue;
      const abs = join(dir.abs, entry.name);
      if (entry.isDirectory()) {
        subdirs.push({ abs, rel });
      } else if (entry.isFile()) {
        if (files.length >= maxFiles) return { files, truncated: true };
        files.push({ abs, rel });
      }
    }
    // Reverse so the stack pops in name order.
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i] as Candidate);
    }
  }
  return { files, truncated: false };
}

const BEGIN_MARK = "-----BEGIN";
const END_MARK = "-----END";

/** Next occurrence at or after a position that only moves forward. */
function makeFinder(buf: Buffer, marker: string): (from: number) => number {
  let cached = -2;
  return (from) => {
    if (cached === -1) return -1;
    if (cached < from) cached = buf.indexOf(marker, from);
    return cached;
  };
}

type VisibleLine = { n: number; text: string };

/**
 * Read one file the way the tool is allowed to: no symlink, regular file,
 * bounded size. Returns the lines that survive masking, or null when the file
 * was skipped. `skippedBig` is set when the size cap is what skipped it.
 */
function readVisibleLines(
  abs: string,
  limits: SearchLimits,
  shapes: readonly RegExp[],
): { lines: VisibleLine[]; skippedBig: boolean } | null {
  let fd: number;
  try {
    // O_NOFOLLOW: a path swapped for a symlink after the directory walk is
    // refused here instead of followed.
    fd = openSync(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > limits.maxFileBytes) return { lines: [], skippedBig: true };
    const buf = Buffer.allocUnsafe(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    const data = buf.subarray(0, got);
    // A NUL in the first block marks a binary file; there is nothing to show.
    if (data.subarray(0, 8192).includes(0)) return null;
    const findBegin = makeFinder(data, BEGIN_MARK);
    const findEnd = makeFinder(data, END_MARK);
    const lines: VisibleLine[] = [];
    let inKey = false;
    let pos = 0;
    let n = 0;
    while (pos < data.length) {
      let end = data.indexOf(10, pos);
      if (end === -1) end = data.length;
      n++;
      const lineStart = pos;
      pos = end + 1;
      // BEGIN may sit anywhere on a line (a JSON string holds the whole key),
      // and an unterminated key masks to the end of the file.
      let masked = inKey;
      let cursor = lineStart;
      for (;;) {
        const marker = inKey ? findEnd(cursor) : findBegin(cursor);
        const len = (inKey ? END_MARK : BEGIN_MARK).length;
        if (marker === -1 || marker + len > end) break;
        if (!inKey) masked = true;
        inKey = !inKey;
        cursor = marker + len;
      }
      if (masked) continue;
      if (end - lineStart > limits.maxLineBytes) continue;
      const text = data.toString("utf8", lineStart, end).replace(/\r$/, "");
      if (shapes.some((re) => re.test(text))) continue;
      lines.push({ n, text });
    }
    return { lines, skippedBig: false };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

// ---- child process --------------------------------------------------------

// The regular expression is user input and can run for a very long time, so
// it runs in a child that is killed on the wall-clock limit. The code is a
// fixed string; the pattern and the lines arrive on stdin and are never
// spliced into it.
export const CHILD_SOURCE = [
  '"use strict";',
  "let re = null;",
  'let pending = "";',
  "function handle(line) {",
  '  if (line === "") return;',
  "  if (re === null) {",
  "    const cfg = JSON.parse(line);",
  "    try {",
  '      re = new RegExp(cfg.pattern, cfg.ignoreCase ? "i" : "");',
  "    } catch (e) {",
  '      process.stdout.write(JSON.stringify({ error: String(e && e.message) }) + "\\n");',
  "      process.exit(0);",
  "    }",
  "    return;",
  "  }",
  "  const rec = JSON.parse(line);",
  '  if (re.test(rec[2])) process.stdout.write(JSON.stringify(rec) + "\\n");',
  "}",
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => {',
  "  pending += chunk;",
  '  let i = pending.indexOf("\\n");',
  "  while (i >= 0) {",
  "    handle(pending.slice(0, i));",
  "    pending = pending.slice(i + 1);",
  '    i = pending.indexOf("\\n");',
  "  }",
  "});",
  'process.stdin.on("end", () => handle(pending));',
].join("\n");

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export type NodeResolution =
  | { ok: true; path: string; env: Record<string, string> }
  | { ok: false; reason: string };

/**
 * The `node` to run the child with, found on absolute PATH entries only
 * (inside opencode `process.execPath` is opencode itself). A node that lives
 * inside the launch directory is refused: the agent can edit files there.
 */
export function resolveNode(
  pathEnv: string,
  launchDir: string,
): NodeResolution {
  const entries = pathEnv.split(delimiter).filter((p) => isAbsolute(p));
  const roots = new Set<string>([resolve(launchDir)]);
  try {
    roots.add(realpathSync(launchDir));
  } catch {
    // the launch directory check below reports the failure
  }
  for (const dir of entries) {
    const candidate = join(dir, "node");
    let real: string;
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (!statSync(candidate).isFile()) continue;
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    for (const root of roots) {
      if (isInside(real, root) || isInside(candidate, root)) {
        return {
          ok: false,
          reason: "node on PATH is inside the launch directory",
        };
      }
    }
    const env: Record<string, string> = { PATH: entries.join(delimiter) };
    const home = process.env.HOME;
    if (home !== undefined) env.HOME = home;
    return { ok: true, path: candidate, env };
  }
  return { ok: false, reason: "node was not found on PATH" };
}

type ChildOutcome =
  | { kind: "ok"; lines: string[]; truncated: boolean }
  | { kind: "error"; reason: string };

function runChild(
  node: Extract<NodeResolution, { ok: true }>,
  input: string,
  limits: SearchLimits,
  timeoutMs: number,
  onSpawn: ((pid: number) => void) | undefined,
): Promise<ChildOutcome> {
  return new Promise((resolvePromise) => {
    const child = spawn(node.path, ["-e", CHILD_SOURCE], {
      cwd: "/",
      env: node.env,
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    if (child.pid !== undefined) onSpawn?.(child.pid);
    const lines: string[] = [];
    let outBytes = 0;
    let truncated = false;
    let failure: string | null = null;
    let carry = "";
    let settled = false;

    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    };
    const timer = setTimeout(() => {
      truncated = true;
      killGroup();
    }, timeoutMs);

    const finish = (outcome: ChildOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(outcome);
    };

    const take = (line: string) => {
      if (line === "" || truncated || failure !== null) return;
      let rec: unknown;
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if (!Array.isArray(rec)) {
        const reason = (rec as { error?: unknown }).error;
        failure = typeof reason === "string" ? reason : "invalid pattern";
        return;
      }
      const out = `${String(rec[0])}:${String(rec[1])}:${String(rec[2])}`;
      const size = Buffer.byteLength(out) + 1;
      if (
        lines.length >= limits.maxLines ||
        outBytes + size > limits.maxOutputBytes
      ) {
        truncated = true;
        killGroup();
        return;
      }
      lines.push(out);
      outBytes += size;
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      carry += chunk;
      let i = carry.indexOf("\n");
      while (i >= 0) {
        take(carry.slice(0, i));
        carry = carry.slice(i + 1);
        i = carry.indexOf("\n");
      }
    });
    child.stdin.on("error", () => {
      // The child was killed while input was still being written.
    });
    child.on("error", (e) =>
      finish({ kind: "error", reason: `cannot start search: ${e.message}` }),
    );
    child.on("close", () => {
      if (failure !== null) {
        finish({ kind: "error", reason: `invalid pattern: ${failure}` });
      } else {
        finish({ kind: "ok", lines, truncated });
      }
    });
    child.stdin.end(input);
  });
}

// ---- entry point ----------------------------------------------------------

/** Search the launch directory; see the file header for the guarantees. */
export async function searchTree(req: SearchRequest): Promise<SearchResult> {
  const limits: SearchLimits = { ...DEFAULT_LIMITS, ...req.limits };
  const startedAt = Date.now();
  const deadline = startedAt + limits.wallClockMs;
  const node = resolveNode(
    req.pathEnv ?? process.env.PATH ?? "",
    req.launchDir,
  );
  if (!node.ok) {
    return {
      status: "unavailable",
      reason: node.reason,
      lines: [],
      truncated: false,
    };
  }
  const isDenied = buildDenyMatcher(req.readDeny);
  const shapes = req.secretShapes.map((s) => new RegExp(s.pattern, s.flags));
  const root = resolve(req.launchDir);
  const start = resolveStart(root, req.path, isDenied);
  if (start === null) return { status: "ok", lines: [], truncated: false };

  const walked = collectFiles(start, isDenied, limits.maxFiles, deadline);
  let truncated = walked.truncated;
  const chunks: string[] = [
    `${JSON.stringify({ pattern: req.pattern, ignoreCase: req.ignoreCase === true })}\n`,
  ];
  let total = 0;
  for (const file of walked.files) {
    if (Date.now() > deadline || total > limits.maxTotalBytes) {
      truncated = true;
      break;
    }
    const read = readVisibleLines(file.abs, limits, shapes);
    if (read === null) continue;
    if (read.skippedBig) truncated = true;
    for (const line of read.lines) {
      total += Buffer.byteLength(line.text);
      chunks.push(`${JSON.stringify([file.rel, line.n, line.text])}\n`);
    }
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { status: "ok", lines: [], truncated: true };
  const outcome = await runChild(
    node,
    chunks.join(""),
    limits,
    remaining,
    req.onSpawn,
  );
  if (outcome.kind === "error") {
    return {
      status: "error",
      reason: outcome.reason,
      lines: [],
      truncated: false,
    };
  }
  return {
    status: "ok",
    lines: outcome.lines,
    truncated: truncated || outcome.truncated,
  };
}

/** The text the tool hands back to the model. */
export function formatSearchResult(result: SearchResult): string {
  if (result.status === "unavailable") {
    return `search unavailable: ${result.reason}`;
  }
  if (result.status === "error") return `search failed: ${result.reason}`;
  const body =
    result.lines.length > 0 ? result.lines.join("\n") : "No matches.";
  return result.truncated
    ? `${body}\n[truncated: a search limit was reached; narrow the pattern or path]`
    : body;
}
