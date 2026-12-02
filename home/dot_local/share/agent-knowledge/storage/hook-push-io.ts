import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  deriveHookStateFileName,
  expandAncestorPaths,
  formatPreToolUseIndex,
  formatSessionStartIndex,
  isValidHookReader,
  isValidHookSessionId,
  normalizeHookRepoPaths,
  type HookIndexCandidate,
  type HookReader,
} from "../core/hook-push.ts";
import { isValidNoteId } from "../core/paths.ts";
import { EMPTY_REPOS_CONFIG } from "../core/repos-config.ts";
import {
  computeCompositeScore,
  computeDaysSinceVerified,
  computeGitFresh,
  computeHubPenalty,
  computePathBoost,
  computeScopeWeight,
  computeTimeDecay,
} from "../core/scoring.ts";
import type {
  Category,
  DecayProfile,
  FreshnessPathStatus,
  ReposConfig,
  RunGit,
  Status,
} from "../core/types.ts";
import { loadReposConfigFile } from "./fs-safe.ts";
import { resolveRepoKey } from "./git.ts";
import { openExistingIndexReadOnly } from "./sqlite-index.ts";

export const HOOK_STATE_MAX_FILE_BYTES = 64 * 1024;
export const HOOK_STATE_GC_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const HOOK_STATE_GC_MAX_ENTRIES = 256;
const HOOK_STATE_LOCK_WAIT_MS = 300;
const HOOK_STATE_LOCK_STALE_MS = 60_000;
const HOOK_STATE_LOCK_POLL_MS = 20;
const HOOK_LOCK_CONTENT_RE = /^(\d+) (\d+) ([0-9a-f]{16})$/;

const O_DIR_NOFOLLOW =
  constants.O_RDONLY |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);
const O_FILE_RDONLY = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const O_FILE_LOCK_CREATE =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);
const O_FILE_APPEND =
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_CREAT |
  (constants.O_NOFOLLOW ?? 0);

const READER_STATE_DIR_REL: Record<HookReader, readonly string[]> = {
  claude: [".claude", "state", "agent-knowledge"],
  codex: [".codex", "state", "agent-knowledge"],
  agy: [".gemini", "config", "state", "agent-knowledge"],
};

export type HookStateLockOptions = {
  waitMs?: number;
  staleMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
};

export type RunKnowledgeHookInput =
  | {
      mode: "session-start";
      reader: string;
      cwd: string;
      home: string;
      configDir: string;
      cacheDir: string;
      runGit: RunGit;
      now?: Date;
      nonce?: string;
    }
  | {
      mode: "pre-tool-use";
      reader: string;
      sessionId: string;
      agentId?: string;
      paths: readonly string[];
      cwd: string;
      home: string;
      configDir: string;
      cacheDir: string;
      runGit: RunGit;
      now?: Date;
      nonce?: string;
      lockOptions?: HookStateLockOptions;
    };

type DocSummaryRow = {
  id: string;
  title: string;
  scope: string;
  category: string;
  status: string;
  decay_profile: string;
  verified_at: string;
};

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function isOwnedByCurrentUid(uid: number): boolean {
  const currentUid = process.getuid?.();
  return currentUid === undefined || uid === currentUid;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export function resolveReaderStateDir(
  home: string,
  reader: HookReader,
): string {
  return join(home, ...READER_STATE_DIR_REL[reader]);
}

function verifyExistingStateDir(stateDir: string): string | null {
  let st;
  try {
    st = lstatSync(stateDir);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return null;

  let fd: number;
  try {
    fd = openSync(stateDir, O_DIR_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isDirectory()) return null;
    if (!isOwnedByCurrentUid(fdStat.uid)) return null;
    if ((fdStat.mode & 0o077) !== 0) return null;
  } finally {
    closeSync(fd);
  }

  try {
    return realpathSync(stateDir);
  } catch {
    return null;
  }
}

function ensurePrivateStateDir(
  home: string,
  reader: HookReader,
): string | null {
  try {
    const homeStat = lstatSync(home);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) return null;
    if (!isOwnedByCurrentUid(homeStat.uid)) return null;
  } catch {
    return null;
  }

  const segments = READER_STATE_DIR_REL[reader];
  let current = home;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === undefined) return null;
    current = join(current, seg);
    const isLeaf = i === segments.length - 1;

    try {
      const existing = lstatSync(current);
      if (existing.isSymbolicLink() || !existing.isDirectory()) return null;
      if (!isOwnedByCurrentUid(existing.uid)) return null;
      if (isLeaf && (existing.mode & 0o077) !== 0) return null;
      if (!isLeaf && (existing.mode & 0o022) !== 0) return null;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return null;
      try {
        mkdirSync(current, { mode: 0o700 });
        chmodSync(current, 0o700);
      } catch {
        // Re-check below in case a sibling race created it cleanly
      }
    }
  }

  return verifyExistingStateDir(current);
}

