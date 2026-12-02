import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export interface JsonlStoreDeps {
  stateDir: string;
  now: () => number;
}

const DAY_MS = 86_400_000;
const WINDOW_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 512;
const MAX_ERROR_LOG_BYTES = 65_536;
const OPEN_SAFETY_FLAGS = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DATE_FILE_PATTERN = /\.(\d{8})\.jsonl$/;

function isSafePrefix(prefix: string): boolean {
  return (
    prefix.length > 0 &&
    prefix !== "." &&
    !prefix.includes("..") &&
    /^[A-Za-z0-9._-]+$/.test(prefix)
  );
}

function utcDate(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10).replaceAll("-", "");
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function regularOrMissing(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return true;
    throw error;
  }
}

function openRegular(path: string, mode: number, permissions = 0o600): number {
  const fd = openSync(path, mode | OPEN_SAFETY_FLAGS, permissions);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("not a regular file");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) {
      throw new Error("short write");
    }
    offset += written;
  }
}

function readTailLines(filePath: string): string[] | null {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  if (!stat.isFile()) return null;

  let fd: number;
  try {
    fd = openRegular(filePath, constants.O_RDONLY);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }

  try {
    const size = fstatSync(fd).size;
    if (size === 0) return [];
    const start = Math.max(0, size - WINDOW_BYTES);
    const offset = Math.max(0, start - 1);
    const toRead = size - offset;
    const buf = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const count = readSync(
        fd,
        buf,
        totalRead,
        toRead - totalRead,
        offset + totalRead,
      );
      if (count <= 0) break;
      totalRead += count;
    }
    let content = buf.subarray(0, totalRead).toString("utf8");
    if (start > 0) {
      const boundary = content[0];
      content = content.slice(1);
      if (boundary !== "\n") {
        const nl = content.indexOf("\n");
        content = nl === -1 ? "" : content.slice(nl + 1);
      }
    }
    if (!content.endsWith("\n")) {
      const lastNl = content.lastIndexOf("\n");
      content = lastNl === -1 ? "" : content.slice(0, lastNl + 1);
    }
    return content.split("\n").filter((line) => line.length > 0);
  } finally {
    closeSync(fd);
  }
}

function sweepOne(
  filePath: string,
  ownsFirstRow: (firstRow: unknown) => boolean,
): void {
  if (!lstatSync(filePath).isFile()) return;
  let shouldUnlink = false;
  const fd = openRegular(filePath, constants.O_RDONLY);
  try {
    const buf = Buffer.allocUnsafe(MAX_LINE_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    const first =
      buf.subarray(0, bytesRead).toString("utf8").split("\n")[0] ?? "";
    if (!first) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(first);
    } catch {
      return;
    }
    if (ownsFirstRow(parsed)) {
      shouldUnlink = true;
    }
  } finally {
    closeSync(fd);
  }
  if (shouldUnlink) {
    unlinkSync(filePath);
  }
}

function cleanupExpiredFiles(
  deps: JsonlStoreDeps,
  ownsFirstRow: (firstRow: unknown) => boolean,
  nowMs: number,
): void {
  const cutoff = utcDate(nowMs - 2 * DAY_MS);
  let names: string[];
  try {
    names = readdirSync(deps.stateDir);
  } catch (error) {
    logStoreError(deps, "cleanup", error);
    return;
  }
  for (const name of names) {
    const match = DATE_FILE_PATTERN.exec(name);
    if (!match?.[1] || match[1] > cutoff) continue;
    try {
      sweepOne(join(deps.stateDir, name), ownsFirstRow);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) {
        logStoreError(deps, "cleanup", error);
      }
    }
  }
}

/**
 * Write a sanitized diagnostic entry into `<stateDir>/errors.log` (best-effort).
 */
export function logStoreError(
  deps: JsonlStoreDeps,
  name: string,
  error: unknown,
): void {
  try {
    const nowMs = deps.now();
    if (!Number.isFinite(nowMs)) return;
    if (!lstatSync(deps.stateDir).isDirectory()) return;
    const logPath = join(deps.stateDir, "errors.log");
    if (!regularOrMissing(logPath)) return;
    const fd = openRegular(
      logPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
      0o600,
    );
    try {
      if (fstatSync(fd).size > MAX_ERROR_LOG_BYTES) {
        ftruncateSync(fd, 0);
      }
      const safeName = name.replace(/[\r\n]/g, " ").slice(0, 64);
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = rawMessage.replace(/[\r\n]/g, " ").slice(0, 200);
      const entry = `${new Date(nowMs).toISOString()} ${safeName}: ${safeMessage}\n`;
      writeAll(fd, Buffer.from(entry, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    /* logging is best effort */
  }
}

/**
 * Read parsed rows from UTC yesterday and today `<prefix>.YYYYMMDD.jsonl` files.
 * Returns `[]` if missing, or `null` when `stateDir`/target is symlinked or unreadable.
 */
export function readRecentRows<R>(
  prefix: string,
  parseRow: (line: string) => R | null,
  deps: JsonlStoreDeps,
): R[] | null {
  if (!isSafePrefix(prefix)) return null;
  const nowMs = deps.now();
  if (!Number.isFinite(nowMs)) return null;

  try {
    const dirStat = lstatSync(deps.stateDir);
    if (!dirStat.isDirectory()) return null;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    logStoreError(deps, "read", error);
    return null;
  }

  const dates = [utcDate(nowMs - DAY_MS), utcDate(nowMs)];
  const uniqueDates = dates[0] === dates[1] ? [dates[0] as string] : dates;
  const rows: R[] = [];

  for (const date of uniqueDates) {
    const filePath = join(deps.stateDir, `${prefix}.${date}.jsonl`);
    let lines: string[] | null;
    try {
      lines = readTailLines(filePath);
    } catch (error) {
      logStoreError(deps, "read", error);
      return null;
    }
    if (lines === null) return null;
    for (const line of lines) {
      const parsed = parseRow(line);
      if (parsed !== null) rows.push(parsed);
    }
  }

  return rows;
}

/**
 * Append one JSONL row to `<stateDir>/<prefix>.YYYYMMDD.jsonl` without following symlinks,
 * then sweep expired owned files (`date <= cutoff`).
 */
export function appendRow(
  prefix: string,
  row: object,
  ownsFirstRow: (firstRow: unknown) => boolean,
  deps: JsonlStoreDeps,
): boolean {
  if (!isSafePrefix(prefix)) return false;
  const nowMs = deps.now();
  if (!Number.isFinite(nowMs)) return false;

  let line: string;
  try {
    line = `${JSON.stringify(row)}\n`;
  } catch (error) {
    logStoreError(deps, "append", error);
    return false;
  }
  const encoded = Buffer.from(line, "utf8");
  if (encoded.length > MAX_LINE_BYTES) {
    logStoreError(deps, "append", new Error("row exceeds 512 bytes"));
    return false;
  }

  try {
    try {
      if (!lstatSync(deps.stateDir).isDirectory()) return false;
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
      if (!lstatSync(deps.stateDir).isDirectory()) return false;
    }

    const filePath = join(deps.stateDir, `${prefix}.${utcDate(nowMs)}.jsonl`);
    if (!regularOrMissing(filePath)) return false;

    const fd = openRegular(
      filePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
      0o600,
    );
    try {
      writeAll(fd, encoded);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    logStoreError(deps, "append", error);
    return false;
  }

  cleanupExpiredFiles(deps, ownsFirstRow, nowMs);
  return true;
}
