import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { type FetchOpts, isRecord } from "../lib.ts";

/**
 * Muse (personal agent) weekly usage, asked over torifune with the
 * muse-usage/v1 contract. The reply is asynchronous (Muse polls its inbox
 * every ~30 minutes), so each run only advances a small state machine kept in
 * query.json: poll for a reply, then send a new query when one is due.
 *
 * The torifune client runs in session mode against an ai-usage-private session
 * store. Plain `send`/`inbox` would advance the user's own inbox cursor and
 * consume their unread messages.
 */

export const MUSE_PARTICIPANT_ID = "p_69094522258899f2";
const SCHEMA = "muse-usage/v1";
const QUERY_BODY = JSON.stringify({ schema: SCHEMA, type: "query" });
const HOUR_MS = 3_600_000;
const POLL_INTERVAL_MS = 10 * 60_000;
const REPLIED_INTERVAL_MS = 3 * HOUR_MS;
const FIRST_RETRY_MS = 90 * 60_000;
const MAX_INTERVAL_MS = 12 * HOUR_MS;
const MAX_BACKOFF_EXPONENT = 3; // 90 min * 2^3 = 12 h
const KEPT_QUERIES = 5;
const MAX_INBOX_LINES = 200;
const MAX_REPLY_BYTES = 4096;
const MAX_FUTURE_CHECKED_MS = 5 * 60_000;
const MAX_RESET_AHEAD_MS = 8 * 86_400_000;
const MAX_STATE_BYTES = 65_536;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
// The unassigned listing holds everybody's unclaimed messages and has no line
// cap: a match may sit behind any number of unrelated lines.
const MAX_UNASSIGNED_BYTES = 8 * 1024 * 1024;
const DEFAULT_CLIENT = ["workspace", "torifune", "cf", "client", "torifune.ts"];
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export type MuseReply = {
  plan: string | null;
  weekly: { usedPercent: number | null; resetsAt: string | null } | null;
  additionalTokens: {
    usedPercent: number | null;
    remaining: string | null;
  } | null;
  /** ISO 8601; null when Muse gave none or a time implausibly far ahead. */
  checkedAt: string | null;
};

export type MuseUsage =
  | { configured: false }
  | {
      configured: true;
      reply: MuseReply | null;
      receivedAt: number | null;
      pending: boolean;
      unanswered: number;
      /** ISO 8601 send time of the first query of the current unanswered run. */
      unansweredSince: string | null;
      busy?: true;
    };

type QueryRecord = { id: string; seq: number; sentAt: number };
type QueryState = {
  v: 1;
  sessionId: string | null;
  queries: QueryRecord[];
  attemptedAt: number | null;
  polledAt: number | null;
  unanswered: number;
  unansweredSince: number | null;
  answered: boolean;
  reply: MuseReply | null;
  receivedAt: number | null;
};

export type MuseDeps = {
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  // Byte cap of the `inbox --unassigned` listing (tests lower it).
  unassignedMaxBytes?: number;
};

function emptyState(): QueryState {
  return {
    v: 1,
    sessionId: null,
    queries: [],
    attemptedAt: null,
    polledAt: null,
    unanswered: 0,
    unansweredSince: null,
    answered: false,
    reply: null,
    receivedAt: null,
  };
}

