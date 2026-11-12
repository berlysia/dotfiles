// plan-4 T2: 宛先 1 つ分の collector。
//
// 1 回の処理を「1 宛先」に固定し、inbox の event 群を reducer で評価して、
// entries / state / receipts を同じ tree・1 commit で公開する。publish が成功するまで
// accepted を結果として報告しない。競合したら新しい tip を読み直し、最新 state から
// 最大 1 回だけ再計算する（2 回目も競合したら止める）。
//
// 配送は J1 の CollectionGitTransport だけを使い、git/gh/認証には触れない。
// 採用済みかどうかは catalog の state.processedEvents に入るので、再起動しても
// 二重採用しない（プロセスをまたぐ処理済み情報を別に持たない）。
//
// 上限は固定値（100 event / 受信 16MiB / catalog 16MiB）で、deps の指定で緩められない。
// 呼出側の指定がそれより大きい・NaN・Infinity のときは固定値に丸める。受信は inbox を
// 1 本読むたびに積算し、超えた時点で残りの inbox を読まずに capacity で止める。
//
// deferred receipt も公開する。未到着の前件を持つ event は改めて評価できるように
// hash を予約したうえで receipt を残し、次回の publish で置換する（終端 receipt は不変）。
import {
  serializeCatalogEntry,
  serializeCatalogState,
  type CatalogEntry,
  type CatalogSnapshot,
} from "./catalog-format.ts";
import {
  LEARNINGS_CATALOG_STATE_PATH,
  learningsCatalogEntryPath,
  learningsCatalogReceiptPath,
  learningsInboxBranch,
} from "./paths.ts";
import {
  clampMaxEvents,
  emptyCatalogState,
  reduceCatalogEvents,
} from "./reducer.ts";
import {
  parseCatalogTree,
  parseInboxTree,
  type CatalogTreeError,
  type InboxTreeError,
} from "./remote-tree.ts";
import {
  CATALOG_MAX_BYTES,
  DESTINATION_ID_PATTERN,
  LEARNINGS_CATALOG_BRANCH,
  RECEIVE_MAX_BYTES,
  type CollectionEvent,
  type CollectionGitTransport,
  type CatalogState,
  type CollectionReceipt,
  type DestinationRef,
  type ExpectedRevision,
  type GitTransportError,
  type RemoteTreeRecord,
} from "./types.ts";

const encoder = new TextEncoder();

export type CollectDeps = {
  /** 処理対象の宛先。policyHash が違う event は reducer が foreign-stream で拒否する。 */
  destination: DestinationRef;
  transport: CollectionGitTransport;
  /** inbox を読む端末。branch は machineId から決まる（1 端末 1 本）。 */
  inboxMachines: readonly string[];
  /** 固定上限より小さい値だけを受け付ける（大きくても NaN/Infinity でも固定値）。 */
  maxEvents?: number;
  maxCatalogBytes?: number;
};

export type CollectFailureReason =
  | "invalid-destination"
  | "invalid-inbox"
  | "invalid-catalog"
  | "capacity"
  | "conflict"
  | "auth"
  | "io";

export type CollectReport = {
  /** 公開した終端 receipt（accepted / conflict / rejected）。publish 前は空。 */
  receipts: readonly CollectionReceipt[];
  /** 公開した deferred receipt。次回の評価で置換する。 */
  deferred: readonly CollectionReceipt[];
  unstored: readonly CollectionReceipt[];
  replayed: readonly CollectionReceipt[];
  skipped: readonly CollectionEvent[];
};

export type CollectResult =
  | ({
      kind: "published";
      destinationId: string;
      previousTip: string | null;
      tip: string;
      /** 競合で tip を読み直して再計算したか。 */
      retried: boolean;
      entries: number;
    } & CollectReport)
  | ({
      kind: "idle";
      destinationId: string;
      tip: string | null;
      reason: "no-events" | "nothing-to-publish";
    } & CollectReport)
  | {
      kind: "failed";
      destinationId: string;
      reason: CollectFailureReason;
      detail: string;
    };

const emptyReport = (): CollectReport => ({
  receipts: [],
  deferred: [],
  unstored: [],
  replayed: [],
  skipped: [],
});

/**
 * 受信・catalog のバイト上限。呼出側の指定が固定上限より大きくても、NaN や
 * Infinity でも固定上限を超えない（上限は設定で緩められない）。
 */
