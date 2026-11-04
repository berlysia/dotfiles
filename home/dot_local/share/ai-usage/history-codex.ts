import fs from "node:fs";
import { readdir, open } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { CodexCursor, ReadResult } from "./history-types.ts";

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 20_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Only quota observations leave the reader; conversation and token counts do not. */
export async function readCodexSessions(
  codexHome: string,
  options: {
    cursors?: Map<string, CodexCursor>;
    since?: number;
    maxScanBytes?: number;
  } = {},
): Promise<ReadResult> {
  const result: ReadResult = { samples: [], skipped: {} };
  const count = (kind: string) => {
    result.skipped[kind] = (result.skipped[kind] ?? 0) + 1;
  };
  let bytesRead = 0;
  let entriesRead = 0;
  const cursors = options.cursors ?? new Map<string, CodexCursor>();
  const scanBudget = options.maxScanBytes ?? MAX_SCAN_BYTES;
  if (!Number.isSafeInteger(scanBudget) || scanBudget < 2 * MAX_LINE_BYTES)
    throw new RangeError("Codex scan budget must be at least 2 MiB");
  const since = options.since ?? 0;
  for (const [file, cursor] of cursors) {
    if (cursor.mtime < since) cursors.delete(file);
  }

  function parseLine(line: Buffer): void {
    if (!line.includes('"rate_limits"')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString("utf8"));
    } catch {
      count("bad_json");
      return;
    }
    const row = record(parsed);
    const payload = record(row?.payload);
    if (row?.type !== "event_msg" || payload?.type !== "token_count") return;
    const limits = record(payload.rate_limits);
    if (!limits) return;
    if (limits.limit_id != null && limits.limit_id !== "codex") {
      count("other_limit");
      return;
    }
    const sampledAt =
      typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (!positiveInteger(sampledAt)) {
      count("invalid_value");
      return;
    }
    for (const key of ["primary", "secondary"]) {
      const window = record(limits[key]);
      if (!window) continue;
      const {
        used_percent: usedPercent,
        resets_at: resetsAt,
        window_minutes: minutes,
      } = window;
      if (minutes !== 300 && minutes !== 10_080) {
        count("unknown_window");
        continue;
      }
      if (
        typeof usedPercent !== "number" ||
        !Number.isFinite(usedPercent) ||
        usedPercent < 0 ||
        usedPercent > 100 ||
        !positiveInteger(resetsAt) ||
        resetsAt > 8_640_000_000_000
      ) {
        count("invalid_value");
        continue;
      }
      result.samples.push({
        service: "codex",
        window: minutes === 300 ? "five_hour" : "seven_day",
        sampledAt,
        usedPercent,
        resetsAt,
      });
    }
  }

  async function readFile(file: string): Promise<void> {
    const handle = await open(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      if (stat.mtimeMs < since) {
        cursors.delete(file);
        return;
      }
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      async function anchor(offset: number): Promise<string> {
        const buffer = Buffer.alloc(Math.min(offset, 64));
        const { bytesRead } = await handle.read(
          buffer,
          0,
          buffer.length,
          offset - buffer.length,
        );
        return createHash("sha256")
          .update(buffer.subarray(0, bytesRead))
          .digest("hex");
      }
      const previous = cursors.get(file);
      const resume =
        previous &&
        previous.identity === identity &&
        stat.size >= previous.size &&
        !(stat.size === previous.size && stat.mtimeMs !== previous.mtime) &&
        previous.anchor === (await anchor(previous.offset));
      let position = resume ? previous.offset : 0;
      let committed = position;
      let oversized = resume ? previous.dropping : false;
      const end = Math.min(
        stat.size,
        position + MAX_FILE_BYTES,
        position + scanBudget - bytesRead,
      );
      if (
        position < stat.size &&
        end - position < 2 * MAX_LINE_BYTES &&
        end !== stat.size
      ) {
        count("scan_pending");
        return;
      }
      const buffer = Buffer.alloc(64 * 1024);
      let parts: Buffer[] = [];
      let length = 0;
      while (position < end) {
        const chunkStart = position;
        const { bytesRead: read } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, end - position),
          position,
        );
        if (read === 0) break;
        position += read;
        bytesRead += read;
        let start = 0;
        for (let index = 0; index < read; index++) {
          if (buffer[index] !== 10) continue;
          const tail = buffer.subarray(start, index);
          if (!oversized && length + tail.length <= MAX_LINE_BYTES)
            parseLine(Buffer.concat([...parts, tail]));
          else if (!oversized) count("line_too_long");
          committed = chunkStart + index + 1;
          parts = [];
          length = 0;
          oversized = false;
          start = index + 1;
        }
        if (start < read && !oversized) {
          length += read - start;
          if (length > MAX_LINE_BYTES) {
            oversized = true;
            count("line_too_long");
            parts = [];
          } else parts.push(Buffer.from(buffer.subarray(start, read)));
        }
      }
      // An unterminated tail may still be being appended by Codex.
      const offset = oversized ? position : committed;
      cursors.set(file, {
        identity,
        offset,
        size: stat.size,
        mtime: stat.mtimeMs,
        dropping: oversized,
        anchor: await anchor(offset),
      });
      if (position < stat.size) count("scan_pending");
    } finally {
      await handle.close();
    }
  }

  async function walk(dir: string): Promise<void> {
    const handle = await open(
      dir,
      fs.constants.O_RDONLY |
        fs.constants.O_DIRECTORY |
        fs.constants.O_NOFOLLOW,
    );
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => b.name.localeCompare(a.name));
      for (const entry of entries) {
        if (++entriesRead > MAX_ENTRIES) {
          count("scan_limit");
          return;
        }
        if (bytesRead >= scanBudget) {
          count("scan_pending");
          return;
        }
        const file = path.join(dir, entry.name);
        try {
          if (entry.isSymbolicLink()) count("symlink");
          else if (entry.isDirectory()) await walk(file);
          else if (entry.isFile() && entry.name.endsWith(".jsonl"))
            await readFile(file);
        } catch (error) {
          count(
            (error as NodeJS.ErrnoException).code === "ELOOP"
              ? "symlink"
              : "read_error",
          );
        }
      }
    } finally {
      await handle.close();
    }
  }

  for (const name of ["sessions", "archived_sessions"]) {
    try {
      await walk(path.join(codexHome, name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT")
        count(
          code === "ELOOP" || code === "ENOTDIR" ? "symlink" : "read_error",
        );
    }
  }
  return result;
}
