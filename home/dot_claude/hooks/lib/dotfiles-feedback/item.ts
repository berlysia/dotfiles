import { sanitize } from "../redact-secrets.ts";
import { containsKeyLike } from "../key-like.ts";
import { stripInvisible } from "../invisible-chars.ts";
import {
  FEEDBACK_AGENTS,
  FEEDBACK_KINDS,
  FEEDBACK_ENVELOPE_VERSION,
  FIELD_LIMITS,
  LOCAL_ID_PATTERN,
  SCHEMA_VERSION,
  VM_ID_PATTERN,
  UTC_TIMESTAMP_PATTERN,
  LOCAL_ID_RANDOM_BYTES,
} from "./constants.ts";
import type { FeedbackDeps, FeedbackDestinationStamp } from "./deps.ts";
import {
  DESTINATION_ID_PATTERN,
  POLICY_HASH_PATTERN,
} from "../agent-collection/types.ts";
import { parseCanonicalRepo } from "../agent-collection/origin.ts";

export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export type FeedbackAgent = (typeof FEEDBACK_AGENTS)[number];
export type FeedbackItemV1 = {
  schemaVersion: 1;
  id: string;
  createdAt: string;
  title: string;
  target: string;
  kind: FeedbackKind;
  body: string;
  source: {
    agent: FeedbackAgent;
    reportedAgent?: FeedbackAgent;
    repoKey: string | null;
    host: string;
    vm: boolean;
  };
};
export type NormalizedField =
  | { ok: true; value: string; redacted: boolean }
  | { ok: false; reason: string };
export type ItemResult =
  | { kind: "ok"; item: FeedbackItemV1 }
  | { kind: "invalid"; reason: string };

export function normalizeField(
  raw: string,
  field: keyof typeof FIELD_LIMITS,
): NormalizedField {
  let value = raw;
  let redacted = false;
  // 除去で隣り合った結合文字や秘密の断片も、同じ順の検査で収束させる。
  for (;;) {
    const normalized = value.normalize("NFKC");
    if (field !== "body" && /[\r\n]/.test(normalized))
      return { ok: false, reason: `${field}: newline` };
    const visible = stripInvisible(normalized, {
      keepNewlines: field === "body",
    });
    let sanitized: ReturnType<typeof sanitize>;
    try {
      sanitized = sanitize(visible);
    } catch {
      return { ok: false, reason: `${field}: sanitize` };
    }
    redacted ||= sanitized.hits > 0;
    if (sanitized.text === value) break;
    value = sanitized.text;
  }
  if (containsKeyLike(value))
    return { ok: false, reason: `${field}: key-like` };
  const length =
    field === "body" ? Buffer.byteLength(value, "utf8") : value.length;
  if (length === 0 || length > FIELD_LIMITS[field])
    return { ok: false, reason: `${field}: length` };
  return { ok: true, value, redacted };
}

export function isFeedbackId(id: string): boolean {
  return LOCAL_ID_PATTERN.test(id) || VM_ID_PATTERN.test(id);
}

