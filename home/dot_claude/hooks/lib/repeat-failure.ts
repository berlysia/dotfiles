import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { isSafeSessionId } from "./session-id.ts";

export type Tool = "Bash" | "Edit" | "Write" | "MultiEdit" | "NotebookEdit";
export type Event = {
  sessionId: string;
  agentId?: string;
  id: string;
  tool: Tool;
} & ({ event: "pre"; target: string } | { event: "post"; outcome: string });
type Row =
  | { ev: "pre"; key: string; id: string; at: number }
  | { ev: "post"; id: string; outcome: string; at: number };
const DAY = 86400000;
const WINDOW = 256 * 1024;
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const date = (time: number) =>
  new Date(time).toISOString().slice(0, 10).replaceAll("-", "");
const keyOf = (tool: Tool, target: string) =>
  createHash("sha256")
    .update(JSON.stringify([tool, target]))
    .digest("hex");
export { keyOf };

function regularOrMissing(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}
function openRegular(path: string, mode: number, permissions = 0o600): number {
  const fd = openSync(path, mode | flags, permissions);
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error("not a regular file");
  }
  return fd;
}
function logError(
  dir: string,
  now: number,
  name: string,
  error: unknown,
): void {
  try {
    if (!lstatSync(dir).isDirectory()) return;
    const path = join(dir, "errors.log");
    if (!regularOrMissing(path)) return;
    const fd = openRegular(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
    );
    try {
      if (fstatSync(fd).size > 65536) ftruncateSync(fd, 0);
      const message = String(error instanceof Error ? error.message : error)
        .slice(0, 200)
        .replace(/[\r\n]/g, " ");
      writeSync(fd, `${new Date(now).toISOString()} ${name}: ${message}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* logging is best effort */
  }
}
function parseRow(line: string): Row | null {
  try {
    const r: unknown = JSON.parse(line);
    if (!r || typeof r !== "object") return null;
    const v = r as Record<string, unknown>;
    if (
      typeof v.id !== "string" ||
      typeof v.at !== "number" ||
      !Number.isFinite(v.at)
    )
      return null;
    if (
      v.ev === "pre" &&
      typeof v.key === "string" &&
      /^[a-f0-9]{64}$/.test(v.key)
    )
      return v as Row;
    if (
      v.ev === "post" &&
      typeof v.outcome === "string" &&
      /^(ok|drop|exit:\d{1,3})$/.test(v.outcome)
    )
      return v as Row;
  } catch {
    /* ignore malformed records */
  }
  return null;
}
function readTail(path: string): Row[] {
  let fd: number;
  try {
    fd = openRegular(path, constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - WINDOW);
    const offset = Math.max(0, start - 1);
    const buf = Buffer.alloc(size - offset);
    const count = readSync(fd, buf, 0, buf.length, offset);
    let content = buf.subarray(0, count).toString("utf8");
    if (start > 0) {
      const boundary = content[0];
      content = content.slice(1);
      if (boundary !== "\n") content = content.slice(content.indexOf("\n") + 1);
    }
    if (!content.endsWith("\n"))
      content = content.slice(0, Math.max(0, content.lastIndexOf("\n") + 1));
    return content
      .split("\n")
      .map(parseRow)
      .filter((row): row is Row => row !== null);
  } finally {
    closeSync(fd);
  }
}
// A sweep failure must not cost the caller its notice: another session may
// delete the same old file first (ENOENT) or leave one unreadable, so each file
// is tried on its own and failures only go to errors.log.
function cleanup(dir: string, now: number): void {
  const cutoff = date(now - 2 * DAY);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    logError(dir, now, "cleanup", error);
    return;
  }
  for (const name of names) {
    const match = /\.(\d{8})\.jsonl$/.exec(name);
    if (!match || !match[1] || match[1] > cutoff) continue;
    try {
      sweepOne(join(dir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        logError(dir, now, "cleanup", error);
    }
  }
}
function sweepOne(path: string): void {
  if (!lstatSync(path).isFile()) return;
  const fd = openRegular(path, constants.O_RDONLY);
  try {
    const buf = Buffer.alloc(513);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString("utf8").split("\n")[0] ?? "";
    let value: unknown;
    try {
      value = JSON.parse(first);
    } catch {
      return;
    }
    if (
      value &&
      typeof value === "object" &&
      ["pre", "post"].includes(String((value as Record<string, unknown>).ev))
    )
      unlinkSync(path);
  } finally {
    closeSync(fd);
  }
}

export function record(
  event: Event,
  deps: { stateDir: string; now: () => number },
): string | null {
  const now = deps.now();
  const { stateDir } = deps;
  if (
    !isSafeSessionId(event.sessionId) ||
    (event.agentId !== undefined && !isSafeSessionId(event.agentId)) ||
    !event.id ||
    Buffer.byteLength(event.id) > 200
  )
    return null;
  try {
    try {
      if (!lstatSync(stateDir).isDirectory()) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      if (!lstatSync(stateDir).isDirectory()) return null;
    }
    const prefix =
      event.sessionId +
      (event.agentId === undefined ? "" : `.agent-${event.agentId}`);
    const today = join(stateDir, `${prefix}.${date(now)}.jsonl`);
    const yesterday = join(stateDir, `${prefix}.${date(now - DAY)}.jsonl`);
    if (!regularOrMissing(today) || !regularOrMissing(yesterday)) return null;
    let notice: string | null = null;
    let row: Row;
    if (event.event === "pre") {
      const key = keyOf(event.tool, event.target);
      const rows = [...readTail(yesterday), ...readTail(today)].filter(
        (r) => r.at >= now - DAY && r.at <= now,
      );
      const posts = new Map<string, string>();
      for (const r of rows) if (r.ev === "post") posts.set(r.id, r.outcome);
      const outcomes = rows
        .filter(
          (r): r is Extract<Row, { ev: "pre" }> =>
            r.ev === "pre" && r.key === key,
        )
        .sort((a, b) => a.at - b.at)
        .map((r) => posts.get(r.id) ?? (now - r.at >= 2000 ? "blocked" : null))
        .filter((x): x is string => x !== null);
      const recent = outcomes.slice(-2);
      if (
        recent.length === 2 &&
        recent[0] !== undefined &&
        recent[0] === recent[1]
      ) {
        if (recent[0] === "blocked")
          notice = `[repeat-failure] ${event.tool} の同じ対象への直前 2 回は実行まで届きませんでした。拒否や失敗の理由を確認し、やり方を見直してください。理由を確認した再試行なら続けてかまいません。`;
        else if (recent[0].startsWith("exit:") && event.tool === "Bash")
          notice = `[repeat-failure] Bash の同じ呼び出しは直前 2 回とも終了コード ${recent[0].slice(5)} で失敗しました。失敗の出力を確認し、やり方を見直してください。原因を修正した後の確認なら続けてかまいません。`;
      }
      row = { ev: "pre", key, id: event.id, at: now };
    } else row = { ev: "post", id: event.id, outcome: event.outcome, at: now };
    const line = `${JSON.stringify(row)}\n`;
    if (Buffer.byteLength(line) > 512) return null;
    const fd = openRegular(
      today,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
    );
    try {
      writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
    cleanup(stateDir, now);
    return notice;
  } catch (error) {
    logError(stateDir, now, "record", error);
    return null;
  }
}
