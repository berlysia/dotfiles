// 共有 catalog の保存形式。ローカル learnings の format 2 とは別の形式として扱い、
// 既存 parser の意味を変えない（header の marker も別にしてある）。
//
// 機械用メタデータは base64url の JSON として 1 行に置く。`; ` や `-->` や改行を
// 含む値でも往復が壊れないようにするためで、読み書きどちらも値を無断で加工しない。
// 本文は header 以降をそのまま保持する（末尾の改行も落とさない）。
import { parseCanonicalRepo } from "./origin.ts";
import { learningsCatalogEntryPath } from "./paths.ts";
import {
  CATALOG_STATE_VERSION,
  CONTENT_HASH_PATTERN,
  DESTINATION_ID_PATTERN,
  LOCAL_ID_PATTERN,
  SHARED_ID_PATTERN,
  SOURCE_COMMIT_PATTERN,
  TIMESTAMP_PATTERN,
  UUID_PATTERN,
  type CatalogAlias,
  type CatalogOrigin,
  type CatalogState,
  type CatalogTombstone,
  type CollectionReceipt,
  type ProcessedEvent,
} from "./types.ts";
import { isValidRepoKey } from "../repo-key.ts";
import { parseCollectionReceipt } from "./events.ts";

export const CATALOG_ENTRY_VERSION = 1;

export type CatalogEntry = {
  sharedId: string;
  revision: number;
  sourceRepo: string;
  title: string;
  body: string;
  updated: string | null;
  src: string | null;
  why: string | null;
  on: string | null;
};

export type CatalogEntryError =
  | "not-entry"
  | "bad-header"
  | "unknown-version"
  | "bad-metadata"
  | "bad-id"
  | "bad-revision"
  | "bad-source-repo"
  | "bad-structure"
  | "empty-title"
  | "empty-body";

const HEADER =
  /^<!-- agent-collection entry: (\d+); meta: ([A-Za-z0-9_-]+) -->$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const META_KEYS = [
  "id",
  "revision",
  "sourceRepo",
  "updated",
  "src",
  "why",
  "on",
] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type MetaPayload = {
  id: string;
  revision: number;
  sourceRepo: string;
  updated: string | null;
  src: string | null;
  why: string | null;
  on: string | null;
};

