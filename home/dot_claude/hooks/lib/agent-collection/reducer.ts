// plan-4 T1: 共有 catalog の決定的な reducer。
//
// 入力は (現在の catalog 世代, 未処理の event 群) で、出力は次の世代と receipt。
// 外部 I/O を持たず、同じ入力なら同じ出力になる。採用・競合・撤回・復帰の判断だけを
// この層が持ち、commit（公開）は collector が行う。
//
// 契約から決めた扱い（plan-4 に明記が無い部分）:
// - withdraw は entry 文書を削除せず、revision を進めて残す。RestoreEvent は payload を
//   持たないため、文書を消すと復帰させる本文が無くなる。非表示は state.tombstones が
//   担う（読み取りは tombstone を先に見る）。削除した場合との違いは「status に本文が
//   残るか」だけで、表示対象からは外れる。
// - reason code は J1 の固定集合だけを使う。catalog に無い共有 ID への参照と、entry の
//   sourceRepo と event の repoKey の不一致は unknown-origin、別 destination・別
//   policyHash の event は foreign-stream、put の tombstone 越えと撤回されていない項目への
//   restore は tombstone で表す。前件の event が入力に無い（履歴の欠落）場合は採用せず
//   deferred で保留する。sequence を飛ばした前件参照は missing-predecessor、通り過ぎた
//   sequence は regression、同じ sequence の別 ID は sequence-reuse とする。
// - 明示の共有対象（targetSharedId）が alias のときは merged-id を返し、暗黙に
//   canonical へ転送しない（旧 ID への書き込みを成功として扱わない）。
// - deferred は「未到着の前件」を持つ receipt として公開し、次回の評価で置換する。
//   同じ event を次回も評価できるように、state.processedEvents には accepted と同じく
//   hash を予約する。ただし receipt が deferred である間は採用済みとして扱わず、
//   毎回評価し直す（終端 receipt だけが不変）。
// - 入力 events は inbox の追記履歴全体を想定する。stream（destination と sourceEntry の
//   組）の sequence 索引は未処理 batch ではなく、検証済みの入力 event（処理済み履歴を
//   含む）から作る。previousEventId は「同じ stream の sequence-1 の event」であることを
//   event 本体で確かめてから receipt を信頼する（receipt だけを前件の根拠にしない）。
import { createHash } from "node:crypto";
import { resolveCatalogAlias, type CatalogEntry } from "./catalog-format.ts";
import { collectionEventHash } from "./events.ts";
import { parseCanonicalRepo } from "./origin.ts";
import {
  CATALOG_STATE_VERSION,
  MAX_EVENTS_PER_RUN,
  type CatalogAlias,
  type CatalogOrigin,
  type CatalogState,
  type CatalogTombstone,
  type CollectionEvent,
  type CollectionReceipt,
  type ExpectedRevision,
  type ProcessedEvent,
  type RejectedReceiptReason,
  type SourceEntry,
} from "./types.ts";

export type ReduceCatalogInput = {
  destinationId: string;
  /** この宛先の現在の policyHash。違う event は別 stream として拒否する。 */
  policyHash: string;
  state: CatalogState;
  entries: readonly CatalogEntry[];
  /** 公開済みの receipt。再送はここから同じ receipt を返す。 */
  receipts: readonly CollectionReceipt[];
  /**
   * 未処理の event。inbox の追記履歴全体（処理済みを含めてよい）を渡す。
   * 前件の対応は処理済み履歴も含めて検証するので、履歴を欠いた入力では
   * 前件を確認できない event を deferred で保留する。
   */
  events: readonly CollectionEvent[];
  /** 1 回の処理上限。固定上限（100 件）を超える指定はできない。 */
  maxEvents?: number;
};

export type ReduceCatalogResult = {
  state: CatalogState;
  entries: readonly CatalogEntry[];
  /** 公開する終端 receipt（accepted / conflict / rejected）。 */
  receipts: readonly CollectionReceipt[];
  /** 公開する deferred receipt（前件未到着。次回評価で置換する）。 */
  deferred: readonly CollectionReceipt[];
  /** 同じ event ID で内容が違う受信。既存 receipt を壊さないため公開しない。 */
  unstored: readonly CollectionReceipt[];
  /** 既に処理済みで、内容 hash も同じ event。同じ receipt を返す。 */
  replayed: readonly CollectionReceipt[];
  /** 上限で処理しなかった event。 */
  skipped: readonly CollectionEvent[];
};

