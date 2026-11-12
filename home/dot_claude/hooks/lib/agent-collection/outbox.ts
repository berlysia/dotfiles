// plan-2 T2: 宛先別 outbox。event は pending/<eventId>.json に原子的に置き、
// cursor は outbox の永続化後だけ進める。通信はここでは行わない。
//
// 同じ directory の一時ファイルへの全書込・fsync・rename・directory fsync を順に行い、
// 既存 ID の hash が同じなら再利用し、異なれば停止する。
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { isValidRepoKey } from "../repo-key.ts";
import {
  canonicalCollectionEvent,
  collectionEventHash,
  parseCollectionEvent,
  serializeCollectionEvent,
} from "./events.ts";
import { checkPathContainment, writeFileDurable } from "./journal.ts";
import { destinationPaths } from "./paths.ts";
import {
  SOURCE_COMMIT_PATTERN,
  UUID_PATTERN,
  type CollectionEvent,
  type ScanCursor,
  type SentRecord,
} from "./types.ts";

const EVENT_FILE_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;

export type OutboxPaths = {
  /** 信頼する境界（解決済みの home）。root より上の symlink も拒否するために持つ。 */
  home: string;
  root: string;
  pending: string;
  sent: string;
  rejected: string;
  cursor: string;
  lock: string;
};

export type OutboxPathsResult =
  | { ok: true; paths: OutboxPaths }
  | { ok: false; reason: "invalid-destination-id" };

/** destination ID だけを鍵にする（同じ設定名で repo を変えても旧状態を共用しない）。 */
export function outboxPaths(
  home: string,
  destinationId: string,
): OutboxPathsResult {
  const base = destinationPaths(home, destinationId);
  if (!base.ok) return { ok: false, reason: base.reason };
  return {
    ok: true,
    paths: {
      home,
      root: base.paths.root,
      pending: base.paths.pending,
      sent: base.paths.sent,
      rejected: base.paths.rejected,
      cursor: join(base.paths.root, "cursor"),
      lock: base.paths.lock,
    },
  };
}

function ensureDir(path: string, root: string): boolean {
  const contained = checkPathContainment(root, path);
  if (!contained.ok && contained.reason !== "missing") return false;
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

export function pendingEventPath(
  paths: OutboxPaths,
  eventId: string,
): string | null {
  if (!UUID_PATTERN.test(eventId)) return null;
  return join(paths.pending, `${eventId}.json`);
}

export type OutboxWrite =
  | { ok: true; written: boolean }
  | {
      ok: false;
      reason: "event-conflict" | "event-write-failed" | "invalid-event";
    };

function readEventFile(
  paths: OutboxPaths,
  path: string,
):
  | { ok: true; event: CollectionEvent }
  | { ok: false; reason: "missing" | "invalid" } {
  // home から先の親が symlink なら読まない（outside を outbox として扱わない）。
  const contained = checkPathContainment(paths.home, path);
  if (!contained.ok)
    return {
      ok: false,
      reason: contained.reason === "missing" ? "missing" : "invalid",
    };
  try {
    const parsed = parseCollectionEvent(readFileSync(path, "utf8"));
    return parsed.ok
      ? { ok: true, event: parsed.event }
      : { ok: false, reason: "invalid" };
  } catch (error) {
    return {
      ok: false,
      reason:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "missing"
          : "invalid",
    };
  }
}

/**
 * pending に event を書く。同じ eventId で同じ hash なら再利用（書かない）、
 * 違う中身なら停止する。
 */
export function writeOutboxEvent(
  paths: OutboxPaths,
  event: CollectionEvent,
): OutboxWrite {
  const parsed = parseCollectionEvent(event);
  if (!parsed.ok) return { ok: false, reason: "invalid-event" };
  const path = pendingEventPath(paths, parsed.event.eventId);
  if (path === null) return { ok: false, reason: "invalid-event" };
  const existing = readEventFile(paths, path);
  if (existing.ok)
    return collectionEventHash(existing.event) ===
      collectionEventHash(parsed.event)
      ? { ok: true, written: false }
      : { ok: false, reason: "event-conflict" };
  let present = false;
  try {
    lstatSync(path);
    present = true;
  } catch {
    present = false;
  }
  if (present) return { ok: false, reason: "event-conflict" };
  if (!ensureDir(paths.pending, paths.home))
    return { ok: false, reason: "event-write-failed" };
  return writeFileDurable(path, serializeCollectionEvent(parsed.event), 0o600, {
    root: paths.home,
  }).ok
    ? { ok: true, written: true }
    : { ok: false, reason: "event-write-failed" };
}

export type PendingRead =
  | { ok: true; event: CollectionEvent }
  | { ok: false; reason: "missing" | "invalid" | "unreadable" };

export function readPendingEvent(
  paths: OutboxPaths,
  eventId: string,
): PendingRead {
  const path = pendingEventPath(paths, eventId);
  if (path === null) return { ok: false, reason: "invalid" };
  const read = readEventFile(paths, path);
  return read.ok ? read : { ok: false, reason: read.reason };
}

export type PendingList =
  | { ok: true; ids: readonly string[] }
  | { ok: false; reason: "unreadable" };

export function listPendingEventIds(paths: OutboxPaths): PendingList {
  const contained = checkPathContainment(paths.home, paths.pending);
  if (!contained.ok)
    return contained.reason === "missing"
      ? { ok: true, ids: [] }
      : { ok: false, reason: "unreadable" };
  let names: string[];
  try {
    names = readdirSync(paths.pending);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true, ids: [] }
      : { ok: false, reason: "unreadable" };
  }
  const ids: string[] = [];
  for (const name of names.sort()) {
    const id = EVENT_FILE_PATTERN.exec(name)?.[1];
    if (id !== undefined) ids.push(id);
  }
  return { ok: true, ids };
}