export function clampByteLimit(
  value: number | undefined,
  fixed: number,
): number {
  if (value === undefined) return fixed;
  if (!Number.isFinite(value)) return fixed;
  const floored = Math.floor(value);
  if (floored < 1) return 1;
  return Math.min(floored, fixed);
}

function expectedJson(expected: ExpectedRevision): Record<string, unknown> {
  if (expected.kind === "revision")
    return { kind: "revision", value: expected.value };
  if (expected.kind === "after-event")
    return { kind: "after-event", eventId: expected.eventId };
  return { kind: "absent" };
}

/** catalog の receipts/<eventId>.json。key 順を固定し、そのまま読み戻せる形にする。 */
export function serializeCatalogReceipt(receipt: CollectionReceipt): string {
  if (receipt.outcome === "accepted")
    return `${JSON.stringify({
      outcome: receipt.outcome,
      eventId: receipt.eventId,
      sharedId: receipt.sharedId,
      revision: receipt.revision,
    })}\n`;
  if (receipt.outcome === "conflict")
    return `${JSON.stringify({
      outcome: receipt.outcome,
      eventId: receipt.eventId,
      expected: expectedJson(receipt.expected),
      currentRevision: receipt.currentRevision,
    })}\n`;
  if (receipt.outcome === "deferred")
    return `${JSON.stringify({
      outcome: receipt.outcome,
      eventId: receipt.eventId,
      missingEventId: receipt.missingEventId,
    })}\n`;
  if (receipt.reason === "merged-id")
    return `${JSON.stringify({
      outcome: receipt.outcome,
      eventId: receipt.eventId,
      reason: receipt.reason,
      canonicalId: receipt.canonicalId,
    })}\n`;
  return `${JSON.stringify({
    outcome: receipt.outcome,
    eventId: receipt.eventId,
    reason: receipt.reason,
  })}\n`;
}

function describeCatalogError(error: CatalogTreeError): string {
  switch (error.kind) {
    case "snapshot":
    case "inconsistent":
      return `${error.reason}: ${error.detail}`;
    case "missing-state":
      return "missing-state";
    default:
      return `${error.kind}: ${error.path}`;
  }
}

function describeInboxError(error: InboxTreeError): string {
  switch (error.kind) {
    case "invalid-event":
      return `${error.path}: ${error.reason}`;
    case "ref-mismatch":
      return error.ref;
    case "duplicate-event":
      return error.eventId;
    default:
      return `${error.kind}: ${error.path}`;
  }
}

function describeTransportError(error: GitTransportError): string {
  switch (error.kind) {
    case "missing-ref":
      return `missing-ref: ${error.ref}`;
    case "conflict":
      return `conflict: ${error.ref}`;
    case "not-fast-forward":
      return `not-fast-forward: ${error.ref}`;
    case "capacity-exceeded":
      return `capacity: ${error.actual}/${error.limit}`;
    case "invalid-tree":
      return `invalid-tree: ${error.path}`;
    case "auth":
      return "auth";
    case "io":
      return `io: ${error.operation}: ${error.reason}`;
  }
}

function failureReasonOf(error: GitTransportError): CollectFailureReason {
  switch (error.kind) {
    case "auth":
      return "auth";
    case "capacity-exceeded":
      return "capacity";
    case "invalid-tree":
      return "invalid-catalog";
    case "conflict":
    case "not-fast-forward":
      return "conflict";
    default:
      return "io";
  }
}

type CatalogRead =
  | { ok: true; tip: string | null; snapshot: CatalogSnapshot | null }
  | { ok: false; result: CollectResult };

type InboxRead =
  | { ok: true; events: CollectionEvent[] }
  | { ok: false; result: CollectResult };

function failed(
  destinationId: string,
  reason: CollectFailureReason,
  detail: string,
): CollectResult {
  return { kind: "failed", destinationId, reason, detail };
}