function finiteOrNull(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function parseIso(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const BIDI_CONTROLS = new Set([
  0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067,
  0x2068, 0x2069,
]);

// Strip ANSI escapes, control characters and bidi controls from text that is
// printed to a terminal. Written as a scan, not a regex, so that no control
// character appears in the source.
function cleanText(value: string): string {
  const characters = [...value];
  let result = "";
  for (let i = 0; i < characters.length; i++) {
    const code = characters[i]?.codePointAt(0) ?? 0;
    if (code === 0x1b) {
      const kind = characters[i + 1];
      if (kind === "[") {
        i += 2;
        while (i < characters.length) {
          const final = characters[i]?.codePointAt(0) ?? 0;
          if (final >= 0x40 && final <= 0x7e) break;
          i++;
        }
      } else if (kind === "]") {
        i += 2;
        while (i < characters.length) {
          if (characters[i] === "\u0007") break;
          if (characters[i] === "\u001b" && characters[i + 1] === "\\") {
            i++;
            break;
          }
          i++;
        }
      } else i++;
      continue;
    }
    if (code < 32 || (code >= 0x7f && code <= 0x9f) || BIDI_CONTROLS.has(code))
      continue;
    result += characters[i];
  }
  return result.slice(0, 40);
}

function textOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("invalid_reply");
  return cleanText(value);
}

function percentOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error("invalid_reply");
  return value;
}

function timeOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const ms = parseIso(value);
  if (ms === null) throw new Error("invalid_reply");
  return ms;
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new Error("invalid_reply");
  return value;
}

/** Validates a reply body. Never puts field values into the error. */
export function parseReply(text: string, receivedAt: number): MuseReply {
  if (Buffer.byteLength(text, "utf8") > MAX_REPLY_BYTES)
    throw new Error("invalid_reply");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("invalid_reply");
  }
  if (!isRecord(body) || body.schema !== SCHEMA || body.type !== "usage")
    throw new Error("invalid_reply");
  const weekly = objectOrNull(body.weekly);
  const additional = objectOrNull(body.additional_tokens);
  const plan = textOrNull(body.plan);
  const weeklyUsed = weekly ? percentOrNull(weekly.used_percent) : null;
  const resetsAt = weekly ? timeOrNull(weekly.resets_at) : null;
  if (resetsAt !== null && resetsAt > receivedAt + MAX_RESET_AHEAD_MS)
    throw new Error("invalid_reply");
  const additionalUsed = additional
    ? percentOrNull(additional.used_percent)
    : null;
  const remaining = additional ? textOrNull(additional.remaining) : null;
  let checked = timeOrNull(body.checked_at);
  // A clock slightly ahead is rounded to the receipt time; one far ahead
  // would pin "latest" forever, so it counts as unknown.
  if (checked !== null && checked > receivedAt + MAX_FUTURE_CHECKED_MS)
    checked = null;
  else if (checked !== null && checked > receivedAt) checked = receivedAt;
  return {
    plan,
    weekly: weekly
      ? {
          usedPercent: weeklyUsed,
          resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
        }
      : null,
    additionalTokens: additional
      ? { usedPercent: additionalUsed, remaining }
      : null,
    checkedAt: checked === null ? null : new Date(checked).toISOString(),
  };
}

function observedAt(reply: MuseReply, receivedAt: number): number {
  const checked = reply.checkedAt === null ? null : Date.parse(reply.checkedAt);
  return checked === null || !Number.isFinite(checked) ? receivedAt : checked;
}

function backoffMs(unanswered: number): number {
  const exponent = Math.min(Math.max(unanswered - 1, 0), MAX_BACKOFF_EXPONENT);
  return Math.min(FIRST_RETRY_MS * 2 ** exponent, MAX_INTERVAL_MS);
}

function isPending(state: QueryState): boolean {
  return state.queries.length > 0 && !state.answered;
}

function sendDue(state: QueryState, now: number): boolean {
  if (state.attemptedAt === null) return true;
  const interval = state.answered
    ? REPLIED_INTERVAL_MS
    : backoffMs(state.unanswered);
  return now - state.attemptedAt >= interval;
}

// ---- files -----------------------------------------------------------------

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
}

function stateDirectory(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_STATE_HOME;
  const base =
    xdg && isAbsolute(xdg) ? xdg : join(homeOf(env), ".local", "state");
  const historyPath = env.AI_USAGE_DB
    ? resolve(env.AI_USAGE_DB)
    : join(base, "ai-usage", "usage.db");
  return join(dirname(historyPath), "muse");
}

function ensureDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const stat = fstatSync(fd);
    if (process.getuid && stat.uid !== process.getuid())
      throw new Error("muse_state_unsafe");
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