export function validateItem(input: object | null): ItemResult {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { kind: "invalid", reason: "shape" };
  const item = input as Partial<FeedbackItemV1>;
  if (
    item.schemaVersion !== 1 ||
    Object.keys(item).some(
      (key) =>
        ![
          "schemaVersion",
          "id",
          "createdAt",
          "title",
          "target",
          "kind",
          "body",
          "source",
        ].includes(key),
    )
  )
    return { kind: "invalid", reason: "schema" };
  if (typeof item.id !== "string" || !isFeedbackId(item.id))
    return { kind: "invalid", reason: "id" };
  if (
    typeof item.createdAt !== "string" ||
    !UTC_TIMESTAMP_PATTERN.test(item.createdAt)
  )
    return { kind: "invalid", reason: "createdAt" };
  const timestamp = new Date(item.createdAt);
  if (
    !Number.isFinite(timestamp.getTime()) ||
    timestamp.toISOString().replace(".000Z", "Z") !== item.createdAt
  )
    return { kind: "invalid", reason: "createdAt" };
  if (!FEEDBACK_KINDS.includes(item.kind as FeedbackKind))
    return { kind: "invalid", reason: "kind" };
  const source = item.source;
  if (
    !source ||
    typeof source !== "object" ||
    Array.isArray(source) ||
    Object.keys(source).some(
      (key) =>
        !["agent", "reportedAgent", "repoKey", "host", "vm"].includes(key),
    )
  )
    return { kind: "invalid", reason: "source" };
  if (
    !FEEDBACK_AGENTS.includes(source.agent) ||
    ("reportedAgent" in source &&
      !FEEDBACK_AGENTS.includes(source.reportedAgent as FeedbackAgent)) ||
    typeof source.vm !== "boolean" ||
    VM_ID_PATTERN.test(item.id) !== source.vm
  )
    return { kind: "invalid", reason: "source" };
  if (source.repoKey !== null && typeof source.repoKey !== "string")
    return { kind: "invalid", reason: "repoKey" };
  for (const [field, value] of [
    ["title", item.title],
    ["target", item.target],
    ["body", item.body],
    ["host", source.host],
    ...(source.repoKey === null ? [] : [["repoKey", source.repoKey]]),
  ] as const) {
    if (typeof value !== "string")
      return { kind: "invalid", reason: `${field}: type` };
    const normalized = normalizeField(
      value,
      field as keyof typeof FIELD_LIMITS,
    );
    if (normalized.ok && normalized.value !== value)
      return { kind: "invalid", reason: "not-normalized" };
    if (!normalized.ok) return { kind: "invalid", reason: normalized.reason };
  }
  return { kind: "ok", item: item as FeedbackItemV1 };
}

export function parseItem(json: string): ItemResult | { kind: "newer" } {
  try {
    const value = JSON.parse(json) as Partial<FeedbackItemV1> | null;
    if (
      value &&
      Number.isInteger(value.schemaVersion) &&
      typeof value.schemaVersion === "number" &&
      value.schemaVersion > 1
    )
      return { kind: "newer" };
    return validateItem(value);
  } catch {
    return { kind: "invalid", reason: "json" };
  }
}