/**
 * sent は配送成功の記録であり、中央の受理（receipt）とは別物。
 * sent を書けた後だけ pending を消す（応答を失った push を sent にしない判断は呼出側）。
 */
export type SentRead =
  | { ok: true; record: SentRecord }
  | { ok: false; reason: "missing" | "invalid" };

/**
 * sent の記録を読む。名前と中身の eventId が食い違う記録は「送信済み」の根拠にしない。
 */
export function readSentRecord(paths: OutboxPaths, eventId: string): SentRead {
  if (!UUID_PATTERN.test(eventId)) return { ok: false, reason: "invalid" };
  const path = join(paths.sent, `${eventId}.json`);
  const contained = checkPathContainment(paths.home, path);
  if (!contained.ok)
    return {
      ok: false,
      reason: contained.reason === "missing" ? "missing" : "invalid",
    };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: false, reason: "missing" }
      : { ok: false, reason: "invalid" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { ok: false, reason: "invalid" };
  const value = raw as Record<string, unknown>;
  const sentCommit = value["sentCommit"];
  const remoteTip = value["remoteTip"];
  if (value["eventId"] !== eventId) return { ok: false, reason: "invalid" };
  if (
    typeof sentCommit !== "string" ||
    !SOURCE_COMMIT_PATTERN.test(sentCommit) ||
    typeof remoteTip !== "string" ||
    !SOURCE_COMMIT_PATTERN.test(remoteTip)
  )
    return { ok: false, reason: "invalid" };
  return { ok: true, record: { eventId, sentCommit, remoteTip } };
}

export type RejectedRead =
  | { ok: true; reason: string; event: CollectionEvent }
  | { ok: false; reason: "missing" | "invalid" };