function encodeMeta(entry: CatalogEntry): string {
  const payload: MetaPayload = {
    id: entry.sharedId,
    revision: entry.revision,
    sourceRepo: entry.sourceRepo,
    updated: entry.updated,
    src: entry.src,
    why: entry.why,
    on: entry.on,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeMeta(
  encoded: string,
): { ok: true; value: MetaPayload } | { ok: false } {
  if (!BASE64URL.test(encoded)) return { ok: false };
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(encoded, "base64url"),
    );
  } catch {
    return { ok: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { ok: false };
  }
  if (!isObject(parsed)) return { ok: false };
  if (
    Object.keys(parsed).some(
      (key) => !(META_KEYS as readonly string[]).includes(key),
    )
  )
    return { ok: false };
  if (Object.keys(parsed).length !== META_KEYS.length) return { ok: false };
  const id = parsed["id"];
  const revision = parsed["revision"];
  const sourceRepo = parsed["sourceRepo"];
  const updated = parsed["updated"];
  const src = parsed["src"];
  const why = parsed["why"];
  const on = parsed["on"];
  if (typeof id !== "string" || typeof sourceRepo !== "string")
    return { ok: false };
  if (typeof revision !== "number" || !Number.isSafeInteger(revision))
    return { ok: false };
  const optional = [updated, src, why, on];
  if (optional.some((value) => value !== null && typeof value !== "string"))
    return { ok: false };
  return {
    ok: true,
    value: {
      id,
      revision,
      sourceRepo,
      updated: typeof updated === "string" ? updated : null,
      src: typeof src === "string" ? src : null,
      why: typeof why === "string" ? why : null,
      on: typeof on === "string" ? on : null,
    },
  };
}

/**
 * 本文・メタデータを加工せずに書き出す。タイトルは 1 行でなければ
 * 形式を壊すので、黙って直さずに呼び出し側の誤りとして止める
 * （event 側の検証が 1 行タイトルを保証している）。
 */
export function serializeCatalogEntry(entry: CatalogEntry): string {
  if (
    entry.title.trim() === "" ||
    entry.title.includes("\n") ||
    entry.title.includes("\r")
  )
    throw new Error("catalog entry title must be a non-empty single line");
  return `<!-- agent-collection entry: ${CATALOG_ENTRY_VERSION}; meta: ${encodeMeta(entry)} -->\n\n# ${entry.title}\n\n${entry.body}`;
}

export type CatalogEntryParse =
  | { ok: true; entry: CatalogEntry }
  | { ok: false; reason: CatalogEntryError };

export function parseCatalogEntry(text: string): CatalogEntryParse {
  const lines = text.split("\n");
  const header = HEADER.exec(lines[0] ?? "");
  if (header === null) return { ok: false, reason: "not-entry" };
  if (Number(header[1]) !== CATALOG_ENTRY_VERSION)
    return { ok: false, reason: "unknown-version" };
  const meta = decodeMeta(header[2] ?? "");
  if (!meta.ok) return { ok: false, reason: "bad-metadata" };
  if (!SHARED_ID_PATTERN.test(meta.value.id))
    return { ok: false, reason: "bad-id" };
  if (meta.value.revision < 1) return { ok: false, reason: "bad-revision" };
  const sourceRepo = parseCanonicalRepo(meta.value.sourceRepo);
  if (!sourceRepo.ok) return { ok: false, reason: "bad-source-repo" };
  if (
    meta.value.updated !== null &&
    !TIMESTAMP_PATTERN.test(meta.value.updated)
  )
    return { ok: false, reason: "bad-metadata" };

  if (lines[1] !== "") return { ok: false, reason: "bad-structure" };
  const heading = lines[2] ?? "";
  if (!heading.startsWith("# ")) return { ok: false, reason: "bad-structure" };
  const title = heading.slice(2);
  if (title.trim() === "") return { ok: false, reason: "empty-title" };
  if (title.includes("\r")) return { ok: false, reason: "bad-structure" };
  if (lines[3] !== "") return { ok: false, reason: "bad-structure" };
  const body = lines.slice(4).join("\n");
  if (body === "") return { ok: false, reason: "empty-body" };

  return {
    ok: true,
    entry: {
      sharedId: meta.value.id,
      revision: meta.value.revision,
      sourceRepo: sourceRepo.value.canonical,
      title,
      body,
      updated: meta.value.updated,
      src: meta.value.src,
      why: meta.value.why,
      on: meta.value.on,
    },
  };
}

// ---- catalog state（learnings/state.json） ------------------------------------

export type CatalogStateError =
  | "not-json"
  | "not-object"
  | "unknown-field"
  | "unknown-version"
  | "invalid-shape"
  | "invalid-origin"
  | "duplicate-origin"
  | "invalid-alias"
  | "duplicate-alias"
  | "alias-cycle"
  | "invalid-tombstone"
  | "duplicate-tombstone"
  | "invalid-event"
  | "duplicate-event";

const STATE_KEYS = [
  "version",
  "origins",
  "aliases",
  "tombstones",
  "processedEvents",
] as const;
// 入れ子の要素も許可キーを固定する（未知の key を黙って無視しない）。
const ORIGIN_KEYS = ["machineId", "repoKey", "localId", "sharedId"] as const;
const ALIAS_KEYS = ["aliasId", "canonicalId"] as const;
const TOMBSTONE_KEYS = ["sharedId", "revision", "eventId"] as const;
const PROCESSED_KEYS = ["eventId", "hash"] as const;

function hasUnknownKey(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).some((key) => !allowed.includes(key));
}

const fail = (
  reason: CatalogStateError,
): { ok: false; reason: CatalogStateError } => ({ ok: false, reason });

function parseOrigins(
  raw: readonly unknown[],
):
  | { ok: true; value: CatalogOrigin[] }
  | { ok: false; reason: CatalogStateError } {
  const origins: CatalogOrigin[] = [];
  const keys = new Set<string>();
  for (const entry of raw) {
    if (!isObject(entry)) return fail("invalid-origin");
    if (hasUnknownKey(entry, ORIGIN_KEYS)) return fail("invalid-origin");
    const machineId = entry["machineId"];
    const repoKey = entry["repoKey"];
    const localId = entry["localId"];
    const sharedId = entry["sharedId"];
    if (typeof machineId !== "string" || !UUID_PATTERN.test(machineId))
      return fail("invalid-origin");
    if (typeof repoKey !== "string" || !isValidRepoKey(repoKey))
      return fail("invalid-origin");
    if (typeof localId !== "string" || !LOCAL_ID_PATTERN.test(localId))
      return fail("invalid-origin");
    if (typeof sharedId !== "string" || !SHARED_ID_PATTERN.test(sharedId))
      return fail("invalid-origin");
    const key = `${machineId}/${repoKey}/${localId}`;
    if (keys.has(key)) return fail("duplicate-origin");
    keys.add(key);
    origins.push({ machineId, repoKey, localId, sharedId });
  }
  return { ok: true, value: origins };
}

