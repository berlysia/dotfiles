// remote tree の検証。git-transport が mode/type/サイズ/パスを汎用に弾いた後、
// この層が branch ごとの配置（learnings/entries・state・receipts・events）と
// 文書の形式を検証し、J1 の CatalogSnapshot へ組み立てる。
//
// parseCatalogSnapshot は形と entry パスの対応だけを見る。state・receipts・
// entries の相互対応（alias/tombstone/origin/processed event）は J3 が
// validateCatalogConsistency で追加検査し、崩れていれば世代全体を拒否する。
import {
  parseCatalogSnapshot,
  resolveCatalogAlias,
  type CatalogEntry,
  type CatalogSnapshot,
  type CatalogSnapshotError,
} from "./catalog-format.ts";
import {
  collectionEventHash,
  parseCollectionEvent,
  parseCollectionReceipt,
  type EventParseReason,
} from "./events.ts";
import {
  LEARNINGS_CATALOG_STATE_PATH,
  learningsCatalogEntryPath,
  learningsCatalogReceiptPath,
  learningsInboxBranch,
  learningsInboxEventPath,
} from "./paths.ts";
import {
  SHARED_ID_PATTERN,
  UUID_PATTERN,
  type CatalogState,
  type CollectionEvent,
  type RemoteTreeRecord,
} from "./types.ts";

const ENTRY_PATH = /^learnings\/entries\/(L-[0-9a-f]{12})\.md$/;
const RECEIPT_PATH = /^learnings\/receipts\/([0-9a-f-]{36})\.json$/;
const INBOX_PATH =
  /^learnings\/events\/([0-9a-f-]{36})\/([0-9a-f-]{36})\.json$/;

const decoder = new TextDecoder("utf-8", { fatal: true });

function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export type CatalogTreeError =
  | { kind: "unexpected-path"; path: string }
  | { kind: "duplicate-path"; path: string }
  | { kind: "invalid-mode"; path: string }
  | { kind: "invalid-utf8"; path: string }
  | { kind: "receipt-mismatch"; path: string }
  | { kind: "missing-state" }
  | { kind: "snapshot"; reason: CatalogSnapshotError; detail: string }
  | { kind: "inconsistent"; reason: CatalogConsistencyReason; detail: string };

export type CatalogTreeParse =
  | { ok: true; snapshot: CatalogSnapshot }
  | { ok: false; error: CatalogTreeError };

export type CatalogConsistencyReason =
  | "alias-entry-collision"
  | "alias-target-missing"
  | "tombstone-alias-collision"
  | "origin-unknown-id"
  | "receipt-duplicate"
  | "receipt-not-processed"
  | "processed-without-receipt"
  | "accepted-unknown-id"
  | "accepted-revision-ahead"
  | "origin-repo-mismatch"
  | "tombstone-newer-than-entry"
  | "tombstone-event-unknown";

export type CatalogConsistency =
  | { ok: true }
  | { ok: false; reason: CatalogConsistencyReason; detail: string };

/**
 * state・receipts・entries の相互対応を検査する。形が正しくても、この対応が
 * 崩れている catalog は 1 世代として公開しない。
 */