/** 拒否の記録。payload を落とさず、eventId の食い違いは不正として扱う。 */
export function readRejectedRecord(
  paths: OutboxPaths,
  eventId: string,
): RejectedRead {
  if (!UUID_PATTERN.test(eventId)) return { ok: false, reason: "invalid" };
  const path = join(paths.rejected, `${eventId}.json`);
  const contained = checkPathContainment(paths.home, path);
  if (!contained.ok)
    return {
      ok: false,
      reason: contained.reason === "missing" ? "missing" : "invalid",
    };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: false, reason: "missing" }
      : { ok: false, reason: "invalid" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { ok: false, reason: "invalid" };
  const value = raw as Record<string, unknown>;
  const reason = value["reason"];
  if (value["eventId"] !== eventId || typeof reason !== "string")
    return { ok: false, reason: "invalid" };
  const parsed = parseCollectionEvent(value["event"]);
  if (!parsed.ok || parsed.event.eventId !== eventId)
    return { ok: false, reason: "invalid" };
  return { ok: true, reason, event: parsed.event };
}

/**
 * 記録は書けたが pending の削除だけが残った crash を完了させる。
 * pending が既に無いなら成功（冪等）。
 */
function finishPendingMove(
  paths: OutboxPaths,
  eventId: string,
):
  | { ok: true }
  | { ok: false; reason: "write-failed" | "missing" | "conflict" } {
  const path = pendingEventPath(paths, eventId);
  if (path === null) return { ok: false, reason: "missing" };
  try {
    rmSync(path, { force: false });
    return { ok: true };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true }
      : { ok: false, reason: "write-failed" };
  }
}

export function movePendingToSent(
  paths: OutboxPaths,
  record: SentRecord,
):
  | { ok: true }
  | { ok: false; reason: "write-failed" | "missing" | "conflict" } {
  if (!UUID_PATTERN.test(record.eventId))
    return { ok: false, reason: "missing" };
  const existing = readSentRecord(paths, record.eventId);
  if (existing.ok) {
    if (existing.record.sentCommit !== record.sentCommit)
      return { ok: false, reason: "conflict" };
    // 記録は確定済み。pending の削除だけをやり直す（crash からの冪等な復旧）。
    return finishPendingMove(paths, record.eventId);
  }
  if (existing.reason === "invalid") return { ok: false, reason: "conflict" };
  if (!ensureDir(paths.sent, paths.home))
    return { ok: false, reason: "write-failed" };
  const written = writeFileDurable(
    join(paths.sent, `${record.eventId}.json`),
    `${JSON.stringify({
      eventId: record.eventId,
      sentCommit: record.sentCommit,
      remoteTip: record.remoteTip,
    })}\n`,
    0o600,
    { root: paths.home },
  );
  if (!written.ok) return { ok: false, reason: "write-failed" };
  return finishPendingMove(paths, record.eventId);
}

/**
 * 拒否へ移す。元の event（payload を含む）を残し、pending を消すのは記録を書けた後だけ。
 * 読めない pending・既にある別の拒否記録は、内容を捨てずに停止する。
 */
export function movePendingToRejected(
  paths: OutboxPaths,
  eventId: string,
  reason: string,
):
  | { ok: true }
  | { ok: false; reason: "write-failed" | "missing" | "conflict" } {
  if (pendingEventPath(paths, eventId) === null)
    return { ok: false, reason: "missing" };
  const pending = readPendingEvent(paths, eventId);
  const existing = readRejectedRecord(paths, eventId);
  if (!pending.ok) {
    // 記録済みで pending だけが消えているなら、移動は完了している（冪等）。
    return pending.reason === "missing" && existing.ok
      ? { ok: true }
      : { ok: false, reason: "missing" };
  }
  if (existing.ok) {
    // 記録が先に確定している crash。同じ event なら pending の削除だけをやり直す。
    return collectionEventHash(existing.event) ===
      collectionEventHash(pending.event)
      ? finishPendingMove(paths, eventId)
      : { ok: false, reason: "conflict" };
  }
  if (existing.reason === "invalid") return { ok: false, reason: "conflict" };
  if (!ensureDir(paths.rejected, paths.home))
    return { ok: false, reason: "write-failed" };
  const written = writeFileDurable(
    join(paths.rejected, `${eventId}.json`),
    `${JSON.stringify({
      eventId,
      reason,
      event: canonicalCollectionEvent(pending.event),
    })}\n`,
    0o600,
    { root: paths.home },
  );
  if (!written.ok) return { ok: false, reason: "write-failed" };
  return finishPendingMove(paths, eventId);
}

