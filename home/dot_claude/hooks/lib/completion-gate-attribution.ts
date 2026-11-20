import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { readProcessStart } from "./platform.ts";
import { liveness } from "./sessions/liveness.ts";
import { readSessionFiles } from "./sessions/read-session-files.ts";
import { validateSession } from "./sessions/validate-session.ts";

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const LIMIT = 1024 * 1024;
const invalid = (reason: string): Attribution => ({
  kind: "own-or-unknown",
  reason,
});
export type Attribution =
  | { kind: "foreign-suspect"; paths: string[] }
  | { kind: "own-or-unknown"; reason: string };

function statePath(dir: string, id: string, suffix: string): string | null {
  return SESSION_ID_PATTERN.test(id) ? join(dir, `${id}.${suffix}`) : null;
}

function readBounded(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LIMIT) return null;
    const buffer = Buffer.alloc(LIMIT + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length > LIMIT) return null;
    const value = buffer.subarray(0, length).toString("utf8");
    return Buffer.from(value).equals(buffer.subarray(0, length)) ? value : null;
  } finally {
    closeSync(fd);
  }
}

export function recordTouched(dir: string, id: string, path: string): void {
  const target = statePath(dir, id, "touched");
  if (!target || !isAbsolute(path) || /[\r\n\0]/.test(path)) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(
      target,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      if (fstatSync(fd).isFile()) writeSync(fd, `${resolve(path)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* PostToolUse must not block. */
  }
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function git(args: string[], cwd: string, deadline: number): string {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new Error("deadline");
  return execFileSync("git", args, {
    cwd,
    timeout: remaining,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export function namedPaths(output: string, paths: string[]): string[] {
  const lines = output.split("\n");
  return paths.filter((path) =>
    lines.some((line) => {
      let at = line.indexOf(path);
      while (at !== -1) {
        const before = at === 0 ? "" : line[at - 1]!;
        const after = line[at + path.length] ?? "";
        if (
          (before === "" || /[\s('" ]/.test(before)) &&
          (after === "" || /[\s:()'"]/.test(after))
        )
          return true;
        at = line.indexOf(path, at + 1);
      }
      return false;
    }),
  );
}

export function attributeFailure(
  dir: string,
  sessionsDir: string,
  id: string,
  cwd: string,
  output: string,
  readSessions = readSessionFiles,
  runGit = git,
): Attribution {
  const deadline = performance.now() + 2000;
  try {
    const touchedPath = statePath(dir, id, "touched");
    if (!touchedPath) return invalid("invalid session id");
    const touched = readBounded(touchedPath);
    if (touched === null || (touched !== "" && !touched.endsWith("\n")))
      return invalid("invalid touched file");
    const entries = touched === "" ? [] : touched.slice(0, -1).split("\n");
    if (entries.some((entry) => !isAbsolute(entry) || /[\r\n\0]/.test(entry)))
      return invalid("invalid touched file");
    const top = runGit(["rev-parse", "--show-toplevel"], cwd, deadline).replace(
      /\r?\n$/,
      "",
    );
    if (!isAbsolute(top)) return invalid("invalid toplevel");
    const status = runGit(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      top,
      deadline,
    ).split("\0");
    const paths: string[] = [];
    for (let i = 0; i < status.length - 1; i++) {
      const entry = status[i]!;
      if (entry.length < 4 || entry[2] !== " ")
        return invalid("invalid status");
      paths.push(entry.slice(3));
      if (/[RC]/.test(entry.slice(0, 2))) {
        i++;
        if (!status[i]) return invalid("invalid rename");
        paths.push(status[i]!);
      }
    }
    const named = [...new Set(namedPaths(output, paths))];
    // git prints the toplevel with symlinks resolved, while tools record the
    // path they were given; compare both sides resolved.
    const touchedReal = new Set(entries.map(realOrSelf));
    if (
      !named.length ||
      named.some((path) => touchedReal.has(realOrSelf(resolve(top, path))))
    )
      return invalid("no foreign paths");
    const sessions = readSessions(sessionsDir);
    if (
      !sessions.ok ||
      sessions.value.skippedBeforeContent > 0 ||
      performance.now() >= deadline
    )
      return invalid("sessions unavailable");
    let lookups = 0;
    let found = false;
    for (const file of sessions.value.files) {
      const parsed = validateSession(file.text, file.pid);
      if (!parsed.ok || parsed.value.sessionId === id.toLowerCase()) continue;
      const session = parsed.value;
      if (
        liveness(session.pid, session.procStart, readProcessStart) !== "alive"
      )
        continue;
      if (++lookups > 16) return invalid("too many sessions");
      if (performance.now() >= deadline) return invalid("deadline");
      // A session outside any repository (its cwd is $HOME, say) makes git
      // fail; that session simply does not share this checkout.
      let sessionTop: string;
      try {
        sessionTop = runGit(
          ["rev-parse", "--show-toplevel"],
          session.cwd,
          deadline,
        ).replace(/\r?\n$/, "");
      } catch {
        if (performance.now() >= deadline) return invalid("deadline");
        continue;
      }
      if (sessionTop === top) found = true;
    }
    return found
      ? { kind: "foreign-suspect", paths: named }
      : invalid("no live session");
  } catch {
    return invalid("attribution unavailable");
  }
}

export function clearForeign(dir: string, id: string): void {
  const path = statePath(dir, id, "foreign");
  if (path) {
    try {
      unlinkSync(path);
    } catch {
      /* absent or unreadable */
    }
  }
}

export function saveForeign(dir: string, id: string, paths: string[]): boolean {
  const path = statePath(dir, id, "foreign");
  if (!path) return false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const data = JSON.stringify(paths);
    if (Buffer.byteLength(data) > LIMIT) return false;
    clearForeign(dir, id);
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      if (!fstatSync(fd).isFile()) return false;
      const buffer = Buffer.from(data);
      const written = writeSync(fd, buffer, 0, buffer.length, 0);
      if (written !== buffer.length) return false;
      // Truncate only after a successful write.
      ftruncateSync(fd, written);
      return true;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function previousForeignContains(
  dir: string,
  id: string,
  paths: string[],
): boolean {
  const path = statePath(dir, id, "foreign");
  if (!path) return false;
  try {
    const data = readBounded(path);
    if (!data) return false;
    const parsed: string[] = JSON.parse(data);
    return (
      Array.isArray(parsed) &&
      parsed.every((p) => typeof p === "string") &&
      paths.every((p) => parsed.includes(p))
    );
  } catch {
    return false;
  }
}
