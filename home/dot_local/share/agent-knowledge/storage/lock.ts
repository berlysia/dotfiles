import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { KnowledgeError } from "../core/types.ts";
import { assertSafeGitDir } from "./fs-safe.ts";

const DEFAULT_STALE_MS = 10 * 60_000;
const DEFAULT_WAIT_MS = 5_000;
const POLL_MS = 50;
const LOCK_FILE_NAME = "knowledge.lock";
const LOCK_CONTENT_RE = /^(\d+) (\d+) ([0-9a-f]{16})$/;

const O_LOCK_CREATE =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);
const O_LOCK_READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export type VaultLockOptions = {
  waitMs?: number;
  staleMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
};

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM indicates the process exists under another UID; only ESRCH proves absence.
    return errorCode(error) !== "ESRCH";
  }
}

export function isVaultLockStale(
  content: string,
  mtimeMs: number,
  nowMs: number,
  opts: VaultLockOptions = {},
): boolean {
  const match = LOCK_CONTENT_RE.exec(content);
  if (match) {
    const pid = Number(match[1]);
    const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
    // CRITICAL: NEVER steal a lock held by an existing live PID based on age alone.
    return !isAlive(pid);
  }
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  return nowMs - mtimeMs > staleMs;
}

function readLockNoFollow(
  lockPath: string,
): { content: string; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = openSync(lockPath, O_LOCK_READ);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Lock file cannot be a symlink: ${lockPath}`,
      );
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new KnowledgeError(
        2,
        "vault-lock-invalid",
        `Lock path is not a regular file: ${lockPath}`,
      );
    }
    return {
      content: readFileSync(fd, "utf8"),
      mtimeMs: st.mtimeMs,
    };
  } finally {
    closeSync(fd);
  }
}

function stealLockIfUnchanged(
  gitDir: string,
  lockPath: string,
  observed: string,
): boolean {
  const stalePath = join(
    gitDir,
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
    const stale = readLockNoFollow(stalePath);
    if (stale !== null) staleContent = stale.content;
  } catch {
    // Treat unreadable stale file as mismatch and restore safely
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

export async function withVaultLock<T>(
  vaultDir: string,
  opts: VaultLockOptions,
  fn: () => T | Promise<T>,
): Promise<T> {
  const gitDir = assertSafeGitDir(vaultDir);
  const lockPath = join(gitDir, LOCK_FILE_NAME);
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
          "vault-lock-unwritable",
          `Cannot create vault lock (${code}): ${lockPath}`,
        );
      }
      if (code === "ELOOP") {
        throw new KnowledgeError(
          2,
          "symlink-rejected",
          `Lock file cannot be a symlink: ${lockPath}`,
        );
      }
      if (code !== "EEXIST") {
        throw new KnowledgeError(
          2,
          "vault-lock-failed",
          `Unexpected lock error (${code ?? "error"}): ${lockPath}`,
        );
      }
    }

    if (acquired) {
      try {
        return await fn();
      } finally {
        try {
          const current = readLockNoFollow(lockPath);
          if (current !== null && current.content === content) {
            unlinkSync(lockPath);
          }
        } catch {
          // Best-effort unlock
        }
      }
    }

    const existing = readLockNoFollow(lockPath);
    if (existing === null) continue;

    if (
      isVaultLockStale(existing.content, existing.mtimeMs, nowFn(), opts) &&
      stealLockIfUnchanged(gitDir, lockPath, existing.content)
    ) {
      continue;
    }

    if (nowFn() >= deadline) {
      throw new KnowledgeError(
        2,
        "vault-lock-timeout",
        `Timed out waiting for vault lock: ${lockPath}`,
      );
    }
    await sleep(POLL_MS);
  }
}
