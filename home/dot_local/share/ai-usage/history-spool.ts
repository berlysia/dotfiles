import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type {
  ImportCursor,
  RateLimitSample,
  RateLimitWindow,
  ReadResult,
} from "./history-types.ts";

const SPOOL_FILE = "claude-rate-limits.ndjson";
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 4096;
const WINDOWS: readonly string[] = ["five_hour", "seven_day"];

function count(skipped: Record<string, number>, kind: string): void {
  skipped[kind] = (skipped[kind] ?? 0) + 1;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseLine(
  line: Buffer,
  skipped: Record<string, number>,
): RateLimitSample | undefined {
  if (line.length > MAX_LINE_BYTES) {
    count(skipped, "line_too_long");
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString("utf8"));
  } catch {
    count(skipped, "bad_json");
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    count(skipped, "bad_json");
    return undefined;
  }
  const row = parsed as Record<string, unknown>;
  if (row.v !== 1) {
    count(skipped, "unknown_version");
    return undefined;
  }
  if (typeof row.window === "string" && !WINDOWS.includes(row.window)) {
    count(skipped, "unknown_window");
    return undefined;
  }
  const { window, sampledAt, usedPercent, resetsAt } = row;
  if (
    typeof window !== "string" ||
    !isPositiveSafeInteger(sampledAt) ||
    typeof usedPercent !== "number" ||
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    !isPositiveSafeInteger(resetsAt)
  ) {
    count(skipped, "invalid_value");
    return undefined;
  }
  return {
    service: "claude_code",
    window: window as RateLimitWindow,
    sampledAt,
    usedPercent,
    resetsAt,
  };
}

/**
 * Reads the samples bin/record-rate-limits.ts appended. Only the spool file is read (not
 * claude-last.json, tmp files or errors.log). Nothing is followed through a symlink.
 */
export function readClaudeSpool(
  spoolDir: string,
  options: { cursors?: Map<string, ImportCursor>; maxScanBytes?: number } = {},
): ReadResult {
  const samples: RateLimitSample[] = [];
  const skipped: Record<string, number> = {};
  const cursors = options.cursors ?? new Map<string, ImportCursor>();
  const budget = options.maxScanBytes ?? MAX_SCAN_BYTES;
  if (!Number.isSafeInteger(budget) || budget < 2 * MAX_LINE_BYTES)
    throw new RangeError("Claude scan budget must be at least 8 KiB");
  const file = path.resolve(spoolDir, SPOOL_FILE);

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(spoolDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      count(skipped, "read_error");
    return { samples, skipped };
  }
  if (dirStat.isSymbolicLink()) {
    count(skipped, "symlink");
    return { samples, skipped };
  }
  if (!dirStat.isDirectory()) return { samples, skipped };

  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      count(skipped, "symlink");
    else if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      count(skipped, "read_error");
    return { samples, skipped };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { samples, skipped };
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    function anchor(offset: number): string {
      const buffer = Buffer.alloc(Math.min(offset, 64));
      const read = fs.readSync(
        fd,
        buffer,
        0,
        buffer.length,
        offset - buffer.length,
      );
      return createHash("sha256")
        .update(buffer.subarray(0, read))
        .digest("hex");
    }
    const previous = cursors.get(file);
    const resume =
      previous &&
      previous.identity === identity &&
      stat.size >= previous.size &&
      !(stat.size === previous.size && stat.mtimeMs !== previous.mtime) &&
      previous.anchor === anchor(previous.offset);
    let position = resume ? previous.offset : 0;
    if (resume && position === stat.size) return { samples, skipped };
    let committed = position;
    let oversized = resume ? previous.dropping : false;
    let parts: Buffer[] = [];
    let length = 0;
    const end = Math.min(stat.size, position + budget);
    // Read only up to the size seen now; bytes appended while reading belong to the next call.
    const buffer = Buffer.alloc(64 * 1024);
    while (position < end) {
      const chunkStart = position;
      const read = fs.readSync(
        fd,
        buffer,
        0,
        Math.min(buffer.length, end - position),
        position,
      );
      if (read === 0) break;
      position += read;
      let start = 0;
      for (let index = 0; index < read; index++) {
        if (buffer[index] !== 10) continue;
        if (!oversized) {
          // Allow a trailing CR in addition to the 4096-byte JSON line.
          if (length + index - start > MAX_LINE_BYTES + 1)
            count(skipped, "line_too_long");
          else {
            let line = Buffer.concat([...parts, buffer.subarray(start, index)]);
            if (line.at(-1) === 13) line = line.subarray(0, -1);
            if (line.length > 0) {
              const sample = parseLine(line, skipped);
              if (sample) samples.push(sample);
            }
          }
        }
        committed = chunkStart + index + 1;
        parts = [];
        length = 0;
        oversized = false;
        start = index + 1;
      }
      if (start < read && !oversized) {
        length += read - start;
        if (length > MAX_LINE_BYTES + 1) {
          oversized = true;
          count(skipped, "line_too_long");
          parts = [];
        } else parts.push(Buffer.from(buffer.subarray(start, read)));
      }
    }
    // Ordinary unterminated tails stay at their start until a newline arrives.
    // An oversized tail is discarded through its next newline, even across requests.
    const offset = oversized ? position : committed;
    cursors.set(file, {
      identity,
      offset,
      size: stat.size,
      mtime: stat.mtimeMs,
      dropping: oversized,
      anchor: anchor(offset),
    });
    if (position < stat.size) count(skipped, "scan_pending");
    return { samples, skipped };
  } finally {
    fs.closeSync(fd);
  }
}
