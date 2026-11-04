import fs from "node:fs";
import path from "node:path";
import type { ImportCursor, ReadResult } from "./history-types.ts";

const MAX_STORE_BYTES = 4 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** usage-line rewrites a small snapshot; byte offsets do not apply to this source. */
export function readClaudeModStore(
  claudeHome: string,
  fingerprints?: Map<string, ImportCursor>,
): ReadResult {
  const result: ReadResult = { samples: [], skipped: {} };
  const count = (kind: string) => {
    result.skipped[kind] = (result.skipped[kind] ?? 0) + 1;
  };
  const directory = path.join(claudeHome, "plugins", "store");
  let entries: string[];
  try {
    for (const dir of [
      claudeHome,
      path.join(claudeHome, "plugins"),
      directory,
    ]) {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink()) {
        count("symlink");
        return result;
      }
      if (!stat.isDirectory()) return result;
    }
    entries = fs
      .readdirSync(directory)
      .filter((name) => /^usage-line_[\w.-]+\.json$/.test(name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") count("read_error");
    return result;
  }
  let totalBytes = 0;
  for (const name of entries.slice(0, 32)) {
    try {
      const file = path.join(directory, name);
      const fd = fs.openSync(
        file,
        fs.constants.O_RDONLY |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK,
      );
      let value: unknown;
      let fingerprint: ImportCursor | undefined;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) continue;
        const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
        const previous = fingerprints?.get(file);
        if (
          previous?.identity === identity &&
          previous.size === stat.size &&
          previous.mtime === stat.mtimeMs
        )
          continue;
        fingerprint = {
          identity,
          offset: stat.size,
          size: stat.size,
          mtime: stat.mtimeMs,
          dropping: false,
          anchor: "",
        };
        if (
          stat.size > MAX_STORE_BYTES ||
          totalBytes + stat.size > 2 * MAX_STORE_BYTES
        ) {
          count("too_large");
          continue;
        }
        totalBytes += stat.size;
        const buffer = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < buffer.length) {
          const read = fs.readSync(
            fd,
            buffer,
            offset,
            buffer.length - offset,
            offset,
          );
          if (!read) break;
          offset += read;
        }
        try {
          value = JSON.parse(buffer.subarray(0, offset).toString("utf8"));
        } catch {
          count("bad_json");
          continue;
        }
      } finally {
        fs.closeSync(fd);
      }
      if (!object(value)) {
        count("bad_json");
        continue;
      }
      if (fingerprint) fingerprints?.set(file, fingerprint);
      for (const [key, rows] of Object.entries(value)) {
        if (!key.startsWith("samples:v1:")) continue;
        if (!Array.isArray(rows)) {
          count("invalid_value");
          continue;
        }
        for (const row of rows as unknown[]) {
          if (!Array.isArray(row) || row.length !== 4) {
            count("invalid_value");
            continue;
          }
          const [sampledAt, window, usedPercent, resetsAt] = row as unknown[];
          if (
            !positiveInteger(sampledAt) ||
            !positiveInteger(resetsAt) ||
            (window !== 0 && window !== 1) ||
            typeof usedPercent !== "number" ||
            !Number.isFinite(usedPercent) ||
            usedPercent < 0 ||
            usedPercent > 100
          ) {
            count("invalid_value");
            continue;
          }
          result.samples.push({
            service: "claude_code",
            window: window === 0 ? "five_hour" : "seven_day",
            sampledAt,
            usedPercent,
            resetsAt,
          });
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") count(code === "ELOOP" ? "symlink" : "read_error");
    }
  }
  if (entries.length > 32) count("scan_limit");
  return result;
}