export function emptyCatalogState(): CatalogState {
  return {
    version: CATALOG_STATE_VERSION,
    origins: [],
    aliases: [],
    tombstones: [],
    processedEvents: [],
  };
}

/** 配送 stream（destination と sourceEntry の組）の識別子。 */
export function catalogStreamKey(sourceEntry: SourceEntry): string {
  return `${sourceEntry.machineId}/${sourceEntry.repoKey}/${sourceEntry.localId}`;
}

/**
 * 1 回の処理件数の上限。呼出側の指定が固定上限より大きくても、NaN や Infinity でも
 * 100 件を超えない（上限は設定で緩められない）。
 */
export function clampMaxEvents(value: number | undefined): number {
  if (value === undefined) return MAX_EVENTS_PER_RUN;
  if (!Number.isFinite(value)) return MAX_EVENTS_PER_RUN;
  const floored = Math.floor(value);
  if (floored < 1) return 1;
  return Math.min(floored, MAX_EVENTS_PER_RUN);
}

function compareEvents(left: CollectionEvent, right: CollectionEvent): number {
  const leftKey = catalogStreamKey(left.sourceEntry);
  const rightKey = catalogStreamKey(right.sourceEntry);
  if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  return left.eventId < right.eventId
    ? -1
    : left.eventId > right.eventId
      ? 1
      : 0;
}

/**
 * 共有 ID の割り当て。同じ seed からは常に同じ ID になり（再構築しても同じ ID）、
 * 既に使われている ID なら決定的に別の候補へ進む（衝突は再割当する）。
 */
export function deriveSharedId(
  seed: string,
  used: ReadonlySet<string>,
): string {
  for (let attempt = 0; attempt < 4096; attempt += 1) {
    const material = attempt === 0 ? seed : `${seed}#${attempt}`;
    const hex = createHash("sha256").update(material, "utf8").digest("hex");
    const id = `L-${hex.slice(0, 12)}`;
    if (!used.has(id)) return id;
  }
  // 4096 回の衝突は現実には起きない。無限ループで固まらないよう明示的に止める。
  throw new Error("shared id allocation exhausted");
}

/** after-event の前件連鎖が閉路にならないことを確かめる。 */
function hasCycle(
  event: CollectionEvent,
  byId: ReadonlyMap<string, CollectionEvent>,
): boolean {
  const visited = new Set<string>();
  let current = event.previousEventId;
  for (let step = 0; step <= byId.size + 1; step += 1) {
    if (current === null) return false;
    if (current === event.eventId) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    current = byId.get(current)?.previousEventId ?? null;
  }
  return true;
}

/** 前件として信頼してよい receipt は accepted だけ。型でもそう表す。 */
type AcceptedReceipt = Extract<CollectionReceipt, { outcome: "accepted" }>;

type VerifiedEvent = {
  event: CollectionEvent;
  hash: string;
  /** state.processedEvents に hash が予約されている。 */
  reserved: boolean;
  /** 予約はあるが receipt が deferred。今回評価し直す。 */
  reevaluate: boolean;
};

/**
 * sequence の索引に残す 1 件の優先度（小さいほど優先）。
 *
 * 既に確定した履歴（accepted）が最優先で、後から届いた同じ sequence の別 ID に
 * 席を奪われない。奪われると、正しい後続の previousEventId が「sequence-1 と
 * 食い違う」と判定されて、採用済みの chain が汚染される。
 * 同順位のときだけ eventId の小さいほうを残し、未処理同士の衝突を入力順に
 * 依らない決定的な結果にする。
 */
function sequenceRank(
  record: VerifiedEvent,
  receipts: ReadonlyMap<string, CollectionReceipt>,
): number {
  if (!record.reserved) return 3;
  const receipt = receipts.get(record.event.eventId);
  if (receipt === undefined) return 2;
  if (receipt.outcome === "accepted") return 0;
  if (receipt.outcome === "deferred") return 2;
  // conflict / rejected（sequence-reuse の記録を含む）。確定済みだが採用ではない。
  return 1;
}

