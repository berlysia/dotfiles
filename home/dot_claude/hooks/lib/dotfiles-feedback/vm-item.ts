import { createHash } from "node:crypto";
import {
  FEEDBACK_AGENTS,
  FEEDBACK_ENVELOPE_VERSION,
  MACHINE_NAME_PATTERN,
  MAX_VM_FILE_BYTES,
  SCHEMA_VERSION,
} from "./constants.ts";
import {
  isDestinationStamp,
  normalizeField,
  validateItem,
  type FeedbackAgent,
  type FeedbackItemV1,
} from "./item.ts";
import type { FeedbackDestinationStamp } from "./deps.ts";

export type VmRewrite =
  | { kind: "ok"; item: FeedbackItemV1 }
  | { kind: "invalid" }
  | { kind: "unsupported-version" };

// VM は宛先を名乗れるが、ホストはそれを信用しない。名乗りは判断の材料でしかなく、
// 実際の宛先はホスト側の設定と元 repo で決め直す（plan-5 T1）。
export type VmSubmission =
  | { kind: "ok"; item: FeedbackItemV1; claim: FeedbackDestinationStamp | null }
  | { kind: "invalid" }
  // item の版が新しい。CLI を更新すれば読める（failed/unsupported-version で保存する）。
  | { kind: "unsupported-version" }
  // 封筒の版が新しい。中身が v1 でも通常の v1 として扱わない（held に残す）。
  | { kind: "unsupported-envelope"; version: number };

const ITEM_KEYS = [
  "schemaVersion",
  "id",
  "createdAt",
  "title",
  "target",
  "kind",
  "body",
  "source",
];
const SOURCE_KEYS = ["agent", "reportedAgent", "repoKey", "host", "vm"];
// 封筒の形はホストの保存形式と同じ。名乗りだけを別に読み、本文は従来どおり検査する。
const ENVELOPE_KEYS = ["envelopeVersion", "destination", "item"];

export const isMachineName = (name: string): boolean =>
  MACHINE_NAME_PATTERN.test(name);

// 同じ machine の同じ中身は同じ id になる。取り込みのやり直しと --retry の突き合わせに使う。
export function vmItemId(machine: string, bytes: Uint8Array): string {
  const hash = createHash("sha256")
    .update(machine)
    .update(Uint8Array.of(0))
    .update(bytes)
    .digest("hex");
  return `vm-${hash.slice(0, 24)}`;
}

// BOM を落とさず、不正なバイト列で失敗する。落とすと JSON として読める別のバイト列と区別できなくなる。
export function decodeVmBytes(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type VmPayload =
  | {
      kind: "payload";
      record: Record<string, unknown>;
      claim: FeedbackDestinationStamp | null;
    }
  | { kind: "invalid" }
  | { kind: "unsupported-version" }
  | { kind: "unsupported-envelope"; version: number };

// VM が置いた 1 ファイルを「本文（v1 item）」と「宛先の名乗り」に分ける。
// 未知の封筒の版は unsupported-version、形の違う封筒は invalid（どちらも通常の個人データにしない）。
function parseVmPayload(parsed: Record<string, unknown>): VmPayload {
  if (!("envelopeVersion" in parsed))
    return { kind: "payload", record: parsed, claim: null };
  const version = parsed["envelopeVersion"];
  if (
    typeof version === "number" &&
    Number.isInteger(version) &&
    version > FEEDBACK_ENVELOPE_VERSION
  )
    return { kind: "unsupported-envelope", version };
  if (version !== FEEDBACK_ENVELOPE_VERSION) return { kind: "invalid" };
  if (Object.keys(parsed).some((key) => !ENVELOPE_KEYS.includes(key)))
    return { kind: "invalid" };
  const destination = parsed["destination"];
  if (!isDestinationStamp(destination)) return { kind: "invalid" };
  const inner = parsed["item"];
  if (!isRecord(inner)) return { kind: "invalid" };
  return { kind: "payload", record: inner, claim: destination };
}

// 未知の封筒の版だけを読む。中身が v1 でも「通常の v1」として取り込まないための判定。
export function readVmEnvelopeVersion(bytes: Uint8Array): number | null {
  try {
    if (bytes.length > MAX_VM_FILE_BYTES) return null;
    const text = decodeVmBytes(bytes);
    if (text === null) return null;
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return null;
    const version = parsed["envelopeVersion"];
    return typeof version === "number" &&
      Number.isInteger(version) &&
      version > FEEDBACK_ENVELOPE_VERSION
      ? version
      : null;
  } catch {
    return null;
  }
}

// VM が名乗った宛先だけを読む。ホストはこの値を採用せず、設定で決め直す。
export function readVmClaim(
  bytes: Uint8Array,
): FeedbackDestinationStamp | null {
  try {
    if (bytes.length > MAX_VM_FILE_BYTES) return null;
    const text = decodeVmBytes(bytes);
    if (text === null) return null;
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return null;
    const payload = parseVmPayload(parsed);
    return payload.kind === "payload" ? payload.claim : null;
  } catch {
    return null;
  }
}

// VM が書いた件を敵対的な入力として検査し直し、ホストが決める値で書き直す。例外は投げない。
export function rewriteVmSubmission(
  bytes: Uint8Array,
  machine: string,
  now: Date,
): VmSubmission {
  try {
    if (bytes.length > MAX_VM_FILE_BYTES || !isMachineName(machine))
      return { kind: "invalid" };
    const text = decodeVmBytes(bytes);
    if (text === null) return { kind: "invalid" };
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { kind: "invalid" };
    const payload = parseVmPayload(parsed);
    if (payload.kind !== "payload") return payload;
    const record = payload.record;
    const version = record["schemaVersion"];
    if (
      typeof version === "number" &&
      Number.isInteger(version) &&
      version > SCHEMA_VERSION
    )
      return { kind: "unsupported-version" };
    const source = record["source"];
    if (
      version !== SCHEMA_VERSION ||
      Object.keys(record).some((key) => !ITEM_KEYS.includes(key)) ||
      !isRecord(source) ||
      Object.keys(source).some((key) => !SOURCE_KEYS.includes(key))
    )
      return { kind: "invalid" };
    const reported = source["agent"];
    const reportedAgent = FEEDBACK_AGENTS.includes(reported as FeedbackAgent)
      ? (reported as FeedbackAgent)
      : undefined;
    const repoKey = source["repoKey"];
    const normalizedKey =
      typeof repoKey === "string" ? normalizeField(repoKey, "repoKey") : null;
    const candidate = {
      schemaVersion: SCHEMA_VERSION,
      id: vmItemId(machine, bytes),
      createdAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
      title: record["title"],
      target: record["target"],
      kind: record["kind"],
      body: record["body"],
      source: {
        agent: "unknown",
        ...(reportedAgent === undefined ? {} : { reportedAgent }),
        repoKey:
          normalizedKey?.ok && normalizedKey.value === repoKey
            ? normalizedKey.value
            : null,
        host: machine,
        vm: true,
      },
    };
    const validated = validateItem(candidate);
    return validated.kind === "ok"
      ? { kind: "ok", item: validated.item, claim: payload.claim }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

export function rewriteVmItem(
  bytes: Uint8Array,
  machine: string,
  now: Date,
): VmRewrite {
  const submission = rewriteVmSubmission(bytes, machine, now);
  if (submission.kind === "ok") return { kind: "ok", item: submission.item };
  // 未知の封筒の版も、呼び出し側（既存の flush/retry）には「読めない新しい版」として見せる。
  return submission.kind === "unsupported-envelope"
    ? { kind: "unsupported-version" }
    : submission;
}