function readLockFileNoFollow(
  lockPath: string,
): { content: string; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = openSync(lockPath, O_FILE_RDONLY);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !isOwnedByCurrentUid(st.uid)) return null;
    if ((st.mode & 0o077) !== 0 || st.size > 1024) return null;
    return {
      content: readFileSync(fd, "utf8"),
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function isHookLockStale(
  content: string,
  mtimeMs: number,
  nowMs: number,
  opts: HookStateLockOptions,
): boolean {
  const staleMs = opts.staleMs ?? HOOK_STATE_LOCK_STALE_MS;
  if (nowMs - mtimeMs <= staleMs) return false;
  const match = HOOK_LOCK_CONTENT_RE.exec(content);
  if (!match) return true;
  const pid = Number(match[1]);
  const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
  // Recover only after staleMs AND when PID is dead; never steal from a live PID.
  return !isAlive(pid);
}

function tryStealHookLock(
  dirReal: string,
  lockPath: string,
  baseName: string,
  observed: string,
): boolean {
  const staleTmp = join(
    dirReal,
    `${baseName}.stale.${randomBytes(6).toString("hex")}`,
  );
  try {
    renameSync(lockPath, staleTmp);
  } catch {
    return false;
  }
  const actual = readLockFileNoFollow(staleTmp);
  if (actual !== null && actual.content === observed) {
    try {
      unlinkSync(staleTmp);
    } catch {
      // Ignore cleanup failure
    }
    return true;
  }
  try {
    linkSync(staleTmp, lockPath);
  } catch {
    // Another process replaced lockPath
  }
  try {
    unlinkSync(staleTmp);
  } catch {
    // Ignore cleanup failure
  }
  return false;
}

export function gcHookStateDir(
  stateDir: string,
  now: Date = new Date(),
  opts: HookStateLockOptions = {},
): void {
  try {
    const dirReal = verifyExistingStateDir(stateDir);
    if (dirReal === null) return;
    const nowMs = now.getTime();
    const entries = readdirSync(dirReal, { withFileTypes: true });
    let inspected = 0;

    for (const entry of entries) {
      if (inspected >= HOOK_STATE_GC_MAX_ENTRIES) break;
      inspected += 1;

      const isStateJsonl = entry.name.endsWith(".jsonl");
      const isLockFile = entry.name.endsWith(".lock");
      if (!isStateJsonl && !isLockFile) continue;

      const entryPath = join(dirReal, entry.name);
      let st;
      try {
        st = lstatSync(entryPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (!isOwnedByCurrentUid(st.uid)) continue;
      if (nowMs - st.mtimeMs <= HOOK_STATE_GC_MAX_AGE_MS) continue;

      if (isLockFile) {
        const lockInfo = readLockFileNoFollow(entryPath);
        if (lockInfo === null) continue;
        const match = HOOK_LOCK_CONTENT_RE.exec(lockInfo.content);
        if (match) {
          const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
          if (isAlive(Number(match[1]))) continue;
        }
      }

      try {
        unlinkSync(entryPath);
      } catch {
        // Ignore transient unlink errors
      }
    }
  } catch {
    // Fail-open GC
  }
}

export function withHookStateLock<T>(
  stateDirReal: string,
  stateFileName: string,
  opts: HookStateLockOptions,
  fn: (stateFilePath: string) => T | null,
): T | null {
  const stateFilePath = join(stateDirReal, stateFileName);
  const lockBase = `${stateFileName}.lock`;
  const lockPath = join(stateDirReal, lockBase);
  const nowFn = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? HOOK_STATE_LOCK_WAIT_MS;
  const deadline = nowFn() + waitMs;
  const token = `${process.pid} ${nowFn()} ${randomBytes(8).toString("hex")}`;

  let acquired = false;
  while (true) {
    try {
      const fd = openSync(lockPath, O_FILE_LOCK_CREATE, 0o600);
      try {
        const buf = Buffer.from(token, "utf8");
        if (writeSync(fd, buf, 0, buf.length) !== buf.length) {
          return null;
        }
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        return null;
      }
    }

    const existing = readLockFileNoFollow(lockPath);
    if (
      existing !== null &&
      isHookLockStale(existing.content, existing.mtimeMs, nowFn(), opts)
    ) {
      if (
        tryStealHookLock(stateDirReal, lockPath, lockBase, existing.content)
      ) {
        continue;
      }
    }

    if (nowFn() >= deadline) {
      return null;
    }
    sleepSync(
      Math.min(HOOK_STATE_LOCK_POLL_MS, Math.max(1, deadline - nowFn())),
    );
  }

  if (!acquired) return null;

  try {
    return fn(stateFilePath);
  } finally {
    const current = readLockFileNoFollow(lockPath);
    if (current !== null && current.content === token) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Best-effort unlock
      }
    }
  }
}

function loadSafeReposConfig(configDir: string): ReposConfig {
  try {
    return loadReposConfigFile(configDir);
  } catch {
    return EMPTY_REPOS_CONFIG;
  }
}

function loadDocPathFreshnessStatuses(
  db: DatabaseSync,
  docId: string,
): FreshnessPathStatus[] {
  const rows = db
    .prepare("SELECT path_status FROM doc_paths WHERE doc_id = ?")
    .all(docId) as Array<{ path_status?: unknown }>;
  return rows.map((r) => String(r.path_status) as FreshnessPathStatus);
}

function loadInDegree(db: DatabaseSync, docId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT l.from_doc_id) AS cnt
       FROM doc_links l
       INNER JOIN docs src ON src.id = l.from_doc_id
       WHERE l.to_doc_id = ? AND src.status IN ('active', 'stale')`,
    )
    .get(docId) as { cnt?: unknown } | undefined;
  return Number(row?.cnt ?? 0);
}

function scoreRows(
  db: DatabaseSync,
  rows: readonly DocSummaryRow[],
  options: {
    currentRepoKey: string;
    linkedGroups: ReadonlySet<string>;
    pathBoost: boolean;
    now: Date;
  },
): HookIndexCandidate[] {
  const scored: Array<{ candidate: HookIndexCandidate; score: number }> = [];

  for (const row of rows) {
    const scopeWeight = computeScopeWeight(row.scope, {
      currentRepoKey: options.currentRepoKey,
      linkedGroups: options.linkedGroups,
      includeOtherProjects: false,
    });
    if (scopeWeight === null) continue;

    const freshnessStatuses = loadDocPathFreshnessStatuses(db, row.id);
    const gitFresh = computeGitFresh(freshnessStatuses);
    const daysSince = computeDaysSinceVerified(row.verified_at, options.now);
    const timeDecay = computeTimeDecay(
      row.decay_profile as DecayProfile,
      daysSince,
    );
    const hubPenalty = computeHubPenalty(loadInDegree(db, row.id));
    const pathBoost = computePathBoost(options.pathBoost);

    const score = computeCompositeScore({
      baseScore: 1.0,
      timeDecay,
      gitFresh,
      hubPenalty,
      pathBoost,
      scopeWeight,
    });

    scored.push({
      candidate: {
        id: row.id,
        title: row.title,
        scope: row.scope,
        category: row.category as Category,
        status: row.status as Status,
        freshnessStatuses,
      },
      score,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.candidate.id < b.candidate.id
      ? -1
      : a.candidate.id > b.candidate.id
        ? 1
        : 0;
  });

  return scored.map((item) => item.candidate);
}

function readEmittedStateFile(
  stateFilePath: string,
):
  | { ok: true; exists: boolean; emittedIds: Set<string>; count: number }
  | { ok: false } {
  let fd: number;
  try {
    fd = openSync(
      stateFilePath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: true, exists: false, emittedIds: new Set(), count: 0 };
    }
    return { ok: false };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !isOwnedByCurrentUid(st.uid)) return { ok: false };
    if ((st.mode & 0o077) !== 0 || st.size > HOOK_STATE_MAX_FILE_BYTES) {
      return { ok: false };
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const read = readSync(fd, buf, offset, st.size - offset, null);
      if (read === 0) break;
      offset += read;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    const lines = text.split("\n");
    lines.pop(); // Drop incomplete trailing line from any partial write

    const emittedIds = new Set<string>();
    let count = 0;
    for (const line of lines) {
      if (line === "") continue;
      count += 1;
      try {
        const parsed = JSON.parse(line) as { id?: unknown };
        if (typeof parsed.id === "string" && isValidNoteId(parsed.id)) {
          emittedIds.add(parsed.id);
        }
      } catch {
        // Count unknown lines against cap so malformed lines cannot widen quota
      }
    }
    return { ok: true, exists: true, emittedIds, count };
  } catch {
    return { ok: false };
  } finally {
    closeSync(fd);
  }
}

function appendEmittedStateIds(
  stateFilePath: string,
  ids: readonly string[],
  now: Date,
): boolean {
  if (ids.length === 0) return true;

  let fd: number;
  try {
    fd = openSync(stateFilePath, O_FILE_APPEND, 0o600);
  } catch {
    return false;
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !isOwnedByCurrentUid(st.uid)) return false;
    if ((st.mode & 0o077) !== 0) return false;

    const ts = now.toISOString();
    const chunk = ids
      .map((id) => `${JSON.stringify({ id, at: ts })}\n`)
      .join("");
    const buf = Buffer.from(chunk, "utf8");
    if (st.size + buf.length > HOOK_STATE_MAX_FILE_BYTES) return false;
    return writeSync(fd, buf, 0, buf.length) === buf.length;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

export function runKnowledgeHookPush(
  input: RunKnowledgeHookInput,
): string | null {
  try {
    if (!isValidHookReader(input.reader)) return null;
    if (!input.cwd || input.cwd.trim() === "") return null;

    const opened = openExistingIndexReadOnly(input.cacheDir);
    if (opened === null) return null;

    const now = input.now ?? new Date();
    const { db } = opened;
    try {
      const currentRepoKey = resolveRepoKey(input.cwd, input.runGit);
      if (currentRepoKey === null) return null;

      const reposConfig = loadSafeReposConfig(input.configDir);
      const linkedGroups = new Set(
        reposConfig.repos[currentRepoKey]?.groups ?? [],
      );

      if (input.mode === "session-start") {
        const stateDir = resolveReaderStateDir(input.home, input.reader);
        gcHookStateDir(stateDir, now);

        const targetScopes: string[] = [`project:${currentRepoKey}`];
        for (const group of linkedGroups) {
          targetScopes.push(`group:${group}`);
        }
        const placeholders = targetScopes.map(() => "?").join(", ");
        const params: SQLInputValue[] = [...targetScopes];
        const rows = db
          .prepare(
            `SELECT id, title, scope, category, status, decay_profile, verified_at
             FROM docs
             WHERE status = 'active' AND scope IN (${placeholders})
             ORDER BY id ASC`,
          )
          .all(...params) as DocSummaryRow[];

        const candidates = scoreRows(db, rows, {
          currentRepoKey,
          linkedGroups,
          pathBoost: false,
          now,
        });
        const formatted = formatSessionStartIndex(candidates, input.nonce);
        return formatted?.framed ?? null;
      }

      if (!isValidHookSessionId(input.sessionId)) return null;
      if (input.agentId !== undefined && !isValidHookSessionId(input.agentId)) {
        return null;
      }
      if (input.paths.length === 0) return null;

      const toplevelRes = input.runGit(
        ["rev-parse", "--show-toplevel"],
        input.cwd,
      );
      if (!toplevelRes.ok || toplevelRes.stdout.trim() === "") return null;
      const toplevel = toplevelRes.stdout.trim();

      const repoPaths = normalizeHookRepoPaths(
        input.paths,
        toplevel,
        input.cwd,
      );
      if (repoPaths.length === 0) return null;

      const expandedPaths = expandAncestorPaths(repoPaths);
      if (expandedPaths.length === 0) return null;

      const placeholders = expandedPaths.map(() => "?").join(", ");
      const params: SQLInputValue[] = [currentRepoKey, ...expandedPaths];
      const rows = db
        .prepare(
          `SELECT DISTINCT d.id, d.title, d.scope, d.category, d.status, d.decay_profile, d.verified_at
           FROM doc_paths dp
           INNER JOIN docs d ON d.id = dp.doc_id
           WHERE dp.repo_id = ?
             AND dp.repo_path IN (${placeholders})
             AND d.status IN ('active', 'stale')
           ORDER BY d.id ASC`,
        )
        .all(...params) as DocSummaryRow[];

      if (rows.length === 0) return null;

      const scoredCandidates = scoreRows(db, rows, {
        currentRepoKey,
        linkedGroups,
        pathBoost: true,
        now,
      });
      if (scoredCandidates.length === 0) return null;

      const stateFileName = deriveHookStateFileName(
        input.sessionId,
        input.agentId,
      );
      if (stateFileName === null) return null;

      const stateDirReal = ensurePrivateStateDir(input.home, input.reader);
      if (stateDirReal === null) return null;

      return withHookStateLock(
        stateDirReal,
        stateFileName,
        input.lockOptions ?? {},
        (stateFilePath) => {
          const state = readEmittedStateFile(stateFilePath);
          if (!state.ok) return null;
          if (!state.exists) {
            gcHookStateDir(stateDirReal, now, input.lockOptions);
          }

          const remaining = Math.max(0, 12 - state.count);
          if (remaining === 0) return null;

          const unseen = scoredCandidates
            .filter((item) => !state.emittedIds.has(item.id))
            .slice(0, remaining);
          if (unseen.length === 0) return null;

          const formatted = formatPreToolUseIndex(unseen, input.nonce);
          if (formatted === null) return null;

          // Append only after formatting succeeds; if write/checks fail, suppress output
          if (
            !appendEmittedStateIds(stateFilePath, formatted.emittedIds, now)
          ) {
            return null;
          }
          return formatted.framed;
        },
      );
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
