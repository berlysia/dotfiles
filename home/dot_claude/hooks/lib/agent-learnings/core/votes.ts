import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { isValidRepoKey } from "../../repo-key.ts";
import { findRepoNames } from "./promote.ts";
import { preprocessText, validateBody, validateTitle } from "./entry-text.ts";
import { LOG_HARD_MAX_BYTES } from "./store.ts";
import type { LearningEntry } from "./learnings-file.ts";

export type EntrySnapshot = LearningEntry;
export type Reader = "claude" | "codex" | "worker";
export type LedgerRecord =
  | {
      v: 1;
      kind: "propose";
      id: `P-${string}`;
      target: `L-${string}`;
      rev: string;
      title: string;
      body: string;
      fact: string;
      session: string;
      reader: Reader;
      repoKey: string | null;
      at: string;
    }
  | {
      v: 1;
      kind: "vote";
      target: `L-${string}` | `P-${string}`;
      rev: string;
      fact: string;
      session: string;
      reader: Reader;
      repoKey: string | null;
      at: string;
    }
  | {
      v: 1;
      kind: "apply";
      id: `A-${string}`;
      target: `L-${string}`;
      action: "retire" | "replace" | "restore";
      undoes?: `A-${string}`;
      proposal?: `P-${string}`;
      by: "votes" | "human";
      before: EntrySnapshot | null;
      after: EntrySnapshot | null;
      from: "common" | "retired";
      to: "common" | "retired";
      evidence: Array<{ session: string; fact: string }>;
      at: string;
    }
  | { v: 1; kind: "done"; apply: `A-${string}`; at: string }
  | {
      v: 1;
      kind: "abandon";
      apply: `A-${string}`;
      reason: string;
      at: string;
    };

export type LedgerReadResult =
  | { ok: true; records: LedgerRecord[]; malformedCount: number }
  | { ok: false; reason: string };
export type LedgerWriteResult = { ok: true } | { ok: false; reason: string };

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

const LEDGER_NAME = "votes.jsonl";
export const LEDGER_MAX_BYTES = LOG_HARD_MAX_BYTES;
const LEARNING_ID = /^L-[0-9a-f]{12}$/;
const PROPOSAL_ID = /^P-[0-9a-f]{12}$/;
const APPLY_ID = /^A-[0-9a-f]{12}$/;
const REVISION = /^[0-9a-f]{16}$/;
const MAX_SESSION_LENGTH = 200;

export const ledgerPath = (store: string): string => join(store, LEDGER_NAME);

type LedgerCache = {
  path: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  result: Extract<LedgerReadResult, { ok: true }>;
};

let lastLedgerCache: LedgerCache | null = null;

export function ledgerSize(store: string): number | null {
  try {
    const fd = openSync(
      ledgerPath(store),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      return stat.isFile() ? stat.size : null;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
  }
}

export function revisionOf(
  entry: Pick<LearningEntry, "title" | "body">,
): string {
  return createHash("sha256")
    .update(`${entry.title}\n${entry.body}`)
    .digest("hex")
    .slice(0, 16);
}

function isObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(
  value: { [key: string]: JsonValue },
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, i) => key === expected[i])
  );
}

function isDate(value: JsonValue | undefined): value is string {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
  );
}

function isDay(value: JsonValue | undefined): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString().slice(0, 10) === value
  );
}

function isSecondTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false;
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString() === value.replace("Z", ".000Z")
  );
}

function isReader(value: JsonValue | undefined): value is Reader {
  return value === "claude" || value === "codex" || value === "worker";
}

function isRepoKey(value: JsonValue | undefined): value is string {
  return typeof value === "string" && isValidRepoKey(value);
}

function isSnapshot(value: JsonValue | undefined): value is EntrySnapshot {
  if (
    value === undefined ||
    !isObject(value) ||
    !hasKeys(value, [
      "id",
      "title",
      "body",
      "seen",
      "repos",
      "updated",
      "extra",
    ])
  )
    return false;
  return (
    typeof value.id === "string" &&
    LEARNING_ID.test(value.id) &&
    typeof value.title === "string" &&
    typeof value.body === "string" &&
    typeof value.seen === "number" &&
    Number.isFinite(value.seen) &&
    Array.isArray(value.repos) &&
    value.repos.every(isRepoKey) &&
    typeof value.updated === "string" &&
    (isDay(value.updated) || isSecondTimestamp(value.updated)) &&
    Array.isArray(value.extra) &&
    value.extra.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string",
    )
  );
}

function isFact(value: JsonValue | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\r\n]/.test(value) &&
    preprocessText(value, []) === value &&
    validateBody(value, { allowUrl: false }).ok
  );
}

