import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { withStoreLock } from "../agent-learnings/core/lock.ts";
import { assertSafeId, BoardStoreError, ensureLayout } from "./store.ts";

// セッションごとの状態（結び・注入済みの id・予算・show --since の位置・前回見た作業場の印）と、
// 外の内容を読んだ印。印は状態とは別のファイルで、作るだけで書き換えない（状態の書き戻しで消えないように）

export type Stamp = { mtimeMs: number; size: number };
export type SessionState = {
  v: 1;
  joined: string | null;
  injected: string[];
  budget: { count: number; bytes: number };
  since: Record<string, string>;
  seen: Record<string, Stamp>;
};

const LOCK_WAIT_MS = 5000;

export const emptyState = (): SessionState => ({
  v: 1,
  joined: null,
  injected: [],
  budget: { count: 0, bytes: 0 },
  since: {},
  seen: {},
});

const sessionsDir = (root: string) => join(root, "sessions");
const statePath = (root: string, session: string) =>
  join(sessionsDir(root), `${session}.json`);
const taintPath = (root: string, session: string) =>
  join(sessionsDir(root), `${session}.tainted`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// 壊れた状態ファイルは空の状態として扱う（結びが外れるだけで、印は別ファイルなので残る）
export function readState(root: string, session: string): SessionState {
  assertSafeId(session, "session id");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath(root, session), "utf8"));
  } catch {
    return emptyState();
  }
  if (!isRecord(parsed)) return emptyState();
  const state = emptyState();
  if (typeof parsed.joined === "string") state.joined = parsed.joined;
  if (Array.isArray(parsed.injected))
    state.injected = parsed.injected.filter(
      (id): id is string => typeof id === "string",
    );
  if (isRecord(parsed.budget)) {
    const { count, bytes } = parsed.budget;
    if (typeof count === "number") state.budget.count = count;
    if (typeof bytes === "number") state.budget.bytes = bytes;
  }
  if (isRecord(parsed.since))
    for (const [k, v] of Object.entries(parsed.since))
      if (typeof v === "string") state.since[k] = v;
  if (isRecord(parsed.seen))
    for (const [k, v] of Object.entries(parsed.seen))
      if (
        isRecord(v) &&
        typeof v.mtimeMs === "number" &&
        typeof v.size === "number"
      )
        state.seen[k] = { mtimeMs: v.mtimeMs, size: v.size };
  return state;
}

// 状態をセッションの lock の下で読み、変え、一時ファイルと rename で書き戻す
export async function updateState<T>(
  root: string,
  session: string,
  fn: (state: SessionState) => T,
): Promise<T> {
  assertSafeId(session, "session id");
  ensureLayout(root);
  const result = await withStoreLock(
    sessionsDir(root),
    { waitMs: LOCK_WAIT_MS, lockName: `${session}.lock` },
    () => {
      const state = readState(root, session);
      const value = fn(state);
      const path = statePath(root, session);
      const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      renameSync(tmp, path);
      return value;
    },
  );
  if (!result.ok) throw new BoardStoreError(`session lock ${result.reason}`);
  return result.value;
}

export function isTainted(root: string, session: string): boolean {
  assertSafeId(session, "session id");
  return existsSync(taintPath(root, session));
}

export type Taint = { at: string | null; reason: string | null };
const MAX_REASON_CHARS = 120;

// 最初に印を付けた理由だけを残す（作るだけで書き換えないので、後の理由で上書きされない）
export function markTainted(
  root: string,
  session: string,
  reason: string | null = null,
  now: Date = new Date(),
): void {
  assertSafeId(session, "session id");
  ensureLayout(root);
  let fd: number;
  try {
    fd = openSync(taintPath(root, session), "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return;
  }
  try {
    const taint: Taint = {
      at: now.toISOString(),
      reason: reason === null ? null : reason.slice(0, MAX_REASON_CHARS),
    };
    writeSync(fd, JSON.stringify(taint));
  } finally {
    closeSync(fd);
  }
}

// 印が無ければ null。理由を書く前の版が作った空の印は、理由も時刻も null として返す
export function readTaint(root: string, session: string): Taint | null {
  assertSafeId(session, "session id");
  let raw: string;
  try {
    raw = readFileSync(taintPath(root, session), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed))
      return {
        at: typeof parsed.at === "string" ? parsed.at : null,
        reason: typeof parsed.reason === "string" ? parsed.reason : null,
      };
  } catch {
    // 空や壊れた中身は、理由の分からない印として扱う
  }
  return { at: null, reason: null };
}