function readSecure(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw new Error("muse_state_unsafe");
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > MAX_STATE_BYTES ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error("muse_state_unsafe");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function writeAtomic(path: string, content: string): void {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file is ours; nothing else depends on it.
    }
    throw error;
  }
}

function validQueries(value: unknown): QueryRecord[] | null {
  if (!Array.isArray(value) || value.length > KEPT_QUERIES) return null;
  const result: QueryRecord[] = [];
  for (const row of value) {
    if (
      !isRecord(row) ||
      typeof row.id !== "string" ||
      !ID_PATTERN.test(row.id) ||
      typeof row.seq !== "number" ||
      !Number.isSafeInteger(row.seq) ||
      typeof row.sentAt !== "number" ||
      !Number.isFinite(row.sentAt)
    )
      return null;
    result.push({ id: row.id, seq: row.seq, sentAt: row.sentAt });
  }
  return result;
}

function storedIso(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("bad");
  return value;
}

function storedReply(value: unknown): MuseReply | null | undefined {
  if (value === null) return null;
  try {
    if (!isRecord(value)) return undefined;
    const weekly = objectOrNull(value.weekly);
    const additional = objectOrNull(value.additionalTokens);
    const checked =
      value.checkedAt === null
        ? null
        : (parseIso(value.checkedAt) ?? undefined);
    if (checked === undefined) return undefined;
    return {
      plan: textOrNull(value.plan),
      weekly: weekly
        ? {
            usedPercent: percentOrNull(weekly.usedPercent),
            resetsAt: storedIso(weekly.resetsAt),
          }
        : null,
      additionalTokens: additional
        ? {
            usedPercent: percentOrNull(additional.usedPercent),
            remaining: textOrNull(additional.remaining),
          }
        : null,
      checkedAt: checked === null ? null : String(value.checkedAt),
    };
  } catch {
    return undefined;
  }
}

function readState(path: string): QueryState {
  const raw = readSecure(path);
  if (raw === null) return emptyState();
  try {
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data) || data.v !== 1) throw new Error("bad");
    const queries = validQueries(data.queries);
    const reply = storedReply(data.reply);
    const attempted = finiteOrNull(data.attemptedAt);
    const polled = finiteOrNull(data.polledAt);
    const since = finiteOrNull(data.unansweredSince);
    const received = finiteOrNull(data.receivedAt);
    if (
      !queries ||
      reply === undefined ||
      attempted === undefined ||
      polled === undefined ||
      since === undefined ||
      received === undefined ||
      (data.sessionId !== null &&
        (typeof data.sessionId !== "string" ||
          !ID_PATTERN.test(data.sessionId))) ||
      typeof data.answered !== "boolean" ||
      typeof data.unanswered !== "number" ||
      !Number.isSafeInteger(data.unanswered) ||
      data.unanswered < 0 ||
      (reply !== null && received === null)
    )
      throw new Error("bad");
    return {
      v: 1,
      sessionId: data.sessionId,
      queries,
      attemptedAt: attempted,
      polledAt: polled,
      unanswered: data.unanswered,
      unansweredSince: since,
      answered: data.answered,
      reply,
      receivedAt: received,
    };
  } catch {
    // A damaged record is ignored, but its mtime still holds the send floor.
    const state = emptyState();
    try {
      state.attemptedAt = statSync(path).mtimeMs;
    } catch {
      // No mtime: treat as no earlier attempt.
    }
    return state;
  }
}

function saveState(path: string, state: QueryState): void {
  writeAtomic(path, `${JSON.stringify(state)}\n`);
}

// torifune writes the session store; keep it private and refuse a symlink.
function secureStore(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return;
    throw new Error("muse_state_unsafe");
  }
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error("muse_state_unsafe");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (process.getuid && fstatSync(fd).uid !== process.getuid())
      throw new Error("muse_state_unsafe");
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