export function reduceCatalogEvents(
  input: ReduceCatalogInput,
): ReduceCatalogResult {
  const maxEvents = clampMaxEvents(input.maxEvents);
  const entries = new Map<string, CatalogEntry>();
  for (const entry of input.entries) entries.set(entry.sharedId, entry);
  const origins: CatalogOrigin[] = [...input.state.origins];
  const aliases: CatalogAlias[] = [...input.state.aliases];
  const tombstones: CatalogTombstone[] = [...input.state.tombstones];
  const processed: ProcessedEvent[] = [...input.state.processedEvents];

  const processedHash = new Map<string, string>();
  for (const record of processed)
    processedHash.set(record.eventId, record.hash);
  const receiptsByEvent = new Map<string, CollectionReceipt>();
  for (const receipt of input.receipts)
    receiptsByEvent.set(receipt.eventId, receipt);

  const usedIds = new Set<string>();
  for (const entry of entries.values()) usedIds.add(entry.sharedId);
  for (const tombstone of tombstones) usedIds.add(tombstone.sharedId);
  for (const alias of aliases) {
    usedIds.add(alias.aliasId);
    usedIds.add(alias.canonicalId);
  }
  for (const origin of origins) usedIds.add(origin.sharedId);

  const receipts: CollectionReceipt[] = [];
  const deferred: CollectionReceipt[] = [];
  const unstored: CollectionReceipt[] = [];
  const replayed: CollectionReceipt[] = [];

  const belongsHere = (event: CollectionEvent): boolean =>
    event.destination === input.destinationId &&
    event.policyHash === input.policyHash;

  // 同じ event ID の受信をまとめる。同じ ID で内容の違う 2 件が同じ未処理 batch に
  // 並んだとき、入力順で正本を選ばない（両方を受け付けない）。
  const groups = new Map<string, { event: CollectionEvent; hash: string }[]>();
  for (const event of input.events) {
    const hash = collectionEventHash(event);
    const group = groups.get(event.eventId);
    if (group === undefined) groups.set(event.eventId, [{ event, hash }]);
    else group.push({ event, hash });
  }

  const verified: VerifiedEvent[] = [];
  for (const eventId of [...groups.keys()].sort()) {
    const members = groups.get(eventId) ?? [];
    const hashes = new Set(members.map((member) => member.hash));
    const reservedHash = processedHash.get(eventId);
    const isDeferred = receiptsByEvent.get(eventId)?.outcome === "deferred";

    if (hashes.size > 1) {
      // 衝突した受信。予約済みの hash と同じ内容だけを「同じ event の再送」として
      // 残し、それ以外は衝突として報告する（既存の終端 receipt は壊さない）。
      const genuine = members.find((member) => member.hash === reservedHash);
      const rejected = members
        .filter((member) => member !== genuine)
        .sort((left, right) =>
          left.hash < right.hash ? -1 : left.hash > right.hash ? 1 : 0,
        );
      for (const member of rejected)
        unstored.push({
          outcome: "rejected",
          eventId: member.event.eventId,
          reason: "hash-mismatch",
        });
      if (genuine !== undefined)
        verified.push({
          event: genuine.event,
          hash: genuine.hash,
          reserved: true,
          reevaluate: isDeferred,
        });
      continue;
    }

    const member = members[0];
    if (member === undefined) continue;
    if (reservedHash === undefined) {
      verified.push({
        event: member.event,
        hash: member.hash,
        reserved: false,
        reevaluate: false,
      });
      continue;
    }
    if (reservedHash !== member.hash) {
      unstored.push({
        outcome: "rejected",
        eventId,
        reason: "hash-mismatch",
      });
      continue;
    }
    verified.push({
      event: member.event,
      hash: member.hash,
      reserved: true,
      reevaluate: isDeferred,
    });
  }

  // stream ごとの sequence 索引。処理済み履歴も含めて、入力順ではなく
  // (stream, sequence, eventId) の固定順で作る。同じ sequence に複数の event が
  // 並んだときは sequenceRank の優先度で 1 件だけを残し、他方は sequence-reuse として
  // 弾く（未処理同士なら eventId の小さいほうを残す）。
  verified.sort((left, right) => compareEvents(left.event, right.event));
  const eventById = new Map<string, CollectionEvent>();
  const sequenceOf = new Map<string, Map<number, string>>();
  const sequencePriority = new Map<string, Map<number, number>>();
  const historyMaxSequence = new Map<string, number>();
  for (const record of verified) {
    const event = record.event;
    if (!belongsHere(event)) continue;
    eventById.set(event.eventId, event);
    const stream = catalogStreamKey(event.sourceEntry);
    const sequences = sequenceOf.get(stream) ?? new Map<number, string>();
    sequenceOf.set(stream, sequences);
    const priorities =
      sequencePriority.get(stream) ?? new Map<number, number>();
    sequencePriority.set(stream, priorities);
    const rank = sequenceRank(record, receiptsByEvent);
    const currentRank = priorities.get(event.sequence);
    if (currentRank === undefined || rank < currentRank) {
      sequences.set(event.sequence, event.eventId);
      priorities.set(event.sequence, rank);
    }
    if (record.reserved && !record.reevaluate) {
      // 通り過ぎた sequence は終端まで処理した履歴だけで決める。deferred の event は
      // 再評価の対象なので、その sequence を「通り過ぎた」ことにしない。
      historyMaxSequence.set(
        stream,
        Math.max(historyMaxSequence.get(stream) ?? 0, event.sequence),
      );
    }
  }

  const candidates: VerifiedEvent[] = [];
  for (const record of verified) {
    if (!record.reserved || record.reevaluate) {
      candidates.push(record);
      continue;
    }
    const existing = receiptsByEvent.get(record.event.eventId);
    // 処理済みで内容も同じ event。同じ receipt を返すだけにする。
    if (existing !== undefined) replayed.push(existing);
  }

  const batch = candidates.slice(0, maxEvents);
  const skipped = candidates.slice(maxEvents).map((record) => record.event);

  for (const record of batch) {
    const event = record.event;
    const hash = record.hash;
    const stream = catalogStreamKey(event.sourceEntry);

    const reserve = (): void => {
      if (processedHash.has(event.eventId)) return;
      processedHash.set(event.eventId, hash);
      processed.push({ eventId: event.eventId, hash });
    };
    const settle = (receipt: CollectionReceipt): void => {
      receipts.push(receipt);
      receiptsByEvent.set(receipt.eventId, receipt);
      reserve();
    };
    const reject = (reason: RejectedReceiptReason): void => {
      settle({ outcome: "rejected", eventId: event.eventId, reason });
    };
    const conflict = (currentRevision: number): void => {
      settle({
        outcome: "conflict",
        eventId: event.eventId,
        expected: event.expected,
        currentRevision,
      });
    };
    const hold = (missingEventId: string): void => {
      const stored = record.reevaluate
        ? receiptsByEvent.get(event.eventId)
        : undefined;
      if (
        stored !== undefined &&
        stored.outcome === "deferred" &&
        stored.missingEventId === missingEventId
      ) {
        // 前回と同じ結果。公開済みの receipt をそのまま残し、再公開しない。
        replayed.push(stored);
        return;
      }
      const receipt: CollectionReceipt = {
        outcome: "deferred",
        eventId: event.eventId,
        missingEventId,
      };
      deferred.push(receipt);
      receiptsByEvent.set(event.eventId, receipt);
      reserve();
    };

    if (!belongsHere(event)) {
      reject("foreign-stream");
      continue;
    }

    const usedSequence = sequenceOf.get(stream)?.get(event.sequence);
    if (usedSequence !== undefined && usedSequence !== event.eventId) {
      reject("sequence-reuse");
      continue;
    }
    if (event.sequence <= (historyMaxSequence.get(stream) ?? 0)) {
      reject("regression");
      continue;
    }

    // 前件の存在と採用結果。前件の event そのものを入力から確かめ、
    // 別 stream の receipt を根拠に採用しない。
    let predecessor: AcceptedReceipt | undefined;
    if (event.sequence > 1) {
      const predecessorId = event.previousEventId;
      if (predecessorId === null) {
        reject("invalid-event");
        continue;
      }
      if (hasCycle(event, eventById)) {
        reject("cycle");
        continue;
      }
      const atPreviousSequence = sequenceOf
        .get(stream)
        ?.get(event.sequence - 1);
      if (
        atPreviousSequence !== undefined &&
        atPreviousSequence !== predecessorId
      ) {
        // 同じ stream の sequence-1 が別の event を指している。
        reject("foreign-stream");
        continue;
      }
      const predecessorEvent = eventById.get(predecessorId);
      if (predecessorEvent === undefined) {
        // 前件の event が入力（inbox の追記履歴）に無い。receipt だけを信頼せず保留する。
        hold(predecessorId);
        continue;
      }
      if (
        catalogStreamKey(predecessorEvent.sourceEntry) !== stream ||
        !belongsHere(predecessorEvent)
      ) {
        // 別 stream の event を前件にしている。
        reject("foreign-stream");
        continue;
      }
      if (predecessorEvent.sequence !== event.sequence - 1) {
        // sequence を飛ばした前件参照（間の sequence が無い）。
        reject("missing-predecessor");
        continue;
      }
      const atPredecessor = receiptsByEvent.get(predecessorId);
      if (atPredecessor === undefined) {
        // 前件は入力にあるが未評価（上限の繰越など）。次回に回す。
        hold(predecessorId);
        continue;
      }
      if (atPredecessor.outcome === "deferred") {
        hold(atPredecessor.missingEventId);
        continue;
      }
      if (atPredecessor.outcome !== "accepted") {
        reject("predecessor-failed");
        continue;
      }
      predecessor = atPredecessor;
    }

    // 共有 ID の解決。明示 target か、origin 対応のどちらかで決まる。
    const sourceEntry = event.sourceEntry;
    let targetId: string | null = event.targetSharedId;
    if (targetId === null && event.expected.kind !== "absent") {
      const origin = origins.find(
        (candidate) =>
          candidate.machineId === sourceEntry.machineId &&
          candidate.repoKey === sourceEntry.repoKey &&
          candidate.localId === sourceEntry.localId,
      );
      if (origin === undefined) {
        reject("unknown-origin");
        continue;
      }
      targetId = origin.sharedId;
    }
    if (targetId !== null) {
      const canonical = resolveCatalogAlias(aliases, targetId);
      if (canonical === null) {
        reject("cycle");
        continue;
      }
      if (canonical !== targetId) {
        settle({
          outcome: "rejected",
          eventId: event.eventId,
          reason: "merged-id",
          canonicalId: canonical,
        });
        continue;
      }
    }

    const repo = parseCanonicalRepo(sourceEntry.repoKey);
    if (!repo.ok) {
      reject("unknown-origin");
      continue;
    }

    const entry = targetId === null ? undefined : entries.get(targetId);
    const tombstone =
      targetId === null
        ? undefined
        : tombstones.find((candidate) => candidate.sharedId === targetId);
    if (targetId !== null && entry === undefined && tombstone === undefined) {
      reject("unknown-origin");
      continue;
    }
    if (entry !== undefined) {
      const entryRepo = parseCanonicalRepo(entry.sourceRepo);
      if (!entryRepo.ok || entryRepo.value.canonical !== repo.value.canonical) {
        reject("unknown-origin");
        continue;
      }
    }

    // 前件が採用した共有項目と、今回の対象が同じか（after-event が同じ stream の
    // 採用結果を指しているか）。別項目を対象にした後続は成功として扱わない。
    if (predecessor !== undefined && targetId !== null) {
      const acceptedTarget = resolveCatalogAlias(aliases, predecessor.sharedId);
      if (acceptedTarget === null) {
        reject("cycle");
        continue;
      }
      if (acceptedTarget !== targetId) {
        reject("foreign-stream");
        continue;
      }
    }

    const currentRevision = Math.max(
      entry?.revision ?? 0,
      tombstone?.revision ?? 0,
    );

    // expected の判定。updated の新旧では競合を解消しない。
    let nextRevision: number;
    const expected: ExpectedRevision = event.expected;
    if (expected.kind === "absent") {
      if (targetId !== null || entry !== undefined || tombstone !== undefined) {
        conflict(currentRevision);
        continue;
      }
      const origin = origins.find(
        (candidate) =>
          candidate.machineId === sourceEntry.machineId &&
          candidate.repoKey === sourceEntry.repoKey &&
          candidate.localId === sourceEntry.localId,
      );
      if (origin !== undefined) {
        // 同じ sourceEntry は既に共有 ID を持つ（初回作成の重複）。
        conflict(entries.get(origin.sharedId)?.revision ?? currentRevision);
        continue;
      }
      nextRevision = 1;
    } else if (expected.kind === "revision") {
      if (currentRevision !== expected.value) {
        conflict(currentRevision);
        continue;
      }
      nextRevision = currentRevision + 1;
    } else {
      if (expected.eventId !== event.previousEventId) {
        // parse が保証する対応だが、直接呼ばれた場合も前件以外は受け付けない。
        reject("invalid-event");
        continue;
      }
      const accepted = receiptsByEvent.get(expected.eventId);
      if (accepted === undefined) {
        hold(expected.eventId);
        continue;
      }
      if (accepted.outcome === "deferred") {
        hold(accepted.missingEventId);
        continue;
      }
      if (accepted.outcome !== "accepted") {
        reject("predecessor-failed");
        continue;
      }
      if (accepted.revision !== currentRevision) {
        conflict(currentRevision);
        continue;
      }
      nextRevision = currentRevision + 1;
    }

    if (event.kind === "put") {
      const payload = event.payload;
      if (tombstone !== undefined) {
        // put は tombstone を越えて復活できない（復帰は明示 restore だけ）。
        reject("tombstone");
        continue;
      }
      if (targetId === null) {
        const seed = `${input.destinationId}/${stream}`;
        const sharedId = deriveSharedId(seed, usedIds);
        usedIds.add(sharedId);
        entries.set(sharedId, {
          sharedId,
          revision: 1,
          sourceRepo: sourceEntry.repoKey,
          title: payload.title,
          body: payload.body,
          updated: payload.updated,
          src: payload.src,
          why: payload.why,
          on: payload.on,
        });
        origins.push({
          machineId: sourceEntry.machineId,
          repoKey: sourceEntry.repoKey,
          localId: sourceEntry.localId,
          sharedId,
        });
        settle({
          outcome: "accepted",
          eventId: event.eventId,
          sharedId,
          revision: 1,
        });
        continue;
      }
      if (entry === undefined) {
        reject("tombstone");
        continue;
      }
      entries.set(targetId, {
        ...entry,
        revision: nextRevision,
        title: payload.title,
        body: payload.body,
        updated: payload.updated,
        src: payload.src,
        why: payload.why,
        on: payload.on,
      });
      settle({
        outcome: "accepted",
        eventId: event.eventId,
        sharedId: targetId,
        revision: nextRevision,
      });
      continue;
    }

    if (targetId === null || entry === undefined) {
      // withdraw / restore は既存の共有項目だけを対象にする。
      reject("tombstone");
      continue;
    }

    if (event.kind === "withdraw") {
      entries.set(targetId, { ...entry, revision: nextRevision });
      const remaining = tombstones.filter(
        (candidate) => candidate.sharedId !== targetId,
      );
      remaining.push({
        sharedId: targetId,
        revision: nextRevision,
        eventId: event.eventId,
      });
      tombstones.length = 0;
      tombstones.push(...remaining);
      settle({
        outcome: "accepted",
        eventId: event.eventId,
        sharedId: targetId,
        revision: nextRevision,
      });
      continue;
    }

    // restore
    if (tombstone === undefined) {
      // 撤回されていない項目への restore は成功として扱わない。
      reject("tombstone");
      continue;
    }
    entries.set(targetId, { ...entry, revision: nextRevision });
    const surviving = tombstones.filter(
      (candidate) => candidate.sharedId !== targetId,
    );
    tombstones.length = 0;
    tombstones.push(...surviving);
    settle({
      outcome: "accepted",
      eventId: event.eventId,
      sharedId: targetId,
      revision: nextRevision,
    });
  }

  const nextEntries = [...entries.values()].sort((left, right) =>
    left.sharedId < right.sharedId
      ? -1
      : left.sharedId > right.sharedId
        ? 1
        : 0,
  );
  return {
    state: {
      version: CATALOG_STATE_VERSION,
      origins,
      aliases,
      tombstones,
      processedEvents: processed,
    },
    entries: nextEntries,
    receipts,
    deferred,
    unstored,
    replayed,
    skipped,
  };
}
