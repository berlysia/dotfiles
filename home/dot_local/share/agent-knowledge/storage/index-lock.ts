import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { KnowledgeError } from "../core/types.ts";

const DEFAULT_STALE_MS = 10 * 60_000;
const DEFAULT_WAIT_MS = 5_000;
const POLL_MS = 50;
const LOCK_FILE_NAME = "index.lock";
const LOCK_CONTENT_RE = /^(\d+) (\d+) ([0-9a-f]{16})$/;

const O_DIR_NOFOLLOW =
  constants.O_RDONLY |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);
const O_LOCK_CREATE =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);
const O_FILE_RDONLY = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export type IndexLockOptions = {
  waitMs?: number;
  staleMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
};

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function assertExpectedUid(uid: number, label: string): void {
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && uid !== currentUid) {
    throw new KnowledgeError(
      2,
      "insecure-cache-permissions",
      `Unexpected owner UID (${uid}) on ${label}`,
    );
  }
}

function assertPrivateMode(mode: number, label: string): void {
  if ((mode & 0o077) !== 0) {
    throw new KnowledgeError(
      2,
      "insecure-cache-permissions",
      `Cache path must not have group or other permissions: ${label}`,
    );
  }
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

export function isIndexLockStale(
  content: string,
  mtimeMs: number,
  nowMs: number,
  opts: IndexLockOptions = {},
): boolean {
  const match = LOCK_CONTENT_RE.exec(content);
  if (match) {
    const pid = Number(match[1]);
    const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
    // CRITICAL: NEVER steal a lock held by a live PID based on age alone.
    return !isAlive(pid);
  }
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  return nowMs - mtimeMs > staleMs;
}

export function ensureSafeCacheDir(cacheDir: string): string {
  if (!cacheDir || cacheDir.trim() === "") {
    throw new KnowledgeError(2, "invalid-cache-dir", "Cache dir path is empty");
  }

  let exists = false;
  try {
    const st = lstatSync(cacheDir);
    if (st.isSymbolicLink()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Cache dir cannot be a symlink: ${cacheDir}`,
      );
    }
    if (!st.isDirectory()) {
      throw new KnowledgeError(
        2,
        "invalid-cache-dir",
        `Cache path is not a directory: ${cacheDir}`,
      );
    }
    exists = true;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }

  if (!exists) {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  }

  let fd: number;
  try {
    fd = openSync(cacheDir, O_DIR_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Cache dir cannot be a symlink: ${cacheDir}`,
      );
    }
    throw new KnowledgeError(
      2,
      "invalid-cache-dir",
      `Cannot open cache dir safely (${code ?? "error"}): ${cacheDir}`,
    );
  }

  try {
    const st = fstatSync(fd);
    if (!st.isDirectory()) {
      throw new KnowledgeError(
        2,
        "invalid-cache-dir",
        `Cache path is not a directory: ${cacheDir}`,
      );
    }
    assertExpectedUid(st.uid, cacheDir);
    assertPrivateMode(st.mode, cacheDir);
  } finally {
    closeSync(fd);
  }

  return realpathSync(cacheDir);
}

export function assertSafeCacheFile(filePath: string): { exists: boolean } {
  let fd: number;
  try {
    fd = openSync(filePath, O_FILE_RDONLY);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { exists: false };
    if (code === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Cache file cannot be a symlink: ${filePath}`,
      );
    }
    throw new KnowledgeError(
      2,
      "insecure-cache-permissions",
      `Cannot open cache file safely (${code ?? "error"}): ${filePath}`,
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Cache path is not a regular file: ${filePath}`,
      );
    }
    assertExpectedUid(st.uid, filePath);
    assertPrivateMode(st.mode, filePath);
    return { exists: true };
  } finally {
    closeSync(fd);
  }
}