// ---- lock ------------------------------------------------------------------

type Lock = { path: string; token: string };

function readLockTime(path: string): number | null {
  try {
    const raw = readSecure(path);
    if (raw === null) return null;
    const data: unknown = JSON.parse(raw);
    if (isRecord(data) && typeof data.createdAt === "number")
      return data.createdAt;
  } catch {
    // Fall through to mtime.
  }
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function createLock(path: string, now: number): Lock | null {
  const token = randomBytes(8).toString("hex");
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      return null;
    throw error;
  }
  try {
    writeFileSync(
      fd,
      JSON.stringify({ pid: process.pid, token, createdAt: now }),
      "utf8",
    );
  } finally {
    closeSync(fd);
  }
  return { path, token };
}

function acquireLock(path: string, now: number, staleMs: number): Lock | null {
  const first = createLock(path, now);
  if (first) return first;
  const created = readLockTime(path);
  if (created === null || now - created <= staleMs) return null;
  const moved = `${path}.stale.${randomBytes(6).toString("hex")}`;
  try {
    renameSync(path, moved);
  } catch {
    return null; // another process took it over first
  }
  const movedTime = readLockTime(moved);
  if (movedTime !== null && now - movedTime <= staleMs) {
    // What we moved was a fresh lock after all: put it back without
    // overwriting anything created in between.
    try {
      linkSync(moved, path);
    } catch {
      // Someone else holds the name now; the moved lock cannot be restored.
    }
    try {
      unlinkSync(moved);
    } catch {
      // Best effort.
    }
    return null;
  }
  try {
    unlinkSync(moved);
  } catch {
    // Best effort.
  }
  return createLock(path, now);
}

function releaseLock(lock: Lock): void {
  try {
    const raw = readSecure(lock.path);
    const data: unknown = raw === null ? null : JSON.parse(raw);
    if (isRecord(data) && data.token === lock.token) unlinkSync(lock.path);
  } catch {
    // A lock that cannot be read is not ours to remove.
  }
}

// ---- client ----------------------------------------------------------------

function profileExists(env: NodeJS.ProcessEnv): boolean {
  const candidates: string[] = [];
  if (env.TORIFUNE_CONFIG) candidates.push(env.TORIFUNE_CONFIG);
  if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME))
    candidates.push(join(env.XDG_CONFIG_HOME, "torifune", "config.json"));
  candidates.push(join(homeOf(env), ".config", "torifune", "config.json"));
  return candidates.some((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function resolveClient(env: NodeJS.ProcessEnv): string | null {
  const configured =
    env.AI_USAGE_TORIFUNE_CLIENT || join(homeOf(env), ...DEFAULT_CLIENT);
  try {
    const real = realpathSync(configured);
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function childEnv(
  env: NodeJS.ProcessEnv,
  sessionsPath: string,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      (key === "PATH" ||
        key === "HOME" ||
        key === "TORIFUNE_CONFIG" ||
        key.startsWith("XDG_"))
    )
      result[key] = value;
  }
  result.TORIFUNE_SESSIONS_STATE = sessionsPath;
  return result;
}

type Runner = (
  subcommand: string,
  args: string[],
  limit?: { maxBytes: number; overflow: string },
) => Promise<string>;

function makeRunner(
  client: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  deadline: number,
): Runner {
  // Bun hosts the CLI in production, but the client needs node >= 24.
  const node = process.versions.bun ? "node" : process.execPath;
  return (subcommand, args, limit = undefined) =>
    new Promise<string>((resolvePromise, reject) => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        reject(new Error(`torifune ${subcommand} timeout`));
        return;
      }
      const budget = Math.min(timeoutMs, remaining);
      const maxBytes = limit?.maxBytes ?? MAX_OUTPUT_BYTES;
      let settled = false;
      let output = "";
      let bytes = 0;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const child = spawn(node, [client, ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        settle(() => reject(new Error(`torifune ${subcommand} timeout`)));
      }, budget);
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          child.kill("SIGKILL");
          settle(() =>
            reject(
              new Error(limit?.overflow ?? `torifune ${subcommand} failed`),
            ),
          );
          return;
        }
        output += chunk.toString("utf8");
      });
      child.stderr.on("data", () => {
        // Drained and discarded: it may echo message contents.
      });
      child.on("error", () =>
        settle(() => reject(new Error(`torifune ${subcommand} failed`))),
      );
      child.on("close", (code) =>
        settle(() =>
          code === 0
            ? resolvePromise(output)
            : reject(new Error(`torifune ${subcommand} exited ${code}`)),
        ),
      );
    });
}