export function newLocalId(
  now: Date,
  randomBytes: FeedbackDeps["randomBytes"],
): string {
  const timestamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${timestamp}-${Buffer.from(randomBytes(LOCAL_ID_RANDOM_BYTES)).toString("hex")}`;
}

// ---- plan-5 T1: 宛先つきの保存形式 ------------------------------------------
// 封筒は「どこへ送るつもりの item か」を固定する。本文（v1 の item）は変えないので、
// 封筒を知らない読み手には中身がそのまま item に見える形にはせず、明示的に開く。
// 宛先が決まっていない item は封筒に包まない（未解決のまま送信対象にしない）。

export type FeedbackEnvelopeV1 = {
  envelopeVersion: typeof FEEDBACK_ENVELOPE_VERSION;
  destination: FeedbackDestinationStamp;
  item: FeedbackItemV1;
};

const ENVELOPE_KEYS = ["envelopeVersion", "destination", "item"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 宛先の同一性。id はパス片になるので狭く、policyHash は route の同一性として完全一致で見る。 */
export function isDestinationStamp(
  value: unknown,
): value is FeedbackDestinationStamp {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((key) => key !== "id" && key !== "policyHash"))
    return false;
  const { id, policyHash } = value;
  return (
    typeof id === "string" &&
    DESTINATION_ID_PATTERN.test(id) &&
    typeof policyHash === "string" &&
    POLICY_HASH_PATTERN.test(policyHash)
  );
}

/**
 * 保存された 1 件の読み取り結果。
 * old は裸の v1 item（宛先を持たない）、envelope は宛先つき、newer は未知の版。
 */
export type StoredFeedback =
  | { kind: "item"; item: FeedbackItemV1 }
  | {
      kind: "envelope";
      destination: FeedbackDestinationStamp;
      item: FeedbackItemV1;
    }
  | { kind: "newer"; version: number }
  | { kind: "invalid"; reason: string };

/**
 * 宛先が決まっているときだけ封筒にする。legacy の書き出しは従来と同じ裸の item。
 * 宛先の形が違えば書かない（不正な宛先を個人宛のつもりの保存に読み替えない）。
 */
export function serializeStored(
  item: FeedbackItemV1,
  destination: FeedbackDestinationStamp | null,
): string {
  if (destination === null) return JSON.stringify(item);
  if (!isDestinationStamp(destination))
    throw new Error("dotfiles-feedback: invalid destination");
  const envelope: FeedbackEnvelopeV1 = {
    envelopeVersion: FEEDBACK_ENVELOPE_VERSION,
    destination,
    item,
  };
  return JSON.stringify(envelope);
}

export function parseStoredFeedback(json: string): StoredFeedback {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { kind: "invalid", reason: "json" };
  }
  if (!isRecord(value)) return { kind: "invalid", reason: "shape" };
  if ("envelopeVersion" in value) {
    const version = value["envelopeVersion"];
    if (
      typeof version === "number" &&
      Number.isInteger(version) &&
      version > FEEDBACK_ENVELOPE_VERSION
    )
      return { kind: "newer", version };
    if (version !== FEEDBACK_ENVELOPE_VERSION)
      return { kind: "invalid", reason: "envelope" };
    if (Object.keys(value).some((key) => !ENVELOPE_KEYS.includes(key as never)))
      return { kind: "invalid", reason: "envelope" };
    const destination = value["destination"];
    if (!isDestinationStamp(destination))
      return { kind: "invalid", reason: "destination" };
    const inner = value["item"];
    if (!isRecord(inner)) return { kind: "invalid", reason: "item" };
    const validated = validateItem(inner);
    return validated.kind === "ok"
      ? { kind: "envelope", destination, item: validated.item }
      : validated;
  }
  const schemaVersion = value["schemaVersion"];
  if (
    typeof schemaVersion === "number" &&
    Number.isInteger(schemaVersion) &&
    schemaVersion > SCHEMA_VERSION
  )
    return { kind: "newer", version: schemaVersion };
  const legacy = validateItem(value);
  return legacy.kind === "ok" ? { kind: "item", item: legacy.item } : legacy;
}

/** 保存形式から版を取り出す。取れない（壊れた）ものは null。 */
export function storedVersion(stored: StoredFeedback): number | null {
  if (stored.kind === "item") return stored.item.schemaVersion;
  if (stored.kind === "envelope") return stored.item.schemaVersion;
  if (stored.kind === "newer") return stored.version;
  return null;
}

/**
 * 由来の repoKey から宛先を決められるか。null だけでなく、正規形でない値も
 * 「復元できない」として扱う（cwd や組み込み personal で補わない）。
 */
export function hasSourceRepoKey(item: FeedbackItemV1): boolean {
  const repoKey = item.source.repoKey;
  if (repoKey === null) return false;
  return parseCanonicalRepo(repoKey).ok;
}

/** 同じ item か。移送の再実行で、別の中身を同じ id と取り違えないために使う。 */
export function sameFeedbackItem(
  left: FeedbackItemV1,
  right: FeedbackItemV1,
): boolean {
  return (
    left.id === right.id &&
    left.createdAt === right.createdAt &&
    left.title === right.title &&
    left.target === right.target &&
    left.kind === right.kind &&
    left.body === right.body &&
    left.source.agent === right.source.agent &&
    left.source.reportedAgent === right.source.reportedAgent &&
    left.source.repoKey === right.source.repoKey &&
    left.source.host === right.source.host &&
    left.source.vm === right.source.vm
  );
}