async function readCatalog(
  deps: CollectDeps,
  maxCatalogBytes: number,
): Promise<CatalogRead> {
  const destinationId = deps.destination.id;
  const ref = LEARNINGS_CATALOG_BRANCH;
  const refRead = await deps.transport.readRef({ destinationId, ref });
  if (!refRead.ok) {
    if (refRead.error.kind === "missing-ref")
      return { ok: true, tip: null, snapshot: null };
    return {
      ok: false,
      result: failed(
        destinationId,
        failureReasonOf(refRead.error),
        describeTransportError(refRead.error),
      ),
    };
  }
  const tip = refRead.value.tip;
  if (tip === null) return { ok: true, tip: null, snapshot: null };
  const tree = await deps.transport.readTree({
    destinationId,
    ref,
    tip,
    maxBytes: maxCatalogBytes,
  });
  if (!tree.ok) {
    if (tree.error.kind === "missing-ref")
      return { ok: true, tip: null, snapshot: null };
    return {
      ok: false,
      result: failed(
        destinationId,
        failureReasonOf(tree.error),
        describeTransportError(tree.error),
      ),
    };
  }
  const parsed = parseCatalogTree({
    destinationId,
    ref,
    tip,
    records: tree.value.records,
  });
  if (!parsed.ok)
    return {
      ok: false,
      result: failed(
        destinationId,
        "invalid-catalog",
        describeCatalogError(parsed.error),
      ),
    };
  return { ok: true, tip, snapshot: parsed.snapshot };
}

async function readInbox(deps: CollectDeps): Promise<InboxRead> {
  const destinationId = deps.destination.id;
  const events: CollectionEvent[] = [];
  let receivedBytes = 0;
  const overflow = (): InboxRead => ({
    ok: false,
    result: failed(
      destinationId,
      "capacity",
      `receive ${receivedBytes}/${RECEIVE_MAX_BYTES}`,
    ),
  });
  for (const machineId of deps.inboxMachines) {
    // 既に上限を超えていれば、残りの inbox は読まない（部分的な受信で判断しない）。
    if (receivedBytes > RECEIVE_MAX_BYTES) return overflow();
    const remainingBytes = Math.max(1, RECEIVE_MAX_BYTES - receivedBytes);
    const branch = learningsInboxBranch(machineId);
    if (!branch.ok)
      return {
        ok: false,
        result: failed(destinationId, "invalid-inbox", machineId),
      };
    const ref = branch.branch;
    const refRead = await deps.transport.readRef({ destinationId, ref });
    if (!refRead.ok) {
      // まだ 1 度も送っていない端末は branch が無い（失敗ではない）。
      if (refRead.error.kind === "missing-ref") continue;
      return {
        ok: false,
        result: failed(
          destinationId,
          failureReasonOf(refRead.error),
          describeTransportError(refRead.error),
        ),
      };
    }
    const tip = refRead.value.tip;
    if (tip === null) continue;
    const tree = await deps.transport.readTree({
      destinationId,
      ref,
      tip,
      maxBytes: remainingBytes,
    });
    if (!tree.ok) {
      if (tree.error.kind === "missing-ref") continue;
      return {
        ok: false,
        result: failed(
          destinationId,
          failureReasonOf(tree.error),
          describeTransportError(tree.error),
        ),
      };
    }
    // 読んだ端から積算し、上限を超えた時点で止める。
    for (const record of tree.value.records) {
      receivedBytes += record.bytes.byteLength;
      if (receivedBytes > RECEIVE_MAX_BYTES) return overflow();
    }
    const parsed = parseInboxTree({
      destinationId,
      ref,
      machineId,
      records: tree.value.records,
    });
    if (!parsed.ok)
      return {
        ok: false,
        result: failed(
          destinationId,
          "invalid-inbox",
          describeInboxError(parsed.error),
        ),
      };
    for (const record of parsed.events) events.push(record.event);
  }
  return { ok: true, events };
}

export type BuildCatalogTreeOutcome =
  | { ok: true; records: readonly RemoteTreeRecord[] }
  | { ok: false; detail: string };

/**
 * 次の世代の tree を組み立てる。entries / state / receipts を 1 つの tree にまとめ、
 * ここで作った records だけを 1 回の publishTree で公開する（merge も同じ関数を使う）。
 *
 * receipt は終端（accepted / conflict / rejected）が不変で、deferred だけを置換する。
 * 既に終端で公開された event に新しい receipt が来ても、公開済みの内容を優先する。
 */