function jsonLines(output: string, limit: number): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(0, limit)
    .map((line) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        throw new Error("invalid_envelope");
      }
    });
}

// ---- main ------------------------------------------------------------------

function result(state: QueryState, busy = false): MuseUsage {
  return {
    configured: true,
    reply: state.reply,
    receivedAt: state.receivedAt,
    pending: isPending(state),
    unanswered: state.unanswered,
    unansweredSince:
      state.unansweredSince === null
        ? null
        : new Date(state.unansweredSince).toISOString(),
    ...(busy ? { busy: true as const } : {}),
  };
}

// A reply belongs to the query it names by id or by the query's seq (Muse
// answers with the seq as a string), and must come after that query.
function matchedQuery(
  line: Record<string, unknown>,
  queries: QueryRecord[],
): QueryRecord | undefined {
  if (typeof line.reply_to !== "string" || typeof line.seq !== "number")
    return undefined;
  const replyTo = line.reply_to;
  const seq = line.seq;
  return queries.find(
    (query) =>
      (query.id === replyTo || String(query.seq) === replyTo) &&
      seq > query.seq,
  );
}

function acceptReply(state: QueryState, text: unknown, now: number): boolean {
  try {
    if (typeof text !== "string") throw new Error("invalid_reply");
    const reply = parseReply(text, now);
    state.answered = true;
    state.unanswered = 0;
    state.unansweredSince = null;
    if (
      state.reply === null ||
      state.receivedAt === null ||
      observedAt(reply, now) > observedAt(state.reply, state.receivedAt)
    ) {
      state.reply = reply;
      state.receivedAt = now;
    }
    return true;
  } catch {
    return false;
  }
}

async function poll(
  state: QueryState,
  path: string,
  sessionId: string,
  run: Runner,
  now: number,
  unassignedMaxBytes: number,
): Promise<void> {
  state.polledAt = now;
  saveState(path, state);
  const lines = jsonLines(
    await run("inbox", ["inbox", "--session", sessionId]),
    MAX_INBOX_LINES,
  );
  const ackIds: string[] = [];
  let invalid = false;
  for (const line of lines) {
    if (
      !isRecord(line) ||
      typeof line.id !== "string" ||
      typeof line.from_id !== "string"
    )
      throw new Error("invalid_envelope");
    // Only the envelope of Muse's own messages is looked at; other senders'
    // messages are neither parsed nor acknowledged.
    if (line.from_id !== MUSE_PARTICIPANT_ID) continue;
    if (ID_PATTERN.test(line.id)) ackIds.push(line.id);
    if (!matchedQuery(line, state.queries)) continue;
    if (!acceptReply(state, line.text, now)) invalid = true;
  }
  // Muse's reply may name the query's seq, which torifune does not route to
  // the session: it waits unassigned. Only a message that is ours by sender,
  // reply_to and seq is claimed; every other line is left exactly as it is.
  const unassigned = await run("inbox", ["inbox", "--unassigned"], {
    maxBytes: unassignedMaxBytes,
    overflow: "unassigned_overflow",
  });
  const claim: string[] = [];
  for (const raw of unassigned.split("\n")) {
    if (raw.trim() === "") continue;
    let line: unknown;
    try {
      line = JSON.parse(raw) as unknown;
    } catch {
      continue;
    }
    if (
      !isRecord(line) ||
      typeof line.id !== "string" ||
      !ID_PATTERN.test(line.id) ||
      line.from_id !== MUSE_PARTICIPANT_ID ||
      !matchedQuery(line, state.queries)
    )
      continue;
    claim.push(line.id);
    if (!acceptReply(state, line.text, now)) invalid = true;
  }
  // The reply is on disk before it is acknowledged.
  saveState(path, state);
  for (const id of claim) {
    await run("assign", ["assign", "--session", sessionId, id]);
    await run("ack", ["ack", "--session", sessionId, id]);
  }
  for (const id of ackIds)
    await run("ack", ["ack", "--session", sessionId, id]);
  if (invalid) throw new Error("invalid_reply");
}