export function readSafeCacheTextFile(filePath: string): string | null {
  let fd: number;
  try {
    fd = openSync(filePath, O_FILE_RDONLY);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Cache file cannot be a symlink: ${filePath}`,
      );
    }
    throw new KnowledgeError(
      2,
      "insecure-cache-permissions",
      `Cannot open cache file safely (${code ?? "error"}): ${filePath}`,
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Cache path is not a regular file: ${filePath}`,
      );
    }
    assertExpectedUid(st.uid, filePath);
    assertPrivateMode(st.mode, filePath);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function writeSafeCacheTextFileAtomic(
  cacheDirReal: string,
  fileName: string,
  content: string,
): void {
  const destPath = join(cacheDirReal, fileName);
  const tmpPath = join(
    cacheDirReal,
    `${fileName}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  const fd = openSync(tmpPath, O_LOCK_CREATE, 0o600);
  try {
    const buf = Buffer.from(content, "utf8");
    writeSync(fd, buf, 0, buf.length);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, destPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
    throw error;
  }
}

function readIndexLockNoFollow(
  lockPath: string,
): { content: string; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = openSync(lockPath, O_FILE_RDONLY);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Index lock file cannot be a symlink: ${lockPath}`,
      );
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new KnowledgeError(
        2,
        "index-lock-invalid",
        `Index lock path is not a regular file: ${lockPath}`,
      );
    }
    assertExpectedUid(st.uid, lockPath);
    return {
      content: readFileSync(fd, "utf8"),
      mtimeMs: st.mtimeMs,
    };
  } finally {
    closeSync(fd);
  }
}

function stealLockIfUnchanged(
  cacheDirReal: string,
  lockPath: string,
  observed: string,
): boolean {
  const stalePath = join(
    cacheDirReal,
    `${LOCK_FILE_NAME}.stale.${randomBytes(6).toString("hex")}`,
  );
  try {
    renameSync(lockPath, stalePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }

  let staleContent = "";
  try {
    const stale = readIndexLockNoFollow(stalePath);
    if (stale !== null) staleContent = stale.content;
  } catch {
    // Restore if unreadable
  }

  if (staleContent === observed) {
    try {
      unlinkSync(stalePath);
    } catch {
      // Best-effort cleanup
    }
    return true;
  }

  try {
    linkSync(stalePath, lockPath);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  try {
    unlinkSync(stalePath);
  } catch {
    // Best-effort cleanup
  }
  return false;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function withIndexLock<T>(
  cacheDir: string,
  opts: IndexLockOptions,
  fn: (cacheDirReal: string) => T | Promise<T>,
): Promise<T> {
  // Note: Never acquires .git/knowledge.lock; lock ordering is strictly Vault -> Index.
  const cacheDirReal = ensureSafeCacheDir(cacheDir);
  const lockPath = join(cacheDirReal, LOCK_FILE_NAME);
  const nowFn = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const deadline = nowFn() + waitMs;

  for (;;) {
    const nonce = randomBytes(8).toString("hex");
    const content = `${process.pid} ${nowFn()} ${nonce}`;
    let acquired = false;
    try {
      const fd = openSync(lockPath, O_LOCK_CREATE, 0o600);
      try {
        const bytes = Buffer.from(content, "utf8");
        writeSync(fd, bytes, 0, bytes.length);
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      const code = errorCode(error);
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new KnowledgeError(
          2,
          "index-lock-unwritable",
          `Cannot create index lock (${code}): ${lockPath}`,
        );
      }
      if (code === "ELOOP") {
        throw new KnowledgeError(
          2,
          "symlink-rejected",
          `Index lock file cannot be a symlink: ${lockPath}`,
        );
      }
      if (code !== "EEXIST") {
        throw new KnowledgeError(
          2,
          "index-lock-failed",
          `Unexpected index lock error (${code ?? "error"}): ${lockPath}`,
        );
      }
    }

    if (acquired) {
      try {
        return await fn(cacheDirReal);
      } finally {
        try {
          const current = readIndexLockNoFollow(lockPath);
          if (current !== null && current.content === content) {
            unlinkSync(lockPath);
          }
        } catch {
          // Best-effort unlock
        }
      }
    }

    const existing = readIndexLockNoFollow(lockPath);
    if (existing === null) continue;

    if (
      isIndexLockStale(existing.content, existing.mtimeMs, nowFn(), opts) &&
      stealLockIfUnchanged(cacheDirReal, lockPath, existing.content)
    ) {
      continue;
    }

    if (nowFn() >= deadline) {
      throw new KnowledgeError(
        2,
        "index-lock-timeout",
        `Timed out waiting for index lock: ${lockPath}`,
      );
    }
    await sleep(POLL_MS);
  }
}