function parseAliases(
  raw: readonly unknown[],
):
  | { ok: true; value: CatalogAlias[] }
  | { ok: false; reason: CatalogStateError } {
  const aliases: CatalogAlias[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isObject(entry)) return fail("invalid-alias");
    if (hasUnknownKey(entry, ALIAS_KEYS)) return fail("invalid-alias");
    const aliasId = entry["aliasId"];
    const canonicalId = entry["canonicalId"];
    if (typeof aliasId !== "string" || !SHARED_ID_PATTERN.test(aliasId))
      return fail("invalid-alias");
    if (typeof canonicalId !== "string" || !SHARED_ID_PATTERN.test(canonicalId))
      return fail("invalid-alias");
    if (aliasId === canonicalId) return fail("invalid-alias");
    if (seen.has(aliasId)) return fail("duplicate-alias");
    seen.add(aliasId);
    aliases.push({ aliasId, canonicalId });
  }
  // alias の循環は不正 catalog。連鎖は 1 段まで（canonical がさらに alias なら循環扱い）。
  for (const alias of aliases) {
    const visited = new Set<string>([alias.aliasId]);
    let current = alias.canonicalId;
    for (;;) {
      if (visited.has(current)) return fail("alias-cycle");
      visited.add(current);
      const next = aliases.find((candidate) => candidate.aliasId === current);
      if (next === undefined) break;
      current = next.canonicalId;
    }
  }
  return { ok: true, value: aliases };
}

function parseTombstones(
  raw: readonly unknown[],
):
  | { ok: true; value: CatalogTombstone[] }
  | { ok: false; reason: CatalogStateError } {
  const tombstones: CatalogTombstone[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isObject(entry)) return fail("invalid-tombstone");
    if (hasUnknownKey(entry, TOMBSTONE_KEYS)) return fail("invalid-tombstone");
    const sharedId = entry["sharedId"];
    const revision = entry["revision"];
    const eventId = entry["eventId"];
    if (typeof sharedId !== "string" || !SHARED_ID_PATTERN.test(sharedId))
      return fail("invalid-tombstone");
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      return fail("invalid-tombstone");
    if (typeof eventId !== "string" || !UUID_PATTERN.test(eventId))
      return fail("invalid-tombstone");
    if (seen.has(sharedId)) return fail("duplicate-tombstone");
    seen.add(sharedId);
    tombstones.push({ sharedId, revision, eventId });
  }
  return { ok: true, value: tombstones };
}

function parseProcessedEvents(
  raw: readonly unknown[],
):
  | { ok: true; value: ProcessedEvent[] }
  | { ok: false; reason: CatalogStateError } {
  const events: ProcessedEvent[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isObject(entry)) return fail("invalid-event");
    if (hasUnknownKey(entry, PROCESSED_KEYS)) return fail("invalid-event");
    const eventId = entry["eventId"];
    const hash = entry["hash"];
    if (typeof eventId !== "string" || !UUID_PATTERN.test(eventId))
      return fail("invalid-event");
    if (typeof hash !== "string" || !CONTENT_HASH_PATTERN.test(hash))
      return fail("invalid-event");
    // 同じ ID で内容 hash が違う受信は受理しない。
    if (seen.has(eventId)) return fail("duplicate-event");
    seen.add(eventId);
    events.push({ eventId, hash });
  }
  return { ok: true, value: events };
}

export function parseCatalogState(
  input: unknown,
):
  | { ok: true; state: CatalogState }
  | { ok: false; reason: CatalogStateError } {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch {
      return fail("not-json");
    }
  }
  if (!isObject(raw)) return fail("not-object");
  if (
    Object.keys(raw).some(
      (key) => !(STATE_KEYS as readonly string[]).includes(key),
    )
  )
    return fail("unknown-field");
  if (raw["version"] !== CATALOG_STATE_VERSION) return fail("unknown-version");
  const originsRaw = raw["origins"];
  const aliasesRaw = raw["aliases"];
  const tombstonesRaw = raw["tombstones"];
  const processedRaw = raw["processedEvents"];
  if (
    !Array.isArray(originsRaw) ||
    !Array.isArray(aliasesRaw) ||
    !Array.isArray(tombstonesRaw) ||
    !Array.isArray(processedRaw)
  )
    return fail("invalid-shape");
  const origins = parseOrigins(originsRaw);
  if (!origins.ok) return origins;
  const aliases = parseAliases(aliasesRaw);
  if (!aliases.ok) return aliases;
  const tombstones = parseTombstones(tombstonesRaw);
  if (!tombstones.ok) return tombstones;
  const processedEvents = parseProcessedEvents(processedRaw);
  if (!processedEvents.ok) return processedEvents;
  return {
    ok: true,
    state: {
      version: CATALOG_STATE_VERSION,
      origins: origins.value,
      aliases: aliases.value,
      tombstones: tombstones.value,
      processedEvents: processedEvents.value,
    },
  };
}