async function sendQuery(
  state: QueryState,
  path: string,
  sessionsPath: string,
  run: Runner,
  now: number,
): Promise<void> {
  // The attempt is counted and written first, so a failure or a crash still
  // holds the next send back.
  const base =
    state.answered || state.queries.length === 0 ? 0 : state.unanswered;
  state.attemptedAt = now;
  state.unanswered = base + 1;
  if (base === 0) state.unansweredSince = now;
  state.answered = false;
  saveState(path, state);
  if (state.sessionId === null) {
    const created = jsonLines(
      await run("session create", ["session", "create", "--name", "ai-usage"]),
      10,
    ).find((row) => isRecord(row) && typeof row.id === "string");
    secureStore(sessionsPath);
    const id = isRecord(created) ? created.id : undefined;
    if (typeof id !== "string" || !ID_PATTERN.test(id))
      throw new Error("invalid_session_output");
    state.sessionId = id;
    saveState(path, state);
  }
  const sent = jsonLines(
    await run("send", [
      "send",
      "--session",
      state.sessionId,
      "--wait",
      "0",
      "muse",
      QUERY_BODY,
    ]),
    MAX_INBOX_LINES,
  ).find((row) => isRecord(row) && row.type === "sent");
  secureStore(sessionsPath);
  const id = isRecord(sent) ? sent.id : undefined;
  const seq = isRecord(sent) ? sent.seq : undefined;
  if (
    typeof id !== "string" ||
    !ID_PATTERN.test(id) ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq)
  )
    throw new Error("invalid_send_output");
  state.queries = [...state.queries, { id, seq, sentAt: now }].slice(
    -KEPT_QUERIES,
  );
  state.polledAt = now;
  saveState(path, state);
}

export async function fetchMuseUsage(
  opts: FetchOpts,
  deps: MuseDeps = {},
): Promise<MuseUsage> {
  const env = deps.env ?? process.env;
  const clock = deps.now ?? Date.now;
  const client = resolveClient(env);
  if (!client || !profileExists(env)) return { configured: false };

  const timeoutMs = opts.timeoutMs;
  const deadline = performance.now() + 3 * timeoutMs;
  const directory = stateDirectory(env);
  ensureDirectory(directory);
  const statePath = join(directory, "query.json");
  const sessionsPath = join(directory, "sessions.json");

  const lock = acquireLock(
    join(directory, "lock"),
    clock(),
    3 * timeoutMs + 30_000,
  );
  if (!lock) return result(readState(statePath), true);
  try {
    const state = readState(statePath);
    secureStore(sessionsPath);
    const run = makeRunner(
      client,
      childEnv(env, sessionsPath),
      timeoutMs,
      deadline,
    );
    if (
      isPending(state) &&
      state.sessionId !== null &&
      (state.polledAt === null || clock() - state.polledAt >= POLL_INTERVAL_MS)
    )
      await poll(
        state,
        statePath,
        state.sessionId,
        run,
        clock(),
        deps.unassignedMaxBytes ?? MAX_UNASSIGNED_BYTES,
      );
    if (sendDue(state, clock()))
      await sendQuery(state, statePath, sessionsPath, run, clock());
    return result(state);
  } finally {
    releaseLock(lock);
  }
}