export function validateCatalogConsistency(
  snapshot: CatalogSnapshot,
): CatalogConsistency {
  const state: CatalogState = snapshot.state;
  const entries = new Map<string, CatalogEntry>();
  for (const entry of snapshot.entries) entries.set(entry.sharedId, entry);
  const aliasIds = new Set(state.aliases.map((alias) => alias.aliasId));
  const tombstoneIds = new Set(
    state.tombstones.map((tombstone) => tombstone.sharedId),
  );

  for (const alias of state.aliases) {
    if (entries.has(alias.aliasId))
      return {
        ok: false,
        reason: "alias-entry-collision",
        detail: alias.aliasId,
      };
    const canonical = resolveCatalogAlias(state.aliases, alias.canonicalId);
    if (canonical === null)
      return {
        ok: false,
        reason: "alias-target-missing",
        detail: alias.aliasId,
      };
    if (!entries.has(canonical) && !tombstoneIds.has(canonical))
      return {
        ok: false,
        reason: "alias-target-missing",
        detail: alias.aliasId,
      };
  }

  for (const tombstone of state.tombstones) {
    if (aliasIds.has(tombstone.sharedId))
      return {
        ok: false,
        reason: "tombstone-alias-collision",
        detail: tombstone.sharedId,
      };
  }

  const processed = new Map(
    state.processedEvents.map((event) => [event.eventId, event.hash]),
  );

  for (const origin of state.origins) {
    const id = origin.sharedId;
    const canonical = resolveCatalogAlias(state.aliases, id);
    const entry = canonical === null ? undefined : entries.get(canonical);
    // origin の repoKey は同じ source の canonical entry と一致しなければならない
    // （別 repo の学びを同じ共有 ID の由来として扱わない）。
    if (entry !== undefined && entry.sourceRepo !== origin.repoKey)
      return { ok: false, reason: "origin-repo-mismatch", detail: id };
    if (!entries.has(id) && !aliasIds.has(id) && !tombstoneIds.has(id))
      return { ok: false, reason: "origin-unknown-id", detail: id };
  }

  for (const tombstone of state.tombstones) {
    const entry = entries.get(tombstone.sharedId);
    // 撤回 revision より古い本文を現在の正本として公開しない。
    if (entry !== undefined && entry.revision < tombstone.revision)
      return {
        ok: false,
        reason: "tombstone-newer-than-entry",
        detail: tombstone.sharedId,
      };
    // 撤回 event は処理済みでなければならない。receipt は alias 経由でも
    // 対応が取れていればよく、統合後の履歴を拒否しない。
    if (!processed.has(tombstone.eventId))
      return {
        ok: false,
        reason: "tombstone-event-unknown",
        detail: tombstone.eventId,
      };
  }
  const receiptIds = new Set<string>();
  for (const receipt of snapshot.receipts) {
    if (receiptIds.has(receipt.eventId))
      return {
        ok: false,
        reason: "receipt-duplicate",
        detail: receipt.eventId,
      };
    receiptIds.add(receipt.eventId);
    if (!processed.has(receipt.eventId))
      return {
        ok: false,
        reason: "receipt-not-processed",
        detail: receipt.eventId,
      };
    if (receipt.outcome === "accepted") {
      const canonical = resolveCatalogAlias(state.aliases, receipt.sharedId);
      if (canonical === null)
        return {
          ok: false,
          reason: "accepted-unknown-id",
          detail: receipt.sharedId,
        };
      const entry = entries.get(canonical);
      if (entry === undefined && !tombstoneIds.has(canonical))
        return {
          ok: false,
          reason: "accepted-unknown-id",
          detail: receipt.sharedId,
        };
      // An alias keeps the source entry's historical revision. Its revision
      // counter is independent of the canonical target's counter after merge.
      if (
        entry !== undefined &&
        canonical === receipt.sharedId &&
        entry.revision < receipt.revision
      )
        return {
          ok: false,
          reason: "accepted-revision-ahead",
          detail: receipt.sharedId,
        };
    }
  }
  for (const eventId of processed.keys()) {
    if (!receiptIds.has(eventId))
      return {
        ok: false,
        reason: "processed-without-receipt",
        detail: eventId,
      };
  }
  return { ok: true };
}

export type CatalogTreeInput = {
  destinationId: string;
  ref: string;
  tip: string;
  records: readonly RemoteTreeRecord[];
};

/**
 * catalog branch の tree を検証して 1 世代の aggregate にする。許可外のパス、
 * テキストでない blob、形式の違う文書は 1 件でも拒否する（部分採用しない）。
 */
export function parseCatalogTree(input: CatalogTreeInput): CatalogTreeParse {
  const paths = new Set<string>();
  const entryDocuments: { path: string; markdown: string }[] = [];
  const receiptJsons: unknown[] = [];
  let stateJson: unknown;

  for (const record of [...input.records].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )) {
    if (record.mode !== "100644" && record.mode !== "100755")
      return { ok: false, error: { kind: "invalid-mode", path: record.path } };
    if (paths.has(record.path))
      return {
        ok: false,
        error: { kind: "duplicate-path", path: record.path },
      };
    paths.add(record.path);
    const text = decode(record.bytes);
    if (text === null)
      return { ok: false, error: { kind: "invalid-utf8", path: record.path } };

    if (record.path === LEARNINGS_CATALOG_STATE_PATH) {
      stateJson = text;
      continue;
    }
    const entry = ENTRY_PATH.exec(record.path);
    if (entry !== null) {
      const sharedId = entry[1] ?? "";
      if (!SHARED_ID_PATTERN.test(sharedId))
        return {
          ok: false,
          error: { kind: "unexpected-path", path: record.path },
        };
      const expected = learningsCatalogEntryPath(sharedId);
      if (!expected.ok || expected.path !== record.path)
        return {
          ok: false,
          error: { kind: "unexpected-path", path: record.path },
        };
      entryDocuments.push({ path: record.path, markdown: text });
      continue;
    }
    const receipt = RECEIPT_PATH.exec(record.path);
    if (receipt !== null) {
      const eventId = receipt[1] ?? "";
      if (!UUID_PATTERN.test(eventId))
        return {
          ok: false,
          error: { kind: "unexpected-path", path: record.path },
        };
      const expected = learningsCatalogReceiptPath(eventId);
      if (!expected.ok || expected.path !== record.path)
        return {
          ok: false,
          error: { kind: "unexpected-path", path: record.path },
        };
      // ファイル名の eventId と payload の eventId が違う receipt は受理しない
      // （別 event の receipt を同じ ID として読ませない）。
      const parsedReceipt = parseCollectionReceipt(text);
      if (parsedReceipt.ok && parsedReceipt.receipt.eventId !== eventId)
        return {
          ok: false,
          error: { kind: "receipt-mismatch", path: record.path },
        };
      receiptJsons.push(text);
      continue;
    }
    return { ok: false, error: { kind: "unexpected-path", path: record.path } };
  }

  if (stateJson === undefined)
    return { ok: false, error: { kind: "missing-state" } };

  const snapshot = parseCatalogSnapshot({
    destinationId: input.destinationId,
    ref: input.ref,
    tip: input.tip,
    entryDocuments,
    stateJson,
    receiptJsons,
  });
  if (!snapshot.ok)
    return {
      ok: false,
      error: {
        kind: "snapshot",
        reason: snapshot.reason,
        detail: snapshot.detail,
      },
    };

  const consistency = validateCatalogConsistency(snapshot.value);
  if (!consistency.ok)
    return { ok: false, error: { kind: "inconsistent", ...consistency } };
  return { ok: true, snapshot: snapshot.value };
}