export function buildCatalogTreeRecords(
  snapshot: CatalogSnapshot | null,
  entries: readonly CatalogEntry[],
  state: CatalogState,
  newReceipts: readonly CollectionReceipt[],
): BuildCatalogTreeOutcome {
  const records: RemoteTreeRecord[] = [];
  const text = (path: string, value: string): RemoteTreeRecord => ({
    path,
    mode: "100644",
    bytes: encoder.encode(value),
  });

  for (const entry of entries) {
    const path = learningsCatalogEntryPath(entry.sharedId);
    if (!path.ok) return { ok: false, detail: entry.sharedId };
    records.push(text(path.path, serializeCatalogEntry(entry)));
  }
  records.push(
    text(LEARNINGS_CATALOG_STATE_PATH, serializeCatalogState(state)),
  );

  const receipts = new Map<string, CollectionReceipt>();
  for (const receipt of snapshot?.receipts ?? [])
    receipts.set(receipt.eventId, receipt);
  for (const receipt of newReceipts) {
    const existing = receipts.get(receipt.eventId);
    // 終端 receipt は不変。置換してよいのは deferred だけ。
    if (existing !== undefined && existing.outcome !== "deferred") continue;
    receipts.set(receipt.eventId, receipt);
  }
  for (const receipt of receipts.values()) {
    const path = learningsCatalogReceiptPath(receipt.eventId);
    if (!path.ok) return { ok: false, detail: receipt.eventId };
    records.push(text(path.path, serializeCatalogReceipt(receipt)));
  }
  return { ok: true, records };
}

/**
 * inbox の event を 1 宛先の catalog へ採用する。公開が成功したときだけ accepted を
 * 報告する。同時実行の collector と競合したら、新しい tip を読み直して最新 state から
 * 1 回だけ再計算する。
 */
export async function collectDestination(
  deps: CollectDeps,
): Promise<CollectResult> {
  const destinationId = deps.destination.id;
  if (!DESTINATION_ID_PATTERN.test(destinationId))
    return failed(destinationId, "invalid-destination", destinationId);
  // 上限は固定値。呼出側の指定では緩められない（100 件 / catalog 16MiB）。
  const maxEvents = clampMaxEvents(deps.maxEvents);
  const maxCatalogBytes = clampByteLimit(
    deps.maxCatalogBytes,
    CATALOG_MAX_BYTES,
  );

  const inbox = await readInbox(deps);
  if (!inbox.ok) return inbox.result;
  if (inbox.events.length === 0)
    return {
      kind: "idle",
      destinationId,
      tip: null,
      reason: "no-events",
      ...emptyReport(),
    };

  let retried = false;
  for (;;) {
    const read = await readCatalog(deps, maxCatalogBytes);
    if (!read.ok) return read.result;
    const reduced = reduceCatalogEvents({
      destinationId,
      policyHash: deps.destination.policyHash,
      state: read.snapshot?.state ?? emptyCatalogState(),
      entries: read.snapshot?.entries ?? [],
      receipts: read.snapshot?.receipts ?? [],
      events: inbox.events,
      maxEvents,
    });
    const report: CollectReport = {
      receipts: reduced.receipts,
      deferred: reduced.deferred,
      unstored: reduced.unstored,
      replayed: reduced.replayed,
      skipped: reduced.skipped,
    };
    // deferred も公開する。前件の到着待ちを status で示せないと、未到着のまま
    // 止まっている chain を利用者が解消できない。
    if (reduced.receipts.length === 0 && reduced.deferred.length === 0)
      return {
        kind: "idle",
        destinationId,
        tip: read.tip,
        reason: "nothing-to-publish",
        ...report,
      };

    const build = buildCatalogTreeRecords(
      read.snapshot,
      reduced.entries,
      reduced.state,
      [...reduced.receipts, ...reduced.deferred],
    );
    if (!build.ok)
      return failed(destinationId, "invalid-catalog", build.detail);
    const size = build.records.reduce(
      (total, record) => total + record.bytes.byteLength,
      0,
    );
    if (size > maxCatalogBytes)
      return failed(
        destinationId,
        "capacity",
        `catalog ${size}/${maxCatalogBytes}`,
      );

    const published = await deps.transport.publishTree({
      destinationId,
      ref: LEARNINGS_CATALOG_BRANCH,
      expectedTip: read.tip,
      records: build.records,
      message: `agent-collection: ${destinationId} (+${
        reduced.receipts.length + reduced.deferred.length
      } receipts)`,
    });
    if (published.ok)
      return {
        kind: "published",
        destinationId,
        previousTip: read.tip,
        tip: published.value.tip,
        retried,
        entries: reduced.entries.length,
        ...report,
      };
    if (published.error.kind === "conflict" && !retried) {
      // 最新 tip を読み直して、最新 state から event を再評価する。
      retried = true;
      continue;
    }
    return failed(
      destinationId,
      failureReasonOf(published.error),
      describeTransportError(published.error),
    );
  }
}
