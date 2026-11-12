// plan-4 T2: 明示 merge の計画（純粋関数）。
//
// 通常の見出し一致では merge しない。人が明示した 1 組だけを対象にし、統合元と統合先の
// 両方の revision を要求する。所属（sourceRepo）をまたぐ統合と、撤回済みの項目を含む
// 統合は拒否する。統合元の ID は aliases に残し、統合先の revision を 1 増やす。
//
// 公開は collector と同じ 1 commit で行う（この層は commit しない）。
import { resolveCatalogAlias, type CatalogEntry } from "./catalog-format.ts";
import { parseCanonicalRepo } from "./origin.ts";
import {
  SHARED_ID_PATTERN,
  type CatalogState,
  type EntryRef,
} from "./types.ts";

export type CatalogMergeRequest = {
  /** この catalog の宛先。別宛先の ID を指定した merge は拒否する。 */
  destinationId: string;
  state: CatalogState;
  entries: readonly CatalogEntry[];
  source: EntryRef;
  target: EntryRef;
  /** 統合元・統合先の両方に、現在の正本 revision を要求する。 */
  expectedSourceRevision: number;
  expectedTargetRevision: number;
};

export type MergeRejectReason =
  | "invalid-id"
  | "same-entry"
  | "foreign-destination"
  | "missing-entry"
  | "tombstoned"
  | "already-aliased"
  | "alias-loop"
  | "repo-mismatch"
  | "stale-revision";

export type CatalogMergePlan =
  | {
      ok: true;
      state: CatalogState;
      entries: readonly CatalogEntry[];
      aliasId: string;
      canonicalId: string;
      canonicalRevision: number;
    }
  | { ok: false; reason: MergeRejectReason; detail: string };

const sortedEntries = (entries: Iterable<CatalogEntry>): CatalogEntry[] =>
  [...entries].sort((left, right) =>
    left.sharedId < right.sharedId
      ? -1
      : left.sharedId > right.sharedId
        ? 1
        : 0,
  );

/** alias を足した後も閉路にならないことを、canonical 側から確認する。 */
function createsAliasLoop(
  state: CatalogState,
  aliasId: string,
  canonicalId: string,
): boolean {
  const aliases = [...state.aliases, { aliasId, canonicalId }];
  const visited = new Set<string>();
  let current = canonicalId;
  for (;;) {
    if (current === aliasId) return true;
    if (visited.has(current)) return true;
    visited.add(current);
    const next = aliases.find((alias) => alias.aliasId === current);
    if (next === undefined) return false;
    current = next.canonicalId;
  }
}

function revisionIsExact(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

export function planCatalogMerge(
  request: CatalogMergeRequest,
): CatalogMergePlan {
  const { source, target, destinationId } = request;
  if (!SHARED_ID_PATTERN.test(source.id) || !SHARED_ID_PATTERN.test(target.id))
    return { ok: false, reason: "invalid-id", detail: "shared-id" };
  if (source.id === target.id)
    return { ok: false, reason: "same-entry", detail: source.id };
  if (
    source.destinationId !== destinationId ||
    target.destinationId !== destinationId
  )
    return {
      ok: false,
      reason: "foreign-destination",
      detail: `${source.destinationId}/${target.destinationId}`,
    };
  if (
    !revisionIsExact(request.expectedSourceRevision) ||
    !revisionIsExact(request.expectedTargetRevision)
  )
    return { ok: false, reason: "stale-revision", detail: "invalid-revision" };

  const resolvedSource = resolveCatalogAlias(request.state.aliases, source.id);
  const resolvedTarget = resolveCatalogAlias(request.state.aliases, target.id);
  if (resolvedSource === null || resolvedTarget === null)
    // alias の連鎖が壊れた catalog は統合の材料にしない。
    return { ok: false, reason: "alias-loop", detail: source.id };
  if (resolvedSource !== source.id || resolvedTarget !== target.id)
    // 既に統合済みの ID を再度の統合元・統合先にしない（alias を積み重ねない）。
    return { ok: false, reason: "already-aliased", detail: source.id };

  const tombstoned = request.state.tombstones.find(
    (tombstone) =>
      tombstone.sharedId === source.id || tombstone.sharedId === target.id,
  );
  if (tombstoned !== undefined)
    return { ok: false, reason: "tombstoned", detail: tombstoned.sharedId };

  const entries = new Map<string, CatalogEntry>();
  for (const entry of request.entries) entries.set(entry.sharedId, entry);
  const sourceEntry = entries.get(source.id);
  const targetEntry = entries.get(target.id);
  if (sourceEntry === undefined)
    return { ok: false, reason: "missing-entry", detail: source.id };
  if (targetEntry === undefined)
    return { ok: false, reason: "missing-entry", detail: target.id };

  if (
    sourceEntry.revision !== request.expectedSourceRevision ||
    targetEntry.revision !== request.expectedTargetRevision
  )
    return {
      ok: false,
      reason: "stale-revision",
      detail: `${sourceEntry.revision}/${targetEntry.revision}`,
    };

  const sourceRepo = parseCanonicalRepo(sourceEntry.sourceRepo);
  const targetRepo = parseCanonicalRepo(targetEntry.sourceRepo);
  if (
    !sourceRepo.ok ||
    !targetRepo.ok ||
    sourceRepo.value.canonical !== targetRepo.value.canonical
  )
    // 所属（sourceRepo）をまたぐ統合は拒否する。別の学びを同じ ID にまとめない。
    return { ok: false, reason: "repo-mismatch", detail: source.id };

  if (createsAliasLoop(request.state, source.id, target.id))
    return { ok: false, reason: "alias-loop", detail: source.id };

  entries.delete(source.id);
  const canonicalRevision = targetEntry.revision + 1;
  entries.set(target.id, { ...targetEntry, revision: canonicalRevision });

  return {
    ok: true,
    state: {
      version: request.state.version,
      origins: [...request.state.origins],
      aliases: [
        ...request.state.aliases,
        { aliasId: source.id, canonicalId: target.id },
      ],
      tombstones: [...request.state.tombstones],
      processedEvents: [...request.state.processedEvents],
    },
    entries: sortedEntries(entries.values()),
    aliasId: source.id,
    canonicalId: target.id,
    canonicalRevision,
  };
}