export type InboxTreeError =
  | { kind: "ref-mismatch"; ref: string }
  | { kind: "unexpected-path"; path: string }
  | { kind: "invalid-utf8"; path: string }
  | { kind: "invalid-event"; path: string; reason: EventParseReason }
  | { kind: "duplicate-event"; eventId: string }
  | { kind: "destination-mismatch"; path: string }
  | { kind: "machine-mismatch"; path: string }
  | { kind: "event-id-mismatch"; path: string };

export type InboxEventRecord = {
  path: string;
  event: CollectionEvent;
  hash: string;
};

export type InboxTreeParse =
  | { ok: true; events: readonly InboxEventRecord[] }
  | { ok: false; error: InboxTreeError };

/**
 * inbox branch の tree を検証する。branch は 1 端末 1 本で、パスの machineId は
 * branch の UUID と一致しなければならない（宛先名では分けない）。
 */
export function parseInboxTree(input: {
  destinationId: string;
  ref: string;
  machineId: string;
  records: readonly RemoteTreeRecord[];
}): InboxTreeParse {
  const branch = learningsInboxBranch(input.machineId);
  if (!branch.ok)
    return { ok: false, error: { kind: "ref-mismatch", ref: input.ref } };
  if (branch.branch !== input.ref)
    return { ok: false, error: { kind: "ref-mismatch", ref: input.ref } };

  const events: InboxEventRecord[] = [];
  const seen = new Set<string>();
  for (const record of [...input.records].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )) {
    const matched = INBOX_PATH.exec(record.path);
    if (matched === null)
      return {
        ok: false,
        error: { kind: "unexpected-path", path: record.path },
      };
    const machineId = matched[1] ?? "";
    const eventId = matched[2] ?? "";
    const expected = learningsInboxEventPath(machineId, eventId);
    if (!expected.ok || expected.path !== record.path)
      return {
        ok: false,
        error: { kind: "unexpected-path", path: record.path },
      };
    if (machineId !== input.machineId)
      return {
        ok: false,
        error: { kind: "unexpected-path", path: record.path },
      };
    if (seen.has(eventId))
      return { ok: false, error: { kind: "duplicate-event", eventId } };
    const text = decode(record.bytes);
    if (text === null)
      return { ok: false, error: { kind: "invalid-utf8", path: record.path } };
    const parsed = parseCollectionEvent(text);
    if (!parsed.ok)
      return {
        ok: false,
        error: {
          kind: "invalid-event",
          path: record.path,
          reason: parsed.reason,
        },
      };
    if (parsed.event.eventId !== eventId)
      return {
        ok: false,
        error: { kind: "event-id-mismatch", path: record.path },
      };
    if (parsed.event.destination !== input.destinationId)
      return {
        ok: false,
        error: { kind: "destination-mismatch", path: record.path },
      };
    if (parsed.event.sourceEntry.machineId !== input.machineId)
      return {
        ok: false,
        error: { kind: "machine-mismatch", path: record.path },
      };
    seen.add(eventId);
    events.push({
      path: record.path,
      event: parsed.event,
      hash: collectionEventHash(parsed.event),
    });
  }
  return { ok: true, events };
}
