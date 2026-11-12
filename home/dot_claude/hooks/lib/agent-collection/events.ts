// 変更 event と receipt の検証。JSON を cast しただけで通さない。
// 本文・`on` の文法はこの層が所有しない（呼出側が validateText で注入する）。
import { createHash } from "node:crypto";
import { isValidRepoKey } from "../repo-key.ts";
import {
  DESTINATION_ID_PATTERN,
  EVENT_KINDS,
  EVENT_UTF8_MAX_BYTES,
  EVENT_VERSION,
  LOCAL_ID_PATTERN,
  POLICY_HASH_PATTERN,
  SHARED_ID_PATTERN,
  SOURCE_COMMIT_PATTERN,
  TIMESTAMP_PATTERN,
  UUID_PATTERN,
  type CollectionEvent,
  type CollectionReceipt,
  type EventKind,
  type ExpectedRevision,
  type RejectedReceiptReason,
  type SharedEntryPayload,
  type SourceEntry,
} from "./types.ts";

export type EventParseReason =
  | "not-json"
  | "not-object"
  | "missing-field"
  | "unknown-field"
  | "unknown-version"
  | "invalid-event-id"
  | "invalid-destination"
  | "invalid-policy-hash"
  | "invalid-source-entry"
  | "invalid-target"
  | "invalid-sequence"
  | "invalid-previous"
  | "invalid-expected"
  | "invalid-kind"
  | "invalid-payload"
  | "invalid-source-commit"
  | "invalid-text"
  | "too-large";

export type EventParse =
  | { ok: true; event: CollectionEvent }
  | { ok: false; reason: EventParseReason };

/** 既存の本文・`on` 検証器を呼出側から注入するための口。 */
export type EntryTextValidator = (
  payload: SharedEntryPayload,
) => { ok: true } | { ok: false; reason: string };

export type EventParseOptions = { validateText?: EntryTextValidator };

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fail = (
  reason: EventParseReason,
): { ok: false; reason: EventParseReason } => ({ ok: false, reason });

const EVENT_KEYS = [
  "version",
  "eventId",
  "destination",
  "policyHash",
  "sourceEntry",
  "targetSharedId",
  "sequence",
  "previousEventId",
  "expected",
  "kind",
  "payload",
  "sourceCommit",
] as const;
const SOURCE_ENTRY_KEYS = ["machineId", "repoKey", "localId"] as const;
const PUT_PAYLOAD_KEYS = [
  "title",
  "body",
  "on",
  "src",
  "why",
  "updated",
] as const;
const EXPECTED_KEYS = ["kind", "value", "eventId"] as const;

function hasUnknownKey(value: JsonObject, allowed: readonly string[]): boolean {
  return Object.keys(value).some((key) => !allowed.includes(key));
}

function isSingleLine(value: string): boolean {
  return !value.includes("\n") && !value.includes("\r");
}

function parseSourceEntry(
  value: unknown,
): { ok: true; value: SourceEntry } | { ok: false } {
  if (!isObject(value)) return { ok: false };
  if (hasUnknownKey(value, SOURCE_ENTRY_KEYS)) return { ok: false };
  const machineId = value["machineId"];
  const repoKey = value["repoKey"];
  const localId = value["localId"];
  if (typeof machineId !== "string" || !UUID_PATTERN.test(machineId))
    return { ok: false };
  if (typeof repoKey !== "string" || !isValidRepoKey(repoKey))
    return { ok: false };
  if (typeof localId !== "string" || !LOCAL_ID_PATTERN.test(localId))
    return { ok: false };
  return { ok: true, value: { machineId, repoKey, localId } };
}

function parseExpectedValue(value: unknown): ExpectedRevision | null {
  if (!isObject(value)) return null;
  if (hasUnknownKey(value, EXPECTED_KEYS)) return null;
  const kind = value["kind"];
  if (kind === "absent") return { kind: "absent" };
  if (kind === "revision") {
    const raw = value["value"];
    // 0 は「初回」を表せない（初回 revision は 1）。負値も受け付けない。
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1)
      return null;
    return { kind: "revision", value: raw };
  }
  if (kind === "after-event") {
    const raw = value["eventId"];
    if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) return null;
    return { kind: "after-event", eventId: raw };
  }
  return null;
}