export function serializeCatalogState(state: CatalogState): string {
  const canonical = {
    version: state.version,
    origins: state.origins.map((origin) => ({
      machineId: origin.machineId,
      repoKey: origin.repoKey,
      localId: origin.localId,
      sharedId: origin.sharedId,
    })),
    aliases: state.aliases.map((alias) => ({
      aliasId: alias.aliasId,
      canonicalId: alias.canonicalId,
    })),
    tombstones: state.tombstones.map((tombstone) => ({
      sharedId: tombstone.sharedId,
      revision: tombstone.revision,
      eventId: tombstone.eventId,
    })),
    processedEvents: state.processedEvents.map((event) => ({
      eventId: event.eventId,
      hash: event.hash,
    })),
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

/** alias を解決する。循環は parse で弾いているが、念のため null を返す。 */
export function resolveCatalogAlias(
  aliases: readonly CatalogAlias[],
  sharedId: string,
): string | null {
  let current = sharedId;
  const seen = new Set<string>();
  for (;;) {
    const alias = aliases.find((entry) => entry.aliasId === current);
    if (alias === undefined) return current;
    if (seen.has(alias.canonicalId)) return null;
    seen.add(alias.canonicalId);
    current = alias.canonicalId;
  }
}

/** 読み取りは alias を解決してから canonical ID の tombstone を検査する。 */
export function catalogTombstoneFor(
  state: CatalogState,
  sharedId: string,
): CatalogTombstone | null {
  const canonical = resolveCatalogAlias(state.aliases, sharedId);
  if (canonical === null) return null;
  return state.tombstones.find((entry) => entry.sharedId === canonical) ?? null;
}

// ---- 検証済み catalog aggregate（J4/J6 が読む。実処理は持たない） -------------

/** catalog branch から読み出した検証済みの 1 世代。 */
export type CatalogSnapshot = {
  destinationId: string;
  ref: string;
  tip: string;
  entries: readonly CatalogEntry[];
  state: CatalogState;
  receipts: readonly CollectionReceipt[];
};

export type CatalogSnapshotInput = {
  destinationId: string;
  ref: string;
  tip: string;
  entryDocuments: ReadonlyArray<{ path: string; markdown: string }>;
  stateJson: unknown;
  receiptJsons: ReadonlyArray<unknown>;
};

export type CatalogSnapshotError =
  | "invalid-destination-id"
  | "invalid-ref"
  | "invalid-tip"
  | "entry"
  | "entry-path"
  | "duplicate-entry"
  | "state"
  | "receipt";

export type CatalogSnapshotParse =
  | { ok: true; value: CatalogSnapshot }
  | { ok: false; reason: CatalogSnapshotError; detail: string };

const snapshotFail = (
  reason: CatalogSnapshotError,
  detail: string,
): { ok: false; reason: CatalogSnapshotError; detail: string } => ({
  ok: false,
  reason,
  detail,
});

/**
 * J3 が読み出した blob（entry Markdown・state・receipts）を、未知入力として
 * 検証して 1 つの aggregate にする。collector（J4）や有効ビュー（J6）は
 * ここを通った値だけを信頼する。
 */
export function parseCatalogSnapshot(
  input: CatalogSnapshotInput,
): CatalogSnapshotParse {
  if (!DESTINATION_ID_PATTERN.test(input.destinationId))
    return snapshotFail("invalid-destination-id", input.destinationId);
  if (input.ref === "") return snapshotFail("invalid-ref", input.ref);
  if (!SOURCE_COMMIT_PATTERN.test(input.tip))
    return snapshotFail("invalid-tip", input.tip);

  const entries: CatalogEntry[] = [];
  const sharedIds = new Set<string>();
  for (const document of input.entryDocuments) {
    const parsed = parseCatalogEntry(document.markdown);
    if (!parsed.ok)
      return snapshotFail("entry", `${document.path}: ${parsed.reason}`);
    const expected = learningsCatalogEntryPath(parsed.entry.sharedId);
    if (!expected.ok || expected.path !== document.path)
      return snapshotFail("entry-path", document.path);
    if (sharedIds.has(parsed.entry.sharedId))
      return snapshotFail("duplicate-entry", parsed.entry.sharedId);
    sharedIds.add(parsed.entry.sharedId);
    entries.push(parsed.entry);
  }

  const state = parseCatalogState(input.stateJson);
  if (!state.ok) return snapshotFail("state", state.reason);

  const receipts: CollectionReceipt[] = [];
  for (const json of input.receiptJsons) {
    const parsed = parseCollectionReceipt(json);
    if (!parsed.ok) return snapshotFail("receipt", parsed.reason);
    receipts.push(parsed.receipt);
  }

  return {
    ok: true,
    value: {
      destinationId: input.destinationId,
      ref: input.ref,
      tip: input.tip,
      entries,
      state: state.state,
      receipts,
    },
  };
}
