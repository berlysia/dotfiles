// plan-2 T1: 確定したローカル変更の理由を journal に残す。
//
// journal は本文変更と同じ store commit に入るため、その commit 自身の SHA は持てない
// （自分を含む commit の hash は自己参照になる）。含んでいる commit の SHA は走査側
// （collect-local）が外側から与える。ここでは ID・route・payload hash だけを決める。
//
// この層は agent-learnings / dotfiles-feedback の実装を import しない。
// 本文の変換（markdown → payload）は呼出側が store.ts で行い、payload だけを受け取る。
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isValidRepoKey } from "../repo-key.ts";
import type { RunGit } from "../run-git.ts";
import { loadCollectionConfig, loadNoSyncState } from "./config.ts";
import { parseCanonicalRepo, readSourceOrigin } from "./origin.ts";
import { resolveDestination, type NoSyncState } from "./routes.ts";
import {
  CONTENT_HASH_PATTERN,
  DESTINATION_ID_PATTERN,
  LOCAL_ID_PATTERN,
  SHARED_ID_PATTERN,
  UUID_PATTERN,
  type Channel,
  type CollectionIo,
  type CollectionJournalEntry,
  type ExpectedRevision,
  type JournalOperation,
  type JournalRoute,
  type RouteDecision,
  type SharedEntryPayload,
  type SourceEntry,
} from "./types.ts";

export const JOURNAL_VERSION = 1 as const;
export const JOURNAL_DIR = "collection-journal";
const MACHINE_ID_RELATIVE = [".state", "agent-collection-machine-id"] as const;
const JOURNAL_FILE_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;
/** 本文を持たない操作の payload hash。payload が無いことを明示する固定値。 */
export const EMPTY_PAYLOAD_HASH = createHash("sha256")
  .update("", "utf8")
  .digest("hex");

const OPERATIONS: readonly JournalOperation[] = [
  "add",
  "update",
  "remove",
  "retag",
  "review-fix",
  "evict",
  "promote",
  "rekey",
];
/** 共有へ送らない操作。flush の対象は put / withdraw だけ。 */
const UNSHARED_OPERATIONS: readonly JournalOperation[] = [
  "evict",
  "promote",
  "rekey",
];

/**
 * 移動先は repo のキーだけではない。promote は common、evict は archive を指し、
 * どちらも「repo の学び」ではないので repoKey の形を持たない。
 */
const MOVE_TARGETS: readonly string[] = ["common", "archive"];
const isMoveTarget = (value: string): boolean =>
  isValidRepoKey(value) || MOVE_TARGETS.includes(value);

const isOperation = (value: unknown): value is JournalOperation =>
  typeof value === "string" &&
  (OPERATIONS as readonly string[]).includes(value);

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hasUnknownKey = (
  value: JsonObject,
  allowed: readonly string[],
): boolean => Object.keys(value).some((key) => !allowed.includes(key));

// ---- 保存先 -------------------------------------------------------------------

export function collectionJournalDir(store: string): string {
  return join(store, JOURNAL_DIR);
}

export function journalFilePath(
  store: string,
  transactionId: string,
): string | null {
  if (!UUID_PATTERN.test(transactionId)) return null;
  return join(collectionJournalDir(store), `${transactionId}.json`);
}

export function machineIdPath(store: string): string {
  return join(store, ...MACHINE_ID_RELATIVE);
}

export type PathContainment =
  | { ok: true; realPath: string }
  | {
      ok: false;
      reason: "missing" | "symlink" | "outside" | "unreadable";
    };

/**
 * trusted root（解決済みの store / home）から target までの各要素を lstat し、
 * 途中の symlink をすべて拒否する。root 自身が symlink でもよい（信頼する境界は
 * 解決後の home / store であり、/var → /private/var のような OS の構成を拒まない）。
 * ENOENT は missing、それ以外の失敗は unreadable として区別する。
 */
export function checkPathContainment(
  root: string,
  target: string,
): PathContainment {
  let currentReal: string;
  try {
    currentReal = realpathSync(root);
  } catch (error) {
    return {
      ok: false,
      reason:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "missing"
          : "unreadable",
    };
  }
  const rest = relative(root, target);
  if (rest === "") return { ok: true, realPath: currentReal };
  // root の外を指す相対パス（.. や別ドライブ）は境界違反。
  if (rest.startsWith("..") || isAbsolute(rest))
    return { ok: false, reason: "outside" };
  let current = root;
  for (const segment of rest.split(sep)) {
    if (segment === "") continue;
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      return {
        ok: false,
        reason:
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "missing"
            : "unreadable",
      };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
    let real: string;
    try {
      real = realpathSync(current);
    } catch (error) {
      return {
        ok: false,
        reason:
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "missing"
            : "unreadable",
      };
    }
    if (real !== join(currentReal, segment))
      return { ok: false, reason: "outside" };
    currentReal = real;
  }
  return { ok: true, realPath: currentReal };
}