function isProposalText(
  value: JsonValue | undefined,
  title: boolean,
): value is string {
  if (typeof value !== "string" || preprocessText(value, []) !== value)
    return false;
  return (title ? validateTitle : validateBody)(value, { allowUrl: false }).ok;
}

function isSession(value: JsonValue | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SESSION_LENGTH
  );
}

function isEvidence(
  value: JsonValue | undefined,
): value is Array<{ session: string; fact: string }> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isObject(item) &&
        hasKeys(item, ["session", "fact"]) &&
        typeof item.session === "string" &&
        typeof item.fact === "string",
    )
  );
}

function isLedgerRecord(value: JsonValue): value is LedgerRecord {
  if (!isObject(value) || value.v !== 1 || !isDate(value.at)) return false;
  if (value.kind === "propose") {
    const keys = [
      "v",
      "kind",
      "id",
      "target",
      "rev",
      "title",
      "body",
      "fact",
      "session",
      "reader",
      "repoKey",
      "at",
    ];
    return (
      hasKeys(value, keys) &&
      typeof value.id === "string" &&
      PROPOSAL_ID.test(value.id) &&
      typeof value.target === "string" &&
      LEARNING_ID.test(value.target) &&
      typeof value.rev === "string" &&
      REVISION.test(value.rev) &&
      isProposalText(value.title, true) &&
      isProposalText(value.body, false) &&
      isFact(value.fact) &&
      isSession(value.session) &&
      isReader(value.reader) &&
      (value.repoKey === null || isRepoKey(value.repoKey))
    );
  }
  if (value.kind === "vote") {
    const keys = [
      "v",
      "kind",
      "target",
      "rev",
      "fact",
      "session",
      "reader",
      "repoKey",
      "at",
    ];
    return (
      hasKeys(value, keys) &&
      typeof value.target === "string" &&
      (LEARNING_ID.test(value.target) || PROPOSAL_ID.test(value.target)) &&
      typeof value.rev === "string" &&
      REVISION.test(value.rev) &&
      isFact(value.fact) &&
      isSession(value.session) &&
      isReader(value.reader) &&
      (value.repoKey === null || isRepoKey(value.repoKey))
    );
  }
  if (value.kind === "apply") {
    const optional = ["undoes", "proposal"];
    const required = [
      "v",
      "kind",
      "id",
      "target",
      "action",
      "by",
      "before",
      "after",
      "from",
      "to",
      "evidence",
      "at",
    ];
    const keys = Object.keys(value);
    return (
      required.every((key) => Object.hasOwn(value, key)) &&
      keys.every((key) => required.includes(key) || optional.includes(key)) &&
      typeof value.id === "string" &&
      APPLY_ID.test(value.id) &&
      typeof value.target === "string" &&
      LEARNING_ID.test(value.target) &&
      (value.action === "retire" ||
        value.action === "replace" ||
        value.action === "restore") &&
      (value.by === "votes" || value.by === "human") &&
      (value.before === null || isSnapshot(value.before)) &&
      (value.after === null || isSnapshot(value.after)) &&
      (value.from === "common" || value.from === "retired") &&
      (value.to === "common" || value.to === "retired") &&
      isEvidence(value.evidence) &&
      (!Object.hasOwn(value, "undoes") ||
        (typeof value.undoes === "string" && APPLY_ID.test(value.undoes))) &&
      (!Object.hasOwn(value, "proposal") ||
        (typeof value.proposal === "string" &&
          PROPOSAL_ID.test(value.proposal)))
    );
  }
  if (value.kind === "done")
    return (
      hasKeys(value, ["v", "kind", "apply", "at"]) &&
      typeof value.apply === "string" &&
      APPLY_ID.test(value.apply)
    );
  if (value.kind === "abandon")
    return (
      hasKeys(value, ["v", "kind", "apply", "reason", "at"]) &&
      typeof value.apply === "string" &&
      APPLY_ID.test(value.apply) &&
      typeof value.reason === "string"
    );
  return false;
}

export function validateLedgerRecord(
  record: LedgerRecord,
  targetRepos: readonly string[] = [],
): LedgerWriteResult {
  const normalized = normalizeText(record);
  if (!isLedgerRecord(normalized as JsonValue))
    return { ok: false, reason: "invalid-ledger-record" };
  if (normalized.kind === "propose" || normalized.kind === "vote") {
    const texts =
      normalized.kind === "propose"
        ? [normalized.fact, normalized.title, normalized.body]
        : [normalized.fact];
    const keys =
      normalized.repoKey === null
        ? targetRepos
        : [...targetRepos, normalized.repoKey];
    if (texts.some((text) => findRepoNames(keys, text).length > 0))
      return { ok: false, reason: "repo-name-in-text" };
  }
  return { ok: true };
}

