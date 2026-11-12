// plan-6 T2: 共有 entry の宛先つき参照。注入の記録と、後続の CLI（J7a）が
// 「どの宛先の、どの正本 ID か」を同じ規則で扱うための小さな公開面。
//
// - ID だけでは足りない（ローカル ID と共有 ID は同じ形をしており、宛先をまたいで
//   同じ ID もありうる）。表示・編集・feedback の対象は {destinationId, id} の組で扱う。
// - alias は解決してから tombstone を検査する（読み取り側の順序と同じ）。
// - 独自の保存形式は持たない（catalog-format の alias/tombstone をそのまま使う）。
import { catalogTombstoneFor, resolveCatalogAlias } from "./catalog-format.ts";
import {
  DESTINATION_ID_PATTERN,
  SHARED_ID_PATTERN,
  type CatalogState,
} from "./types.ts";

export type EntryReference = { destinationId: string; id: string };

/** 記録・表示に使う正規形。`<destinationId>:<sharedId>`。 */
export function formatEntryReference(reference: EntryReference): string {
  return `${reference.destinationId}:${reference.id}`;
}

/** 参照の形だけを検査する（存在は catalog を照合する）。 */
export function isEntryReference(reference: EntryReference): boolean {
  return (
    DESTINATION_ID_PATTERN.test(reference.destinationId) &&
    SHARED_ID_PATTERN.test(reference.id)
  );
}

const REFERENCE_TEXT = /^([a-z][a-z0-9-]{0,31}):(L-[0-9a-f]{12})$/;

export function parseEntryReference(text: string): EntryReference | null {
  const match = REFERENCE_TEXT.exec(text);
  if (match === null) return null;
  const destinationId = match[1] ?? "";
  const id = match[2] ?? "";
  const reference = { destinationId, id };
  return isEntryReference(reference) ? reference : null;
}

export function isEntryReferenceText(text: string): boolean {
  return parseEntryReference(text) !== null;
}

export function sameEntryReference(
  left: EntryReference,
  right: EntryReference,
): boolean {
  return left.destinationId === right.destinationId && left.id === right.id;
}

export type EntryReferenceError =
  | "invalid-reference"
  | "alias-cycle"
  | "unknown-id";

export type EntryReferenceResolution =
  | {
      ok: true;
      /** alias を解決したあとの正本参照。 */
      reference: EntryReference;
      /** 入力が alias（canonical と違う）だったか。 */
      aliased: boolean;
      revision: number | null;
      tombstone: boolean;
    }
  | { ok: false; reason: EntryReferenceError };

/**
 * 参照を catalog の state へ照合する。alias 循環は不正 catalog として扱い、
 * tombstone は解決後の canonical ID で検査する（alias 経由で復活させない）。
 * 同じ ID が複数の宛先にある場合も、宛先が違えば別の参照として扱う。
 */
export function resolveEntryReference(input: {
  reference: EntryReference;
  state: CatalogState | null;
  revisions?: ReadonlyArray<{ sharedId: string; revision: number }>;
}): EntryReferenceResolution {
  if (!isEntryReference(input.reference))
    return { ok: false, reason: "invalid-reference" };
  if (input.state === null) {
    return {
      ok: true,
      reference: input.reference,
      aliased: false,
      revision: revisionOf(input.revisions, input.reference.id),
      tombstone: false,
    };
  }
  const canonical = resolveCatalogAlias(
    input.state.aliases,
    input.reference.id,
  );
  if (canonical === null) return { ok: false, reason: "alias-cycle" };
  if (!SHARED_ID_PATTERN.test(canonical))
    return { ok: false, reason: "alias-cycle" };
  const known =
    input.state.origins.some((origin) => origin.sharedId === canonical) ||
    input.state.aliases.some((alias) => alias.canonicalId === canonical) ||
    revisionOf(input.revisions, canonical) !== null;
  const tombstone =
    catalogTombstoneFor(input.state, input.reference.id) !== null;
  if (!known && !tombstone) return { ok: false, reason: "unknown-id" };
  return {
    ok: true,
    reference: { destinationId: input.reference.destinationId, id: canonical },
    aliased: canonical !== input.reference.id,
    revision: revisionOf(input.revisions, canonical),
    tombstone,
  };
}

function revisionOf(
  revisions: ReadonlyArray<{ sharedId: string; revision: number }> | undefined,
  sharedId: string,
): number | null {
  if (revisions === undefined) return null;
  const found = revisions.find((item) => item.sharedId === sharedId);
  return found === undefined ? null : found.revision;
}