/**
 * 同一 directory の一時ファイルへの全書込・fsync・rename・directory fsync。
 * root は信頼する境界（store / home）。親だけでなく root から先の全要素が
 * symlink でないことを確かめる。
 */
export function writeFileDurable(
  path: string,
  text: string,
  mode: number,
  boundary: { root: string },
): { ok: true } | { ok: false; reason: "write-failed" } {
  const parent = checkPathContainment(boundary.root, dirname(path));
  if (!parent.ok) return { ok: false, reason: "write-failed" };
  const leaf = checkPathContainment(boundary.root, path);
  if (leaf.ok) {
    try {
      // 既存の通常ファイルだけを置き換える（symlink・FIFO・directory は拒否）。
      if (!lstatSync(path).isFile())
        return { ok: false, reason: "write-failed" };
    } catch {
      return { ok: false, reason: "write-failed" };
    }
  } else if (leaf.reason !== "missing") {
    return { ok: false, reason: "write-failed" };
  }
  const tmp = `${path}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", mode);
    const data = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
    const dirFd = openSync(dirname(path), "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
    return { ok: true };
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 閉じられなくても結果は変わらない
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // 一時ファイルが残っていなければ何もしない
    }
    return { ok: false, reason: "write-failed" };
  }
}

function ensurePrivateDir(path: string, root: string): boolean {
  const contained = checkPathContainment(root, path);
  if (!contained.ok && contained.reason !== "missing") return false;
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

// ---- payload ------------------------------------------------------------------

export function canonicalEntryPayload(payload: SharedEntryPayload): JsonObject {
  return {
    title: payload.title,
    body: payload.body,
    on: payload.on,
    src: payload.src,
    why: payload.why,
    updated: payload.updated,
  };
}

/** 確定後の本文を指す hash。key 順を固定し、整形の差で変わらない。 */
export function payloadHashOf(payload: SharedEntryPayload): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalEntryPayload(payload)), "utf8")
    .digest("hex");
}

// ---- machine ID ---------------------------------------------------------------

export type MachineIdResult =
  | { ok: true; machineId: string; source: "file" | "journal" | "created" }
  | {
      ok: false;
      reason: "machine-id-unreadable" | "machine-id-ambiguous";
    };

function readMachineIdFile(store: string): string | null | "invalid" {
  const path = machineIdPath(store);
  // 無い場合だけ「未作成」とする。symlink・読めない場合は同一性を推測しない。
  const contained = checkPathContainment(store, path);
  if (!contained.ok) return contained.reason === "missing" ? null : "invalid";
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : "invalid";
  }
  const value = text.trim();
  return UUID_PATTERN.test(value) ? value : "invalid";
}

/**
 * machine ID は hostname ではなく初期化時の UUID。設定を失っても、既存 journal が
 * 1 つの ID だけを指すならそれを復元し、新しい ID で旧イベントを再発行しない。
 */
export function ensureMachineId(
  store: string,
  journal: JournalScan = scanJournal(store),
): MachineIdResult {
  const stored = readMachineIdFile(store);
  if (stored === "invalid")
    return { ok: false, reason: "machine-id-unreadable" };
  if (stored !== null) return { ok: true, machineId: stored, source: "file" };

  // 読めない・形の壊れた journal があるなら同一性を推測しない（新しい ID を振らない）。
  if (!journal.ok || journal.invalid.length > 0)
    return { ok: false, reason: "machine-id-unreadable" };
  const candidates = new Set<string>();
  for (const entry of journal.entries) candidates.add(entry.machineId);
  if (candidates.size > 1) return { ok: false, reason: "machine-id-ambiguous" };
  const restored = [...candidates][0];
  const machineId = restored ?? randomUUID();
  if (!ensurePrivateDir(dirname(machineIdPath(store)), store))
    return { ok: false, reason: "machine-id-unreadable" };
  const written = writeFileDurable(
    machineIdPath(store),
    `${machineId}\n`,
    0o600,
    { root: store },
  );
  if (!written.ok) return { ok: false, reason: "machine-id-unreadable" };
  return {
    ok: true,
    machineId,
    source: restored === undefined ? "created" : "journal",
  };
}

// ---- 検証 ---------------------------------------------------------------------

export type JournalParseReason =
  | "not-json"
  | "not-object"
  | "unknown-field"
  | "unknown-version"
  | "invalid-transaction"
  | "invalid-machine-id"
  | "invalid-repo-key"
  | "invalid-local-id"
  | "invalid-operation"
  | "invalid-move"
  | "invalid-payload-hash"
  | "invalid-route";

export type JournalParse =
  | { ok: true; entry: CollectionJournalEntry }
  | { ok: false; reason: JournalParseReason };

const fail = (reason: JournalParseReason): JournalParse => ({
  ok: false,
  reason,
});

function parseExpected(value: unknown): ExpectedRevision | null {
  if (!isObject(value)) return null;
  const kind = value["kind"];
  if (kind === "absent") {
    if (hasUnknownKey(value, ["kind"])) return null;
    return { kind: "absent" };
  }
  if (kind === "revision") {
    if (hasUnknownKey(value, ["kind", "value"])) return null;
    const raw = value["value"];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1)
      return null;
    return { kind: "revision", value: raw };
  }
  if (kind === "after-event") {
    if (hasUnknownKey(value, ["kind", "eventId"])) return null;
    const raw = value["eventId"];
    if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) return null;
    return { kind: "after-event", eventId: raw };
  }
  return null;
}

function parseRoute(value: unknown): JournalRoute | null {
  if (!isObject(value)) return null;
  const kind = value["kind"];
  if (kind === "unrouted") {
    if (hasUnknownKey(value, ["kind", "reason"])) return null;
    const reason = value["reason"];
    if (
      reason !== "local-only" &&
      reason !== "blocked" &&
      reason !== "rekey-pending"
    )
      return null;
    return { kind: "unrouted", reason };
  }
  if (kind !== "routed") return null;
  if (
    hasUnknownKey(value, [
      "kind",
      "destinationId",
      "channel",
      "policyHash",
      "eventId",
      "targetSharedId",
      "sequence",
      "previousEventId",
      "expected",
    ])
  )
    return null;
  const destinationId = value["destinationId"];
  const channel = value["channel"];
  const policyHash = value["policyHash"];
  const eventId = value["eventId"];
  const targetSharedId = value["targetSharedId"];
  const sequence = value["sequence"];
  const previousEventId = value["previousEventId"];
  if (
    typeof destinationId !== "string" ||
    !DESTINATION_ID_PATTERN.test(destinationId)
  )
    return null;
  if (channel !== "learnings" && channel !== "feedback") return null;
  if (typeof policyHash !== "string" || !CONTENT_HASH_PATTERN.test(policyHash))
    return null;
  if (typeof eventId !== "string" || !UUID_PATTERN.test(eventId)) return null;
  if (
    targetSharedId !== null &&
    (typeof targetSharedId !== "string" ||
      !SHARED_ID_PATTERN.test(targetSharedId))
  )
    return null;
  if (
    typeof sequence !== "number" ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  )
    return null;
  if (previousEventId === null) {
    if (sequence !== 1) return null;
  } else if (
    typeof previousEventId !== "string" ||
    !UUID_PATTERN.test(previousEventId) ||
    sequence === 1 ||
    previousEventId === eventId
  )
    return null;
  const expected = parseExpected(value["expected"]);
  if (expected === null) return null;
  // 明示の共有対象を編集するときは revision か前件の採用を要求する。
  if (targetSharedId !== null && expected.kind === "absent") return null;
  if (expected.kind === "after-event" && expected.eventId !== previousEventId)
    return null;
  return {
    kind: "routed",
    destinationId,
    channel,
    policyHash,
    eventId,
    targetSharedId,
    sequence,
    previousEventId,
    expected,
  };
}

const JOURNAL_ENTRY_KEYS = [
  "version",
  "transactionId",
  "machineId",
  "repoKey",
  "localId",
  "operation",
  "move",
  "payloadHash",
  "route",
] as const;

export function parseJournalEntry(input: unknown): JournalParse {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch {
      return fail("not-json");
    }
  }
  if (!isObject(raw)) return fail("not-object");
  if (hasUnknownKey(raw, JOURNAL_ENTRY_KEYS)) return fail("unknown-field");
  if (raw["version"] !== JOURNAL_VERSION) return fail("unknown-version");
  const transactionId = raw["transactionId"];
  if (typeof transactionId !== "string" || !UUID_PATTERN.test(transactionId))
    return fail("invalid-transaction");
  const machineId = raw["machineId"];
  if (typeof machineId !== "string" || !UUID_PATTERN.test(machineId))
    return fail("invalid-machine-id");
  const repoKey = raw["repoKey"];
  if (typeof repoKey !== "string" || !isValidRepoKey(repoKey))
    return fail("invalid-repo-key");
  const localId = raw["localId"];
  if (typeof localId !== "string" || !LOCAL_ID_PATTERN.test(localId))
    return fail("invalid-local-id");
  const operation = raw["operation"];
  if (!isOperation(operation)) return fail("invalid-operation");
  const moveRaw = raw["move"];
  let move: CollectionJournalEntry["move"] = null;
  if (moveRaw !== null) {
    if (
      !isObject(moveRaw) ||
      hasUnknownKey(moveRaw, ["fromRepoKey", "toRepoKey"])
    )
      return fail("invalid-move");
    const fromRepoKey = moveRaw["fromRepoKey"];
    const toRepoKey = moveRaw["toRepoKey"];
    if (
      typeof fromRepoKey !== "string" ||
      typeof toRepoKey !== "string" ||
      !isValidRepoKey(fromRepoKey) ||
      !isMoveTarget(toRepoKey)
    )
      return fail("invalid-move");
    move = { fromRepoKey, toRepoKey };
  }
  const unshared = UNSHARED_OPERATIONS.includes(operation);
  if (unshared !== (move !== null)) return fail("invalid-move");
  const payloadHash = raw["payloadHash"];
  if (
    typeof payloadHash !== "string" ||
    !CONTENT_HASH_PATTERN.test(payloadHash)
  )
    return fail("invalid-payload-hash");
  const route = parseRoute(raw["route"]);
  if (route === null) return fail("invalid-route");
  // 共有へ送らない操作に配送 stream を割り当てない。
  if (unshared && route.kind === "routed") return fail("invalid-route");
  return {
    ok: true,
    entry: {
      version: JOURNAL_VERSION,
      transactionId,
      machineId,
      repoKey,
      localId,
      operation,
      move,
      payloadHash,
      route,
    },
  };
}

export function canonicalJournalEntry(
  entry: CollectionJournalEntry,
): JsonObject {
  return {
    version: entry.version,
    transactionId: entry.transactionId,
    machineId: entry.machineId,
    repoKey: entry.repoKey,
    localId: entry.localId,
    operation: entry.operation,
    move:
      entry.move === null
        ? null
        : {
            fromRepoKey: entry.move.fromRepoKey,
            toRepoKey: entry.move.toRepoKey,
          },
    payloadHash: entry.payloadHash,
    route:
      entry.route.kind === "unrouted"
        ? { kind: "unrouted", reason: entry.route.reason }
        : {
            kind: "routed",
            destinationId: entry.route.destinationId,
            channel: entry.route.channel,
            policyHash: entry.route.policyHash,
            eventId: entry.route.eventId,
            targetSharedId: entry.route.targetSharedId,
            sequence: entry.route.sequence,
            previousEventId: entry.route.previousEventId,
            expected:
              entry.route.expected.kind === "revision"
                ? { kind: "revision", value: entry.route.expected.value }
                : entry.route.expected.kind === "after-event"
                  ? {
                      kind: "after-event",
                      eventId: entry.route.expected.eventId,
                    }
                  : { kind: "absent" },
          },
  };
}

export function serializeJournalEntry(entry: CollectionJournalEntry): string {
  return `${JSON.stringify(canonicalJournalEntry(entry))}\n`;
}

// ---- 読み書き -----------------------------------------------------------------

export type JournalScan =
  | {
      ok: true;
      entries: readonly CollectionJournalEntry[];
      /** 名前か中身が journal の形をしていないファイル。走査側は保留する。 */
      invalid: readonly string[];
    }
  | { ok: false; reason: "journal-unreadable" };

function readJournalFile(
  store: string,
  path: string,
): { ok: true; entry: CollectionJournalEntry } | { ok: false } {
  try {
    // root から先の親が symlink なら読まない（store の外を journal として扱わない）。
    if (!checkPathContainment(store, path).ok) return { ok: false };
    const parsed = parseJournalEntry(readFileSync(path, "utf8"));
    return parsed.ok ? { ok: true, entry: parsed.entry } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** 確定前の journal も含めて読む（未 commit の再試行を同じ transaction に寄せる）。 */
export function scanJournal(store: string): JournalScan {
  const dir = collectionJournalDir(store);
  let kind: "dir" | "missing" | "other";
  const contained = checkPathContainment(store, dir);
  if (!contained.ok) {
    if (contained.reason === "missing")
      return { ok: true, entries: [], invalid: [] };
    return { ok: false, reason: "journal-unreadable" };
  }
  try {
    kind = lstatSync(dir).isDirectory() ? "dir" : "other";
  } catch {
    kind = "missing";
  }
  if (kind === "missing") return { ok: true, entries: [], invalid: [] };
  if (kind === "other") return { ok: false, reason: "journal-unreadable" };
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { ok: false, reason: "journal-unreadable" };
  }
  const entries: CollectionJournalEntry[] = [];
  const invalid: string[] = [];
  for (const name of names.sort()) {
    if (!JOURNAL_FILE_PATTERN.test(name)) {
      invalid.push(name);
      continue;
    }
    const read = readJournalFile(store, join(dir, name));
    if (!read.ok) {
      invalid.push(name);
      continue;
    }
    const expectedId = JOURNAL_FILE_PATTERN.exec(name)?.[1];
    if (expectedId !== read.entry.transactionId) {
      invalid.push(name);
      continue;
    }
    entries.push(read.entry);
  }
  return { ok: true, entries, invalid };
}

export type JournalWriteResult =
  | { ok: true; reused: boolean }
  | {
      ok: false;
      reason: "journal-conflict" | "journal-write-failed" | "invalid-entry";
    };

/**
 * 1 transaction を 1 ファイルに原子的に書く。同じ ID で同じ内容なら再利用し、
 * 内容が違えば停止する（同じ event を 2 つ作らない）。
 */
export function writeJournalEntry(
  store: string,
  entry: CollectionJournalEntry,
): JournalWriteResult {
  const path = journalFilePath(store, entry.transactionId);
  if (path === null) return { ok: false, reason: "invalid-entry" };
  const validated = parseJournalEntry(canonicalJournalEntry(entry));
  if (!validated.ok) return { ok: false, reason: "invalid-entry" };
  const text = serializeJournalEntry(validated.entry);
  const existing = readJournalFile(store, path);
  if (existing.ok)
    return serializeJournalEntry(existing.entry) === text
      ? { ok: true, reused: true }
      : { ok: false, reason: "journal-conflict" };
  let present = false;
  try {
    lstatSync(path);
    present = true;
  } catch {
    present = false;
  }
  if (present) return { ok: false, reason: "journal-conflict" };
  if (!ensurePrivateDir(collectionJournalDir(store), store))
    return { ok: false, reason: "journal-write-failed" };
  return writeFileDurable(path, text, 0o600, { root: store }).ok
    ? { ok: true, reused: false }
    : { ok: false, reason: "journal-write-failed" };
}

/** body の書き込みに失敗したとき、work tree に残した journal を取り消す。 */
export function discardJournalEntry(
  store: string,
  transactionId: string,
  options: { committed?: boolean } = {},
): boolean {
  // 確定済みの journal は削除しない（履歴から配送の根拠が消えるため）。
  if (options.committed === true) return false;
  const path = journalFilePath(store, transactionId);
  if (path === null) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

// ---- stream 位置 ---------------------------------------------------------------

export type StreamPosition = { sequence: number; lastEventId: string };

export type StreamKey = {
  destinationId: string;
  machineId: string;
  repoKey: string;
  localId: string;
  /** この transaction 自身を数えずに位置を求める（retry の同一性検査）。 */
  excludeTransactionId?: string;
};

export type StreamPositionResult =
  | { ok: true; position: StreamPosition | null }
  | { ok: false; reason: "stream-inconsistent" };

/**
 * 同じ配送 stream（destination・sourceEntry）の最後の sequence を journal から求める。
 * 同じ sequence に別 event があれば stream が壊れているので保留する。
 */
export function readStreamPosition(
  journal: JournalScan,
  key: StreamKey,
): StreamPositionResult {
  if (!journal.ok) return { ok: false, reason: "stream-inconsistent" };
  let best: StreamPosition | null = null;
  const seen = new Map<number, string>();
  for (const entry of journal.entries) {
    if (entry.transactionId === key.excludeTransactionId) continue;
    if (entry.route.kind !== "routed") continue;
    if (entry.route.destinationId !== key.destinationId) continue;
    if (entry.machineId !== key.machineId) continue;
    if (entry.repoKey !== key.repoKey) continue;
    if (entry.localId !== key.localId) continue;
    const previous = seen.get(entry.route.sequence);
    if (previous !== undefined && previous !== entry.route.eventId)
      return { ok: false, reason: "stream-inconsistent" };
    seen.set(entry.route.sequence, entry.route.eventId);
    if (best === null || entry.route.sequence > best.sequence)
      best = {
        sequence: entry.route.sequence,
        lastEventId: entry.route.eventId,
      };
  }
  return { ok: true, position: best };
}

// ---- route の決定 --------------------------------------------------------------

/** config.json を読むための実 fs。import 時には何もしない。 */
export function nodeConfigIo(): Pick<CollectionIo, "fileKind" | "readText"> {
  return {
    fileKind: (path) => {
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) return "symlink";
        return stat.isFile() ? "file" : "other";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" ? "missing" : "other";
      }
    },
    readText: (path) => {
      try {
        // 64KiB を超える設定は読まない（壊れた設定として扱う）。
        if (lstatSync(path).size > 64 * 1024)
          return { ok: false, reason: "too-large" };
        return { ok: true, text: readFileSync(path, "utf8") };
      } catch {
        return { ok: false, reason: "unreadable" };
      }
    },
  };
}

export type WriteRouteDeps = {
  home: string;
  channel: Channel;
  /** 明示の no-sync 判定。未指定はローカルの no-sync.json を読み直す。 */
  noSync?: NoSyncState;
  io?: Pick<CollectionIo, "fileKind" | "readText">;
};

/** cwd の origin から route を決める（CLI・worker 用。通信しない）。 */
export function resolveWriteRoute(
  deps: WriteRouteDeps & { cwd: string; runGit: RunGit },
): RouteDecision {
  const loaded = loadCollectionConfig({
    home: deps.home,
    io: deps.io ?? nodeConfigIo(),
  });
  const origin = readSourceOrigin({ runGit: deps.runGit, cwd: deps.cwd });
  return resolveDestination({
    channel: deps.channel,
    origin,
    config: loaded,
    noSync:
      deps.noSync ??
      loadNoSyncState({
        home: deps.home,
        io: deps.io ?? nodeConfigIo(),
        repoKey: origin.ok ? origin.value.canonical : null,
      }),
  });
}

/**
 * 既に正規化された repoKey から route を決める（inbox・worker 用）。
 * 実行時の cwd から宛先を推定しない。
 */
export function resolveRouteForRepoKey(
  deps: Omit<WriteRouteDeps, "channel"> & { repoKey: string; channel: Channel },
): RouteDecision {
  const loaded = loadCollectionConfig({
    home: deps.home,
    io: deps.io ?? nodeConfigIo(),
  });
  const parsed = parseCanonicalRepo(deps.repoKey);
  const origin = parsed.ok
    ? ({ ok: true, value: parsed.value } as const)
    : ({ ok: false, reason: "invalid-origin" } as const);
  return resolveDestination({
    channel: deps.channel,
    origin,
    config: loaded,
    noSync:
      deps.noSync ??
      loadNoSyncState({
        home: deps.home,
        io: deps.io ?? nodeConfigIo(),
        repoKey: origin.ok ? origin.value.canonical : null,
      }),
  });
}

// ---- journal の組み立て --------------------------------------------------------

export type AllocationInput = {
  decision: RouteDecision;
  channel: Channel;
  previous: StreamPosition | null;
  targetSharedId: string | null;
  expectedRevision: number | null;
};

export type Allocation =
  | { ok: true; route: JournalRoute }
  | { ok: false; reason: "missing-expected-revision" };

export function allocateJournalRoute(input: AllocationInput): Allocation {
  if (input.decision.kind !== "routed")
    return {
      ok: true,
      route: {
        kind: "unrouted",
        reason: input.decision.kind === "blocked" ? "blocked" : "local-only",
      },
    };
  const { destination } = input.decision;
  const sequence = input.previous === null ? 1 : input.previous.sequence + 1;
  const previousEventId = input.previous?.lastEventId ?? null;
  let expected: ExpectedRevision;
  if (input.previous !== null) {
    expected = { kind: "after-event", eventId: input.previous.lastEventId };
  } else if (input.targetSharedId !== null) {
    if (input.expectedRevision === null)
      return { ok: false, reason: "missing-expected-revision" };
    expected = { kind: "revision", value: input.expectedRevision };
  } else {
    expected = { kind: "absent" };
  }
  return {
    ok: true,
    route: {
      kind: "routed",
      destinationId: destination.id,
      channel: input.channel,
      policyHash: destination.policyHash,
      eventId: randomUUID(),
      targetSharedId: input.targetSharedId,
      sequence,
      previousEventId,
      expected,
    },
  };
}

export type CaptureChange = {
  localId: string;
  operation: JournalOperation;
  /** 確定後の本文。remove では消す前の本文を渡す。 */
  payload: SharedEntryPayload | null;
  move: { fromRepoKey: string; toRepoKey: string } | null;
};

export type CaptureContext = {
  store: string;
  machineId: string;
  repoKey: string;
  channel: Channel;
  decision: RouteDecision;
  /** 既に commit 済みの transaction。retry の再利用対象から外す。 */
  committedTransactions: ReadonlySet<string>;
  targetSharedId?: string | null;
  expectedRevision?: number | null;
};

export type CommittedTransactions =
  | { ok: true; transactions: ReadonlySet<string> }
  | { ok: false; reason: "history-unreadable" };

/**
 * store の HEAD にある journal の transactionId を集める。work tree の未確定 journal と
 * commit 済みの journal を区別するために使う（再利用・削除の判断を誤らない）。
 */
export function readCommittedJournalTransactions(
  store: string,
  runGit: RunGit,
): CommittedTransactions {
  const result = runGit(
    [
      "--git-dir",
      join(store, ".git"),
      "--work-tree",
      store,
      "ls-tree",
      "-r",
      "--name-only",
      "HEAD",
      "--",
      JOURNAL_DIR,
    ],
    store,
  );
  if (!result.ok) return { ok: false, reason: "history-unreadable" };
  const transactions = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const path = line.trim();
    if (!path.startsWith(`${JOURNAL_DIR}/`)) continue;
    const matched = JOURNAL_FILE_PATTERN.exec(
      path.slice(JOURNAL_DIR.length + 1),
    );
    if (matched?.[1] !== undefined) transactions.add(matched[1]);
  }
  return { ok: true, transactions };
}

export type CapturedJournal =
  | {
      ok: true;
      transactions: readonly {
        entry: CollectionJournalEntry;
        reused: boolean;
      }[];
    }
  | {
      ok: false;
      reason:
        | "common-excluded"
        | "missing-expected-revision"
        | "missing-move"
        | "journal-conflict"
        | "journal-write-failed"
        | "invalid-entry"
        | "stream-inconsistent"
        | "journal-invalid";
    };

const sameMove = (
  left: CollectionJournalEntry["move"],
  right: CollectionJournalEntry["move"],
): boolean => JSON.stringify(left) === JSON.stringify(right);

/**
 * 変更理由を journal の transaction に変換し、work tree に書く。
 * 同じ（repoKey・ID・操作・payload hash・移動先）の未確定 journal があれば
 * 同じ transactionId と eventId を再利用し、二重 event を作らない。
 */
export function captureJournalChanges(
  context: CaptureContext,
  changes: readonly CaptureChange[],
): CapturedJournal {
  if (context.repoKey === "common")
    return { ok: false, reason: "common-excluded" };
  const journal = scanJournal(context.store);
  // 読めない・壊れた journal があるなら履歴を推測しない。変更が 0 件でも同じ
  // （journal を残せない store では本文を書かない。fail closed）。
  if (!journal.ok || journal.invalid.length > 0)
    return { ok: false, reason: "journal-invalid" };
  if (changes.length === 0) return { ok: true, transactions: [] };
  const uncommitted = journal.entries.filter(
    (entry) => !context.committedTransactions.has(entry.transactionId),
  );
  const positions = new Map<string, StreamPosition | null>();
  const positionFor = (
    localId: string,
  ): { ok: true; position: StreamPosition | null } | { ok: false } => {
    const cached = positions.get(localId);
    if (cached !== undefined) return { ok: true, position: cached };
    const read = readStreamPosition(journal, {
      destinationId:
        context.decision.kind === "routed"
          ? context.decision.destination.id
          : "",
      machineId: context.machineId,
      repoKey: context.repoKey,
      localId,
    });
    // 同じ stream に別 event が並ぶ journal は推測で続けない。
    if (!read.ok) return { ok: false };
    positions.set(localId, read.position);
    return { ok: true, position: read.position };
  };

  const transactions: { entry: CollectionJournalEntry; reused: boolean }[] = [];
  for (const change of changes) {
    const payloadHash =
      change.payload === null
        ? EMPTY_PAYLOAD_HASH
        : payloadHashOf(change.payload);
    const unshared = UNSHARED_OPERATIONS.includes(change.operation);
    if (unshared && change.move === null)
      return { ok: false, reason: "missing-move" };
    if (!unshared && change.move !== null)
      return { ok: false, reason: "missing-move" };
    const reusable = findReusableTransaction({
      context,
      journal: journal.entries,
      localId: change.localId,
      operation: change.operation,
      payloadHash,
      move: change.move,
    });
    if (reusable !== undefined) {
      transactions.push({ entry: reusable, reused: true });
      continue;
    }
    let route: JournalRoute;
    if (unshared) {
      route = {
        kind: "unrouted",
        reason: change.operation === "rekey" ? "rekey-pending" : "local-only",
      };
    } else {
      const previous = positionFor(change.localId);
      if (!previous.ok) return { ok: false, reason: "stream-inconsistent" };
      const allocated = allocateJournalRoute({
        decision: context.decision,
        channel: context.channel,
        previous: previous.position,
        targetSharedId: context.targetSharedId ?? null,
        expectedRevision: context.expectedRevision ?? null,
      });
      if (!allocated.ok) return { ok: false, reason: allocated.reason };
      route = allocated.route;
    }
    const entry: CollectionJournalEntry = {
      version: JOURNAL_VERSION,
      transactionId: randomUUID(),
      machineId: context.machineId,
      repoKey: context.repoKey,
      localId: change.localId,
      operation: change.operation,
      move: change.move,
      payloadHash,
      route,
    };
    if (route.kind === "routed")
      positions.set(change.localId, {
        sequence: route.sequence,
        lastEventId: route.eventId,
      });
    transactions.push({ entry, reused: false });
  }

  // 途中で書けなくなったら、この呼び出しで新しく置いた journal だけを取り消す。
  // 本文を書いていない transaction を残すと、後の commit が本文の無い journal を確定する。
  const newlyWritten: string[] = [];
  for (const transaction of transactions) {
    const written = writeJournalEntry(context.store, transaction.entry);
    if (!written.ok) {
      for (const transactionId of newlyWritten)
        discardJournalEntry(context.store, transactionId);
      return { ok: false, reason: written.reason };
    }
    if (!written.reused) newlyWritten.push(transaction.entry.transactionId);
  }
  return { ok: true, transactions };
}

const sameRouteIdentity = (
  left: JournalRoute,
  right: JournalRoute,
): boolean => {
  if (left.kind !== right.kind) return false;
  if (left.kind === "unrouted")
    return right.kind === "unrouted" && left.reason === right.reason;
  if (right.kind !== "routed") return false;
  return (
    left.destinationId === right.destinationId &&
    left.channel === right.channel &&
    left.policyHash === right.policyHash &&
    left.targetSharedId === right.targetSharedId &&
    JSON.stringify(left.expected) === JSON.stringify(right.expected) &&
    left.sequence === right.sequence &&
    left.previousEventId === right.previousEventId
  );
};

type ReusableInput = {
  context: CaptureContext;
  journal: readonly CollectionJournalEntry[];
  localId: string;
  operation: JournalOperation;
  payloadHash: string;
  move: CollectionJournalEntry["move"];
};

/**
 * retry で再利用してよいのは、同じ同一性（machine・repo・ID・操作・payload・移動先・
 * destination・policy・target・expected）を持つ未確定 journal だけ。確定済みや別宛先の
 * journal を流用すると、変更の取りこぼしや配送先の取り違えになる。
 */
function findReusableTransaction(
  input: ReusableInput,
): CollectionJournalEntry | undefined {
  const { context } = input;
  for (const entry of input.journal) {
    if (context.committedTransactions.has(entry.transactionId)) continue;
    if (entry.machineId !== context.machineId) continue;
    if (entry.repoKey !== context.repoKey) continue;
    if (entry.localId !== input.localId) continue;
    if (entry.operation !== input.operation) continue;
    if (entry.payloadHash !== input.payloadHash) continue;
    if (!sameMove(entry.move, input.move)) continue;
    const previous = readStreamPosition(
      { ok: true, entries: input.journal, invalid: [] },
      {
        destinationId:
          entry.route.kind === "routed" ? entry.route.destinationId : "",
        machineId: entry.machineId,
        repoKey: entry.repoKey,
        localId: entry.localId,
        excludeTransactionId: entry.transactionId,
      },
    );
    if (!previous.ok) continue;
    const candidate = allocateJournalRoute({
      decision: context.decision,
      channel: context.channel,
      previous: previous.position,
      targetSharedId: context.targetSharedId ?? null,
      expectedRevision: context.expectedRevision ?? null,
    });
    if (!candidate.ok) continue;
    if (!sameRouteIdentity(entry.route, candidate.route)) continue;
    return entry;
  }
  return undefined;
}

/** sourceEntry（共有へ送る 1 stream の同一性）。 */
export function sourceEntryOf(entry: CollectionJournalEntry): SourceEntry {
  return {
    machineId: entry.machineId,
    repoKey: entry.repoKey,
    localId: entry.localId,
  };
}