// ---- 走査 cursor ---------------------------------------------------------------

function repoKeySlot(repoKey: string): string {
  return createHash("sha256").update(repoKey, "utf8").digest("hex");
}

export function cursorPath(
  paths: OutboxPaths,
  machineId: string,
  repoKey: string,
): string | null {
  if (!UUID_PATTERN.test(machineId) || !isValidRepoKey(repoKey)) return null;
  return join(paths.cursor, machineId, `${repoKeySlot(repoKey)}.json`);
}

function parseCursor(input: unknown): ScanCursor | null {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return null;
  const value = input as Record<string, unknown>;
  const machineId = value["machineId"];
  const repoKey = value["repoKey"];
  const commit = value["lastCommittedRevision"];
  const transaction = value["lastTransactionId"];
  if (typeof machineId !== "string" || !UUID_PATTERN.test(machineId))
    return null;
  if (typeof repoKey !== "string" || !isValidRepoKey(repoKey)) return null;
  if (
    commit !== null &&
    (typeof commit !== "string" || !SOURCE_COMMIT_PATTERN.test(commit))
  )
    return null;
  if (
    transaction !== null &&
    (typeof transaction !== "string" || !UUID_PATTERN.test(transaction))
  )
    return null;
  return {
    machineId,
    repoKey,
    lastCommittedRevision: commit === null ? null : (commit as string),
    lastTransactionId: transaction === null ? null : (transaction as string),
  };
}

export type CursorRead =
  | { ok: true; cursor: ScanCursor | null }
  | { ok: false; reason: "cursor-unreadable" };

export function readCursor(
  paths: OutboxPaths,
  machineId: string,
  repoKey: string,
): CursorRead {
  const path = cursorPath(paths, machineId, repoKey);
  if (path === null) return { ok: false, reason: "cursor-unreadable" };
  const contained = checkPathContainment(paths.home, path);
  if (!contained.ok)
    return contained.reason === "missing"
      ? { ok: true, cursor: null }
      : { ok: false, reason: "cursor-unreadable" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true, cursor: null }
      : { ok: false, reason: "cursor-unreadable" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: "cursor-unreadable" };
  }
  const cursor = parseCursor(raw);
  if (
    cursor === null ||
    cursor.machineId !== machineId ||
    cursor.repoKey !== repoKey
  )
    return { ok: false, reason: "cursor-unreadable" };
  return { ok: true, cursor };
}

export function writeCursor(
  paths: OutboxPaths,
  cursor: ScanCursor,
): { ok: true } | { ok: false; reason: "cursor-write-failed" } {
  const path = cursorPath(paths, cursor.machineId, cursor.repoKey);
  if (path === null) return { ok: false, reason: "cursor-write-failed" };
  if (!ensureDir(join(paths.cursor, cursor.machineId), paths.home))
    return { ok: false, reason: "cursor-write-failed" };
  return writeFileDurable(
    path,
    `${JSON.stringify({
      machineId: cursor.machineId,
      repoKey: cursor.repoKey,
      lastCommittedRevision: cursor.lastCommittedRevision,
      lastTransactionId: cursor.lastTransactionId,
    })}\n`,
    0o600,
    { root: paths.home },
  ).ok
    ? { ok: true }
    : { ok: false, reason: "cursor-write-failed" };
}

// ---- 宛先 lock -----------------------------------------------------------------
//
// mkdir と所有者 PID/hostname/nonce で持つ。同じ host で PID の消滅を確認できる
// ものだけを回収する。時刻だけでは奪わない（不明なら保留）。

export type DestinationLockOwner = {
  pid: number;
  hostname: string;
  nonce: string;
  acquiredAt: string;
};

export type LockAcquire =
  | { ok: true; nonce: string }
  | { ok: false; reason: "held" | "unknown-owner" | "lock-failed" };

