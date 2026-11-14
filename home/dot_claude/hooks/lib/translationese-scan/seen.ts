// Which words translationese-scan already reported for a file in this session.
// The state is one JSON file per session under japanese-check's state dir:
//   <stateDir>/sessions/<digest(session)>/translationese-seen.json
//   { "schema": 1, "seen": { "<digest(absolute path)>": ["<entry word>", …] } }
// Placing it under sessions/ lets japanese-check's pruneState sweep it with the
// other per-session state after 7 days.
//
// state.ts is passed in, not imported: the hook loads japanese-check's modules
// dynamically so that a broken deployment still ends in exit code 0.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

export type StateModule =
  typeof import("../../../../dot_local/share/japanese-check/state.ts");

export const SEEN_FILE = "translationese-seen.json";
export const SEEN_SCHEMA = 1;
export const MAX_SEEN_BYTES = 64 * 1024;

/** Fixed words only: an error's text never reaches the message. */
export type SeenFailure =
  | "unreadable"
  | "symlink"
  | "not-directory"
  | "owner"
  | "io";

export interface SeenGroup {
  /** digest of the absolute path of the edited file */
  key: string;
  /** entry words found in this edit, in order of first hit */
  words: readonly string[];
}

export type SeenResult =
  | {
      ok: true;
      /** per group (same order), the words that were already reported */
      seen: ReadonlySet<string>[];
    }
  | { ok: false; reason: SeenFailure; statePath: string };

type SeenMap = Record<string, string[]>;

type ReadResult =
  | { kind: "absent" }
  | { kind: "corrupt" }
  | { kind: "read"; seen: SeenMap }
  | { kind: "failed"; reason: SeenFailure };

// Test seam: the writer, in place of state.ts atomicJson.
export const seenDeps: {
  write: ((path: string, data: unknown) => void) | null;
} = { write: null };

export function seenStatePath(
  state: StateModule,
  stateDir: string,
  session: string,
): string {
  return join(state.sessionDir(session, stateDir), SEEN_FILE);
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

// prepareState inspects only the state dir itself; the two dirs below it are
// checked here so a symlink there cannot point the reads and writes elsewhere.
function checkDirs(
  state: StateModule,
  stateDir: string,
  session: string,
): SeenFailure | null {
  for (const dir of [
    join(stateDir, state.SESSIONS_DIR),
    state.sessionDir(session, stateDir),
  ]) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      return "unreadable";
    }
    if (stat.isSymbolicLink()) return "symlink";
    if (!stat.isDirectory()) return "not-directory";
  }
  return null;
}

function isSeenMap(value: unknown): value is SeenMap {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  return Object.values(value).every(
    (words) =>
      Array.isArray(words) && words.every((word) => typeof word === "string"),
  );
}

// O_NONBLOCK so a FIFO does not hold the hook at open; O_NOFOLLOW so a symlink
// is refused, not followed (the same reading as the word list's).
function readSeen(path: string): ReadResult {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { kind: "absent" };
    if (code === "ELOOP") return { kind: "failed", reason: "symlink" };
    return { kind: "failed", reason: "unreadable" };
  }
  try {
    if (!fstatSync(fd).isFile())
      return { kind: "failed", reason: "unreadable" };
    const buffer = Buffer.alloc(MAX_SEEN_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > MAX_SEEN_BYTES) return { kind: "corrupt" };
    let value: unknown;
    try {
      value = JSON.parse(buffer.subarray(0, offset).toString("utf8"));
    } catch {
      return { kind: "corrupt" };
    }
    if (
      typeof value !== "object" ||
      value === null ||
      !("schema" in value) ||
      value.schema !== SEEN_SCHEMA ||
      !("seen" in value) ||
      !isSeenMap(value.seen)
    )
      return { kind: "corrupt" };
    return { kind: "read", seen: value.seen };
  } catch {
    return { kind: "failed", reason: "unreadable" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // nothing left to release
    }
  }
}

/**
 * Splits each group's words into first and already reported, and records the
 * first ones. A broken state file is replaced by this call's words without a
 * failure: nothing is left for a person to do. Any failure that would repeat
 * (unreadable, a bad dir, a failed write) is returned so the caller reports
 * every word and says how to fix it.
 */
export function recordSeen(
  state: StateModule,
  stateDir: string,
  session: string,
  groups: readonly SeenGroup[],
): SeenResult {
  const statePath = seenStatePath(state, stateDir, session);
  const failed = (reason: SeenFailure): SeenResult => ({
    ok: false,
    reason,
    statePath,
  });
  try {
    state.prepareState(stateDir);
  } catch (error) {
    return failed(error instanceof state.StateDirError ? error.kind : "io");
  }
  const dirProblem = checkDirs(state, stateDir, session);
  if (dirProblem) return failed(dirProblem);
  const read = readSeen(statePath);
  if (read.kind === "failed") return failed(read.reason);

  const previous: SeenMap = read.kind === "read" ? read.seen : {};
  const next: SeenMap = read.kind === "read" ? { ...previous } : {};
  const seen = groups.map(() => new Set<string>());
  let changed = read.kind !== "read";
  groups.forEach((group, i) => {
    const known = new Set(previous[group.key] ?? []);
    const recorded = [...(next[group.key] ?? [])];
    for (const word of group.words) {
      if (known.has(word)) seen[i]?.add(word);
      else if (!recorded.includes(word)) {
        recorded.push(word);
        changed = true;
      }
    }
    next[group.key] = recorded;
  });
  if (!changed) return { ok: true, seen };
  try {
    (seenDeps.write ?? state.atomicJson)(statePath, {
      schema: SEEN_SCHEMA,
      seen: next,
    });
  } catch {
    return failed("io");
  }
  return { ok: true, seen };
}