function parseExpected(
  value: unknown,
  eventId: string,
  previousEventId: string | null,
): ExpectedRevision | null {
  const expected = parseExpectedValue(value);
  if (expected === null) return null;
  if (expected.kind === "after-event") {
    // 自分自身・前件以外の event を前件にはできない（循環や別 stream 参照を作らせない）。
    if (expected.eventId === eventId) return null;
    if (expected.eventId !== previousEventId) return null;
  }
  return expected;
}

function parsePutPayload(
  value: unknown,
): { ok: true; value: SharedEntryPayload } | { ok: false } {
  if (!isObject(value)) return { ok: false };
  if (hasUnknownKey(value, PUT_PAYLOAD_KEYS)) return { ok: false };
  const title = value["title"];
  const body = value["body"];
  const on = value["on"];
  const src = value["src"];
  const why = value["why"];
  const updated = value["updated"];
  if (typeof title !== "string" || title.trim() === "" || !isSingleLine(title))
    return { ok: false };
  if (typeof body !== "string" || body === "") return { ok: false };
  if (on !== null && (typeof on !== "string" || on === "" || !isSingleLine(on)))
    return { ok: false };
  if (src !== null && (typeof src !== "string" || !isSingleLine(src)))
    return { ok: false };
  if (why !== null && (typeof why !== "string" || !isSingleLine(why)))
    return { ok: false };
  if (typeof updated !== "string" || !TIMESTAMP_PATTERN.test(updated))
    return { ok: false };
  return { ok: true, value: { title, body, on, src, why, updated } };
}

function isKind(value: unknown): value is EventKind {
  return (
    typeof value === "string" &&
    (EVENT_KINDS as readonly string[]).includes(value)
  );
}

function canonicalExpected(expected: ExpectedRevision): JsonObject {
  if (expected.kind === "revision")
    return { kind: "revision", value: expected.value };
  if (expected.kind === "after-event")
    return { kind: "after-event", eventId: expected.eventId };
  return { kind: "absent" };
}

function canonicalPayload(event: CollectionEvent): JsonObject {
  if (event.kind !== "put") return {};
  const payload = event.payload;
  return {
    title: payload.title,
    body: payload.body,
    on: payload.on,
    src: payload.src,
    why: payload.why,
    updated: payload.updated,
  };
}

/** 保存・hash の基準になる正規形（key 順を固定した object）。 */
export function canonicalCollectionEvent(
  event: CollectionEvent,
): Record<string, unknown> {
  return {
    version: event.version,
    eventId: event.eventId,
    destination: event.destination,
    policyHash: event.policyHash,
    sourceEntry: {
      machineId: event.sourceEntry.machineId,
      repoKey: event.sourceEntry.repoKey,
      localId: event.sourceEntry.localId,
    },
    targetSharedId: event.targetSharedId,
    sequence: event.sequence,
    previousEventId: event.previousEventId,
    expected: canonicalExpected(event.expected),
    kind: event.kind,
    payload: canonicalPayload(event),
    sourceCommit: event.sourceCommit,
  };
}

export function serializeCollectionEvent(event: CollectionEvent): string {
  return `${JSON.stringify(canonicalCollectionEvent(event))}\n`;
}

/** 同じ event ID で内容が違う受信を弾くための hash。 */
export function collectionEventHash(event: CollectionEvent): string {
  return createHash("sha256")
    .update(serializeCollectionEvent(event), "utf8")
    .digest("hex");
}

export function collectionEventBytes(event: CollectionEvent): number {
  return Buffer.byteLength(serializeCollectionEvent(event), "utf8");
}