export type LockDeps = {
  now: Date;
  pid?: number;
  hostname?: string;
  nonce?: string;
};

const ownerPath = (paths: OutboxPaths): string =>
  join(paths.lock, "owner.json");

function readOwner(paths: OutboxPaths): DestinationLockOwner | null {
  if (!checkPathContainment(paths.home, ownerPath(paths)).ok) return null;
  try {
    const text = readFileSync(ownerPath(paths), "utf8");
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== "object" || raw === null) return null;
    const value = raw as Record<string, unknown>;
    const pid = value["pid"];
    const host = value["hostname"];
    const nonce = value["nonce"];
    const acquiredAt = value["acquiredAt"];
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1)
      return null;
    if (typeof host !== "string" || host === "") return null;
    if (typeof nonce !== "string" || nonce === "") return null;
    if (typeof acquiredAt !== "string") return null;
    return { pid, hostname: host, nonce, acquiredAt };
  } catch {
    return null;
  }
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export type LockRecovery = "free" | "recovered" | "held" | "unknown";

/**
 * 同じ host で PID の消滅を確認できた lock だけを回収する。
 * 別 host・読めない所有者・生存中の PID は回収しない。
 */
export function recoverDestinationLock(
  paths: OutboxPaths,
  deps: { hostname?: string } = {},
): LockRecovery {
  const contained = checkPathContainment(paths.home, paths.lock);
  if (!contained.ok) return contained.reason === "missing" ? "free" : "unknown";
  let present = false;
  try {
    present = lstatSync(paths.lock).isDirectory();
  } catch {
    return "free";
  }
  if (!present) return "unknown";
  const owner = readOwner(paths);
  if (owner === null) return "unknown";
  const host = deps.hostname ?? osHostname();
  if (owner.hostname !== host) return "held";
  if (pidAlive(owner.pid)) return "held";
  const staging = `${paths.lock}.stale.${owner.nonce}`;
  try {
    renameSync(paths.lock, staging);
  } catch {
    return "unknown";
  }
  rmSync(staging, { recursive: true, force: true });
  return "recovered";
}

export function acquireDestinationLock(
  paths: OutboxPaths,
  deps: LockDeps,
): LockAcquire {
  const host = deps.hostname ?? osHostname();
  const nonce =
    deps.nonce ?? `${deps.pid ?? process.pid}-${deps.now.getTime()}`;
  const owner: DestinationLockOwner = {
    pid: deps.pid ?? process.pid,
    hostname: host,
    nonce,
    acquiredAt: deps.now.toISOString(),
  };
  if (!ensureDir(paths.root, paths.home))
    return { ok: false, reason: "lock-failed" };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(paths.lock, { mode: 0o700 });
      const written = writeFileDurable(
        ownerPath(paths),
        `${JSON.stringify(owner)}\n`,
        0o600,
        { root: paths.home },
      );
      if (!written.ok) {
        rmSync(paths.lock, { recursive: true, force: true });
        return { ok: false, reason: "lock-failed" };
      }
      return { ok: true, nonce };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST")
        return { ok: false, reason: "lock-failed" };
    }
    const recovery = recoverDestinationLock(paths, { hostname: host });
    if (recovery === "unknown") return { ok: false, reason: "unknown-owner" };
    if (recovery !== "recovered") return { ok: false, reason: "held" };
  }
  return { ok: false, reason: "held" };
}

export function releaseDestinationLock(
  paths: OutboxPaths,
  nonce: string,
): { ok: true } | { ok: false; reason: "not-owner" } {
  const owner = readOwner(paths);
  if (owner === null || owner.nonce !== nonce)
    return { ok: false, reason: "not-owner" };
  try {
    rmSync(paths.lock, { recursive: true, force: true });
    return { ok: true };
  } catch {
    return { ok: false, reason: "not-owner" };
  }
}

/** テストと復旧で使う、owner を読むだけの口。 */
export function readDestinationLockOwner(
  paths: OutboxPaths,
): DestinationLockOwner | null {
  return readOwner(paths);
}