function normalizeText(record: LedgerRecord): LedgerRecord {
  if (record.kind === "vote")
    return { ...record, fact: preprocessText(record.fact, []) };
  if (record.kind === "propose")
    return {
      ...record,
      title: preprocessText(record.title, []),
      body: preprocessText(record.body, []),
      fact: preprocessText(record.fact, []),
    };
  return record;
}

export function readLedger(store: string): LedgerReadResult {
  const path = ledgerPath(store);
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: true, records: [], malformedCount: 0 };
    if (code === "ELOOP") return { ok: false, reason: "symlinked ledger" };
    return { ok: false, reason: `cannot read ledger: ${code ?? "unknown"}` };
  }
  let text: string;
  let signature: Omit<LedgerCache, "path" | "result">;
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile())
      return { ok: false, reason: "ledger is not a regular file" };
    signature = {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
    if (
      lastLedgerCache?.path === path &&
      lastLedgerCache.dev === signature.dev &&
      lastLedgerCache.ino === signature.ino &&
      lastLedgerCache.size === signature.size &&
      lastLedgerCache.mtimeNs === signature.mtimeNs &&
      lastLedgerCache.ctimeNs === signature.ctimeNs
    )
      return lastLedgerCache.result;
    text = readFileSync(fd, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: `cannot read ledger: ${code ?? "unknown"}` };
  } finally {
    closeSync(fd);
  }

  const records: LedgerRecord[] = [];
  let malformedCount = 0;
  if (text === "") return { ok: true, records, malformedCount };
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    let value: JsonValue;
    try {
      value = JSON.parse(line) as JsonValue;
    } catch {
      malformedCount += 1;
      continue;
    }
    if (!isLedgerRecord(value)) {
      malformedCount += 1;
      continue;
    }
    records.push(value);
  }
  const result = { ok: true as const, records, malformedCount };
  lastLedgerCache = { path, ...signature, result };
  return result;
}

export function appendLedgerRecord(
  store: string,
  record: LedgerRecord,
  targetRepos: readonly string[] = [],
): LedgerWriteResult {
  const normalized = normalizeText(record);
  const validation = validateLedgerRecord(normalized, targetRepos);
  if (!validation.ok) return validation;

  let fd: number;
  try {
    fd = openSync(
      ledgerPath(store),
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") return { ok: false, reason: "symlinked ledger" };
    return { ok: false, reason: `cannot write ledger: ${code ?? "unknown"}` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile())
      return { ok: false, reason: "ledger is not a regular file" };
    if (
      stat.size >= LOG_HARD_MAX_BYTES &&
      (normalized.kind === "propose" || normalized.kind === "vote")
    )
      return { ok: false, reason: "ledger-full" };

    let prefix = "";
    if (stat.size > 0) {
      const lastByte = Buffer.alloc(1);
      if (readSync(fd, lastByte, 0, 1, stat.size - 1) !== 1)
        return { ok: false, reason: "cannot read ledger end" };
      if (lastByte[0] !== 10) prefix = "\n";
    }
    const data = Buffer.from(
      `${prefix}${JSON.stringify(normalized)}\n`,
      "utf8",
    );
    if (writeSync(fd, data) !== data.length)
      return { ok: false, reason: "short ledger write" };
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: `cannot write ledger: ${code ?? "unknown"}` };
  } finally {
    closeSync(fd);
  }
}

export function appendLedgerRecords(
  store: string,
  records: readonly LedgerRecord[],
  targetRepos: readonly string[] = [],
): LedgerWriteResult {
  const normalized = records.map(normalizeText);
  for (const record of normalized) {
    const validation = validateLedgerRecord(record, targetRepos);
    if (!validation.ok) return validation;
  }
  if (normalized.length === 0) return { ok: true };

  let fd: number;
  try {
    fd = openSync(
      ledgerPath(store),
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") return { ok: false, reason: "symlinked ledger" };
    return { ok: false, reason: `cannot write ledger: ${code ?? "unknown"}` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile())
      return { ok: false, reason: "ledger is not a regular file" };
    if (
      stat.size >= LOG_HARD_MAX_BYTES &&
      normalized.some(
        (record) => record.kind === "propose" || record.kind === "vote",
      )
    )
      return { ok: false, reason: "ledger-full" };

    let prefix = "";
    if (stat.size > 0) {
      const lastByte = Buffer.alloc(1);
      if (readSync(fd, lastByte, 0, 1, stat.size - 1) !== 1)
        return { ok: false, reason: "cannot read ledger end" };
      if (lastByte[0] !== 10) prefix = "\n";
    }
    const data = Buffer.from(
      `${prefix}${normalized.map((record) => JSON.stringify(record)).join("\n")}\n`,
      "utf8",
    );
    if (writeSync(fd, data) !== data.length)
      return { ok: false, reason: "short ledger write" };
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: `cannot write ledger: ${code ?? "unknown"}` };
  } finally {
    closeSync(fd);
  }
}