export function parseCollectionEvent(
  input: unknown,
  options: EventParseOptions = {},
): EventParse {
  let raw: unknown = input;
  if (typeof input === "string") {
    // 生の入力バイトで先に上限を見る（空白で薄めた巨大入力を通さない）。
    if (Buffer.byteLength(input, "utf8") > EVENT_UTF8_MAX_BYTES)
      return fail("too-large");
    try {
      raw = JSON.parse(input);
    } catch {
      return fail("not-json");
    }
  }
  if (!isObject(raw)) return fail("not-object");
  if (hasUnknownKey(raw, EVENT_KEYS)) return fail("unknown-field");

  const version = raw["version"];
  if (version !== EVENT_VERSION) return fail("unknown-version");

  const eventId = raw["eventId"];
  if (typeof eventId !== "string" || !UUID_PATTERN.test(eventId))
    return fail("invalid-event-id");

  const destination = raw["destination"];
  if (
    typeof destination !== "string" ||
    !DESTINATION_ID_PATTERN.test(destination)
  )
    return fail("invalid-destination");

  const policyHash = raw["policyHash"];
  if (typeof policyHash !== "string" || !POLICY_HASH_PATTERN.test(policyHash))
    return fail("invalid-policy-hash");

  const sourceEntry = parseSourceEntry(raw["sourceEntry"]);
  if (!sourceEntry.ok) return fail("invalid-source-entry");

  const sequence = raw["sequence"];
  if (
    typeof sequence !== "number" ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  )
    return fail("invalid-sequence");

  const previous = raw["previousEventId"];
  if (previous === null) {
    if (sequence !== 1) return fail("invalid-previous");
  } else if (typeof previous !== "string" || !UUID_PATTERN.test(previous)) {
    return fail("invalid-previous");
  } else if (sequence === 1 || previous === eventId) {
    return fail("invalid-previous");
  }
  const previousEventId: string | null = previous === null ? null : previous;

  const target = raw["targetSharedId"];
  if (
    target !== null &&
    (typeof target !== "string" || !SHARED_ID_PATTERN.test(target))
  )
    return fail("invalid-target");
  const targetSharedId: string | null = target === null ? null : target;

  const expected = parseExpected(raw["expected"], eventId, previousEventId);
  if (expected === null) return fail("invalid-expected");

  const kind = raw["kind"];
  if (!isKind(kind)) return fail("invalid-kind");

  // 明示の共有対象を編集するときは revision か前件の採用を要求する
  // （absent は「新規作成」の意味に固定し、受信済み entry の上書きに使わせない）。
  if (targetSharedId !== null && expected.kind === "absent")
    return fail("invalid-expected");
  // restore は tombstone 自身の revision を明示させる。
  if (kind === "restore" && expected.kind !== "revision")
    return fail("invalid-expected");

  const sourceCommit = raw["sourceCommit"];
  if (
    typeof sourceCommit !== "string" ||
    !SOURCE_COMMIT_PATTERN.test(sourceCommit)
  )
    return fail("invalid-source-commit");

  const base = {
    version: EVENT_VERSION,
    eventId,
    destination,
    policyHash,
    sourceEntry: sourceEntry.value,
    targetSharedId,
    sequence,
    previousEventId,
    expected,
    sourceCommit,
  } as const;
  let event: CollectionEvent;
  if (kind === "put") {
    const payload = parsePutPayload(raw["payload"]);
    if (!payload.ok) return fail("invalid-payload");
    if (options.validateText !== undefined) {
      const checked = options.validateText(payload.value);
      if (!checked.ok) return fail("invalid-text");
    }
    event = { ...base, kind: "put", payload: payload.value };
  } else {
    const payload = raw["payload"];
    if (!isObject(payload) || Object.keys(payload).length !== 0)
      return fail("invalid-payload");
    event =
      kind === "withdraw"
        ? { ...base, kind: "withdraw", payload: {} }
        : { ...base, kind: "restore", payload: {} };
  }

  if (collectionEventBytes(event) > EVENT_UTF8_MAX_BYTES)
    return fail("too-large");
  return { ok: true, event };
}

// ---- receipt ------------------------------------------------------------------

export type ReceiptParseReason =
  | "not-json"
  | "not-object"
  | "unknown-outcome"
  | "unknown-field"
  | "invalid-event-id"
  | "invalid-shared-id"
  | "invalid-revision"
  | "invalid-expected"
  | "invalid-reason"
  | "missing-canonical-id"
  | "unexpected-canonical-id"
  | "invalid-missing-event";

export type ReceiptParse =
  | { ok: true; receipt: CollectionReceipt }
  | { ok: false; reason: ReceiptParseReason };

const REJECT_REASONS: readonly string[] = [
  "sequence-reuse",
  "missing-predecessor",
  "predecessor-failed",
  "merged-id",
  "cycle",
  "regression",
  "foreign-stream",
  "hash-mismatch",
  "unknown-origin",
  "invalid-event",
  "capacity-exceeded",
  "tombstone",
];

const receiptFail = (
  reason: ReceiptParseReason,
): { ok: false; reason: ReceiptParseReason } => ({ ok: false, reason });

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * 保存された receipt を未知入力から検証する。merged-id は canonical ID を
 * 必ず伴い、それ以外の rejected は canonicalId を持たない。
 */
export function parseCollectionReceipt(input: unknown): ReceiptParse {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch {
      return receiptFail("not-json");
    }
  }
  if (!isObject(raw)) return receiptFail("not-object");
  const outcome = raw["outcome"];
  const eventId = raw["eventId"];
  if (typeof eventId !== "string" || !UUID_PATTERN.test(eventId))
    return receiptFail("invalid-event-id");

  if (outcome === "accepted") {
    if (hasUnknownKey(raw, ["outcome", "eventId", "sharedId", "revision"]))
      return receiptFail("unknown-field");
    const sharedId = raw["sharedId"];
    const revision = raw["revision"];
    if (typeof sharedId !== "string" || !SHARED_ID_PATTERN.test(sharedId))
      return receiptFail("invalid-shared-id");
    if (!isRevision(revision)) return receiptFail("invalid-revision");
    return { ok: true, receipt: { outcome, eventId, sharedId, revision } };
  }

  if (outcome === "conflict") {
    if (
      hasUnknownKey(raw, ["outcome", "eventId", "expected", "currentRevision"])
    )
      return receiptFail("unknown-field");
    const expected = parseExpectedValue(raw["expected"]);
    if (expected === null) return receiptFail("invalid-expected");
    const currentRevision = raw["currentRevision"];
    if (!isRevision(currentRevision)) return receiptFail("invalid-revision");
    return {
      ok: true,
      receipt: { outcome, eventId, expected, currentRevision },
    };
  }

  if (outcome === "rejected") {
    if (hasUnknownKey(raw, ["outcome", "eventId", "reason", "canonicalId"]))
      return receiptFail("unknown-field");
    const reason = raw["reason"];
    if (typeof reason !== "string" || !REJECT_REASONS.includes(reason))
      return receiptFail("invalid-reason");
    const canonicalId = raw["canonicalId"];
    if (reason === "merged-id") {
      if (
        typeof canonicalId !== "string" ||
        !SHARED_ID_PATTERN.test(canonicalId)
      )
        return receiptFail("missing-canonical-id");
      return { ok: true, receipt: { outcome, eventId, reason, canonicalId } };
    }
    if (canonicalId !== undefined)
      return receiptFail("unexpected-canonical-id");
    return {
      ok: true,
      receipt: {
        outcome,
        eventId,
        reason: reason as RejectedReceiptReason,
      },
    };
  }

  if (outcome === "deferred") {
    if (hasUnknownKey(raw, ["outcome", "eventId", "missingEventId"]))
      return receiptFail("unknown-field");
    const missingEventId = raw["missingEventId"];
    if (
      typeof missingEventId !== "string" ||
      !UUID_PATTERN.test(missingEventId)
    )
      return receiptFail("invalid-missing-event");
    return { ok: true, receipt: { outcome, eventId, missingEventId } };
  }

  return receiptFail("unknown-outcome");
}
