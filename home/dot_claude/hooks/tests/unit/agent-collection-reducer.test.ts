import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  type CatalogEntry,
  catalogTombstoneFor,
  resolveCatalogAlias,
} from "../../lib/agent-collection/catalog-format.ts";
import {
  collectionEventHash,
  parseCollectionEvent,
} from "../../lib/agent-collection/events.ts";
import {
  defaultPutPayload,
  makePutEvent,
  makeRestoreEvent,
  makeSourceEntry,
  makeUuid,
  makeWithdrawEvent,
  POLICY_HASH,
  REPO_KEY,
} from "../support/agent-collection-fixtures.ts";
import {
  deriveSharedId,
  emptyCatalogState,
  reduceCatalogEvents,
  type ReduceCatalogResult,
} from "../../lib/agent-collection/reducer.ts";
import type {
  CatalogState,
  CollectionEvent,
  CollectionReceipt,
  ExpectedRevision,
  SharedEntryPayload,
} from "../../lib/agent-collection/types.ts";

const DESTINATION = "acme";
const OTHER_MACHINE_ID = "00000000-0000-4000-8000-000000000002";

/**
 * 1 世代分の入力。history は inbox の追記履歴（collector は毎回この全体を渡す）。
 * receipts は公開済み catalog の receipts/ と同じ内容（deferred は置換可、終端は不変）。
 */
type Generation = {
  state: CatalogState;
  entries: readonly CatalogEntry[];
  receipts: readonly CollectionReceipt[];
  history: readonly CollectionEvent[];
};

const genesis = (): Generation => ({
  state: emptyCatalogState(),
  entries: [],
  receipts: [],
  history: [],
});

/**
 * stream 内の 1 本の連続した chain を作る。event ID は sequence から決まるので、
 * 途中を抜いて「順不同受信」「未到着」を再現できる。
 */
function chainEvent(
  sequence: number,
  kind: "put" | "withdraw" | "restore",
  overrides: {
    expected?: ExpectedRevision;
    payload?: SharedEntryPayload;
    targetSharedId?: string | null;
    machineId?: string;
    eventId?: string;
    previousEventId?: string | null;
  } = {},
): CollectionEvent {
  const options = {
    eventId: overrides.eventId ?? makeUuid(500 + sequence),
    sequence,
    previousEventId:
      overrides.previousEventId === undefined
        ? sequence === 1
          ? null
          : makeUuid(500 + sequence - 1)
        : overrides.previousEventId,
    ...(overrides.expected === undefined
      ? {}
      : { expected: overrides.expected }),
    ...(overrides.payload === undefined ? {} : { payload: overrides.payload }),
    ...(overrides.targetSharedId === undefined
      ? {}
      : { targetSharedId: overrides.targetSharedId }),
    ...(overrides.machineId === undefined
      ? {}
      : { sourceEntry: makeSourceEntry({ machineId: overrides.machineId }) }),
  };
  if (kind === "put") return makePutEvent(options);
  if (kind === "withdraw") return makeWithdrawEvent(options);
  return makeRestoreEvent(options);
}

/** 公開済み receipt と同じ規則で、終端は不変・deferred だけ置換する。 */
function publishReceipts(
  previous: readonly CollectionReceipt[],
  result: ReduceCatalogResult,
): CollectionReceipt[] {
  const byEvent = new Map(
    previous.map((receipt) => [receipt.eventId, receipt]),
  );
  for (const receipt of [...result.receipts, ...result.deferred]) {
    const existing = byEvent.get(receipt.eventId);
    if (existing !== undefined && existing.outcome !== "deferred") continue;
    byEvent.set(receipt.eventId, receipt);
  }
  return [...byEvent.values()];
}

/** 任意の event 列を現在の世代に対して評価する（履歴には足さない）。 */
function evaluate(
  previous: Generation,
  events: readonly CollectionEvent[],
  maxEvents?: number,
): ReduceCatalogResult {
  return reduceCatalogEvents({
    destinationId: DESTINATION,
    policyHash: POLICY_HASH,
    state: previous.state,
    entries: previous.entries,
    receipts: previous.receipts,
    events,
    ...(maxEvents === undefined ? {} : { maxEvents }),
  });
}

/**
 * inbox に event が届いた 1 回分の処理。届いた event は履歴の末尾に足され、
 * 評価には履歴全体（処理済みを含む）を渡す。
 */
function step(
  previous: Generation,
  incoming: readonly CollectionEvent[],
  maxEvents?: number,
): { next: Generation; result: ReduceCatalogResult } {
  const history = [...previous.history];
  for (const event of incoming) {
    const hash = collectionEventHash(event);
    const known = history.some(
      (existing) =>
        existing.eventId === event.eventId &&
        collectionEventHash(existing) === hash,
    );
    if (!known) history.push(event);
  }
  const result = evaluate({ ...previous, history }, history, maxEvents);
  return {
    next: {
      state: result.state,
      entries: result.entries,
      receipts: publishReceipts(previous.receipts, result),
      history,
    },
    result,
  };
}

function onlyReceipt(result: ReduceCatalogResult): CollectionReceipt {
  strictEqual(result.receipts.length, 1);
  const receipt = result.receipts[0];
  if (receipt === undefined) throw new Error("missing receipt");
  return receipt;
}

function acceptedSharedId(result: ReduceCatalogResult): string {
  const receipt = onlyReceipt(result);
  strictEqual(receipt.outcome, "accepted");
  return receipt.outcome === "accepted" ? receipt.sharedId : "";
}

function acceptedRevision(receipt: CollectionReceipt): number {
  strictEqual(receipt.outcome, "accepted");
  return receipt.outcome === "accepted" ? receipt.revision : -1;
}

function receiptOfEvent(
  receipts: readonly CollectionReceipt[],
  eventId: string,
): CollectionReceipt {
  const found = receipts.find((receipt) => receipt.eventId === eventId);
  if (found === undefined) throw new Error(`missing receipt: ${eventId}`);
  return found;
}

function rejectReason(receipt: CollectionReceipt): string {
  return receipt.outcome === "rejected" ? receipt.reason : receipt.outcome;
}

describe("reduceCatalogEvents: 追加・更新・撤回・復帰", () => {
  it("追加 → 更新 → 撤回 → 古い put → 明示 restore を順に決める", () => {
    // 追加
    const added = step(genesis(), [chainEvent(1, "put")]);
    const addedReceipt = onlyReceipt(added.result);
    strictEqual(acceptedRevision(addedReceipt), 1);
    const sharedId = acceptedSharedId(added.result);
    strictEqual(added.result.entries.length, 1);
    strictEqual(added.result.state.origins.length, 1);

    // 更新（取得時に見た revision を expected にする）
    const updated = step(added.next, [
      chainEvent(2, "put", {
        expected: { kind: "revision", value: 1 },
        payload: { ...defaultPutPayload(), body: "更新後" },
      }),
    ]);
    strictEqual(acceptedRevision(onlyReceipt(updated.result)), 2);
    const updatedEntry = updated.result.entries[0];
    strictEqual(updatedEntry?.body, "更新後");

    // 撤回
    const withdrawn = step(updated.next, [
      chainEvent(3, "withdraw", { expected: { kind: "revision", value: 2 } }),
    ]);
    strictEqual(acceptedRevision(onlyReceipt(withdrawn.result)), 3);
    deepStrictEqual(withdrawn.result.state.tombstones, [
      { sharedId, revision: 3, eventId: makeUuid(503) },
    ]);
    strictEqual(
      catalogTombstoneFor(withdrawn.result.state, sharedId)?.revision,
      3,
    );

    // 古い revision を expected にした put は競合（updated の新旧では解決しない）
    const stale = step(withdrawn.next, [
      chainEvent(4, "put", { expected: { kind: "revision", value: 2 } }),
    ]);
    const staleReceipt = onlyReceipt(stale.result);
    strictEqual(staleReceipt.outcome, "conflict");
    strictEqual(
      staleReceipt.outcome === "conflict" ? staleReceipt.currentRevision : -1,
      3,
    );
    deepStrictEqual(stale.result.entries, withdrawn.result.entries);

    // 現 revision を expected にしても、put は tombstone を越えて復活できない
    const resurrect = step(withdrawn.next, [
      chainEvent(4, "put", { expected: { kind: "revision", value: 3 } }),
    ]);
    strictEqual(rejectReason(onlyReceipt(resurrect.result)), "tombstone");

    // 明示 restore だけが復帰する。本文は撤回前のまま残る。
    const restored = step(withdrawn.next, [
      chainEvent(4, "restore", { expected: { kind: "revision", value: 3 } }),
    ]);
    strictEqual(acceptedRevision(onlyReceipt(restored.result)), 4);
    deepStrictEqual(restored.result.state.tombstones, []);
    strictEqual(restored.result.entries[0]?.body, "更新後");
    strictEqual(
      resolveCatalogAlias(restored.result.state.aliases, sharedId),
      sharedId,
    );
  });

  it("撤回されていない項目への restore は成功にしない", () => {
    const added = step(genesis(), [chainEvent(1, "put")]);
    const restored = step(added.next, [
      chainEvent(2, "restore", { expected: { kind: "revision", value: 1 } }),
    ]);
    strictEqual(rejectReason(onlyReceipt(restored.result)), "tombstone");
    deepStrictEqual(restored.result.state.tombstones, []);
  });
});

describe("reduceCatalogEvents: 競合と順序", () => {
  it("2端末が同じ revision を更新すると後着は conflict になる", () => {
    const added = step(genesis(), [chainEvent(1, "put")]);
    const sharedId = acceptedSharedId(added.result);

    // 端末 A が revision 1 を見て更新（先着）
    const first = step(added.next, [
      chainEvent(2, "put", {
        expected: { kind: "revision", value: 1 },
        payload: { ...defaultPutPayload(), body: "A の更新" },
      }),
    ]);
    strictEqual(acceptedRevision(onlyReceipt(first.result)), 2);

    // 端末 B も revision 1 を見て更新（後着）。updated が新しくても競合。
    const second = step(first.next, [
      chainEvent(1, "put", {
        machineId: OTHER_MACHINE_ID,
        eventId: makeUuid(900),
        previousEventId: null,
        targetSharedId: sharedId,
        expected: { kind: "revision", value: 1 },
        payload: {
          ...defaultPutPayload(),
          body: "B の更新",
          updated: "2026-12-31T00:00:00Z",
        },
      }),
    ]);
    const receipt = onlyReceipt(second.result);
    strictEqual(receipt.outcome, "conflict");
    strictEqual(
      receipt.outcome === "conflict" ? receipt.currentRevision : -1,
      2,
    );
    strictEqual(second.result.entries[0]?.body, "A の更新");
  });

  it("連続する after-event を採用 revision に解決する", () => {
    const first = step(genesis(), [chainEvent(1, "put")]);
    strictEqual(acceptedRevision(onlyReceipt(first.result)), 1);
    const second = step(first.next, [
      chainEvent(2, "put", {
        expected: { kind: "after-event", eventId: makeUuid(501) },
      }),
    ]);
    strictEqual(acceptedRevision(onlyReceipt(second.result)), 2);
    const third = step(second.next, [
      chainEvent(3, "put", {
        expected: { kind: "after-event", eventId: makeUuid(502) },
      }),
    ]);
    strictEqual(acceptedRevision(onlyReceipt(third.result)), 3);
    strictEqual(third.result.entries[0]?.revision, 3);
  });

  it("順不同で届いても stream 内 sequence 順に処理する", () => {
    const events = [
      chainEvent(3, "put", {
        expected: { kind: "after-event", eventId: makeUuid(502) },
      }),
      chainEvent(1, "put"),
      chainEvent(2, "put", {
        expected: { kind: "after-event", eventId: makeUuid(501) },
      }),
    ];
    const run = step(genesis(), events);
    strictEqual(run.result.receipts.length, 3);
    deepStrictEqual(
      run.result.receipts.map((receipt) =>
        receipt.outcome === "accepted" ? receipt.revision : receipt.outcome,
      ),
      [1, 2, 3],
    );
    strictEqual(run.result.deferred.length, 0);
  });

  it("未到着の前件は deferred になり、到着した次の run で採用される", () => {
    const first = step(genesis(), [
      chainEvent(1, "put"),
      chainEvent(3, "put", {
        expected: { kind: "after-event", eventId: makeUuid(502) },
      }),
      chainEvent(4, "put", {
        expected: { kind: "after-event", eventId: makeUuid(503) },
      }),
    ]);
    strictEqual(first.result.receipts.length, 1);
    strictEqual(first.result.deferred.length, 2);
    deepStrictEqual(
      first.result.deferred.map((receipt) =>
        receipt.outcome === "deferred" ? receipt.missingEventId : "",
      ),
      [makeUuid(502), makeUuid(502)],
    );
    // deferred も公開するので hash は予約する。ただし採用済みとしては扱わない。
    deepStrictEqual(
      first.result.state.processedEvents.map((record) => record.eventId),
      [makeUuid(501), makeUuid(503), makeUuid(504)],
    );
    strictEqual(first.result.entries[0]?.revision, 1);

    // 未到着だった 2 が届く。deferred は公開済みだが、予約された hash のまま再評価する。
    const second = step(first.next, [
      chainEvent(2, "put", {
        expected: { kind: "after-event", eventId: makeUuid(501) },
      }),
    ]);
    strictEqual(second.result.deferred.length, 0);
    deepStrictEqual(
      second.result.receipts.map((receipt) =>
        receipt.outcome === "accepted" ? receipt.revision : receipt.outcome,
      ),
      [2, 3, 4],
    );
    deepStrictEqual(
      second.next.receipts.map((receipt) => receipt.outcome),
      ["accepted", "accepted", "accepted", "accepted"],
    );
    strictEqual(second.result.entries[0]?.revision, 4);
  });

  it("前件が conflict なら後続は predecessor-failed にする", () => {
    const added = step(genesis(), [chainEvent(1, "put")]);
    const failed = step(added.next, [
      // 既に共有項目があるので absent は競合
      chainEvent(2, "put", { expected: { kind: "absent" } }),
      chainEvent(3, "put", {
        expected: { kind: "after-event", eventId: makeUuid(502) },
      }),
    ]);
    const receipts = failed.result.receipts;
    strictEqual(receipts.length, 2);
    strictEqual(receipts[0]?.outcome, "conflict");
    strictEqual(receipts[1]?.outcome, "rejected");
    strictEqual(
      receipts[1]?.outcome === "rejected" ? receipts[1].reason : "",
      "predecessor-failed",
    );
  });

  it("同じ sequence の別 ID は sequence-reuse、前件の偽装は foreign-stream", () => {
    // 同じ run に同じ stream の同じ sequence が別 ID で並ぶ
    const reused = step(genesis(), [
      chainEvent(1, "put"),
      chainEvent(1, "put", { eventId: makeUuid(800) }),
    ]);
    strictEqual(reused.result.receipts.length, 2);
    strictEqual(
      rejectReason(
        reused.result.receipts[1] ?? {
          outcome: "deferred",
          eventId: "",
          missingEventId: "",
        },
      ),
      "sequence-reuse",
    );

    // previousEventId が同じ stream の sequence-1 と食い違う
    const forged = step(reused.next, [
      chainEvent(2, "put", {
        expected: { kind: "revision", value: 1 },
      }),
      chainEvent(3, "put", {
        expected: { kind: "revision", value: 2 },
        previousEventId: makeUuid(501),
      }),
    ]);
    strictEqual(forged.result.receipts.length, 2);
    const secondReceipt = forged.result.receipts[0];
    if (secondReceipt === undefined) throw new Error("missing receipt");
    strictEqual(acceptedRevision(secondReceipt), 2);
    strictEqual(
      rejectReason(
        forged.result.receipts[1] ?? {
          outcome: "deferred",
          eventId: "",
          missingEventId: "",
        },
      ),
      "foreign-stream",
    );
  });

  it("別宛先・別 policyHash の event は foreign-stream で拒否する", () => {
    const wrongDestination = reduceCatalogEvents({
      destinationId: DESTINATION,
      policyHash: POLICY_HASH,
      state: emptyCatalogState(),
      entries: [],
      receipts: [],
      events: [makePutEvent({ destination: "personal" })],
    });
    const wrongPolicy = reduceCatalogEvents({
      destinationId: DESTINATION,
      policyHash: POLICY_HASH,
      state: emptyCatalogState(),
      entries: [],
      receipts: [],
      events: [makePutEvent({ policyHash: "f".repeat(64) })],
    });
    for (const result of [wrongDestination, wrongPolicy]) {
      strictEqual(result.receipts.length, 1);
      strictEqual(
        rejectReason(
          result.receipts[0] ?? {
            outcome: "deferred",
            eventId: "",
            missingEventId: "",
          },
        ),
        "foreign-stream",
      );
      strictEqual(result.entries.length, 0);
    }
  });

  it("catalog に無い共有 ID への更新は unknown-origin", () => {
    const run = evaluate(genesis(), [
      chainEvent(1, "put", {
        targetSharedId: "L-0000000000ff",
        expected: { kind: "revision", value: 1 },
      }),
    ]);
    strictEqual(rejectReason(onlyReceipt(run)), "unknown-origin");
  });

  it("別 stream の sourceEntry を名乗る更新は前件の対応が取れず採用しない", () => {
    const added = step(genesis(), [chainEvent(1, "put")]);
    const sharedId = acceptedSharedId(added.result);
    const foreign = step(added.next, [
      makePutEvent({
        eventId: makeUuid(810),
        sequence: 2,
        previousEventId: makeUuid(501),
        sourceEntry: makeSourceEntry({ repoKey: "github.com/acme/site" }),
        targetSharedId: sharedId,
        expected: { kind: "revision", value: 1 },
      }),
    ]);
    // 前件 501 は別 stream の event。receipt が accepted でも根拠にしない。
    strictEqual(rejectReason(onlyReceipt(foreign.result)), "foreign-stream");
    deepStrictEqual(foreign.result.entries, added.result.entries);
  });
});

describe("reduceCatalogEvents: 処理済み履歴をまたぐ sequence の検証", () => {
  it("別プロセスの再評価でも同じ sequence の別 ID を拒否する", () => {
    const first = step(genesis(), [chainEvent(1, "put")]);
    // 2 回目の process 呼び出し。inbox は追記履歴なので 1 の event も届く。
    const second = step(first.next, [
      chainEvent(1, "put", { eventId: makeUuid(700) }),
    ]);
    strictEqual(rejectReason(onlyReceipt(second.result)), "sequence-reuse");
    deepStrictEqual(second.result.entries, first.result.entries);
    deepStrictEqual(second.result.state.origins, first.result.state.origins);
  });

  it("sequence を飛ばした前件参照は missing-predecessor", () => {
    const first = step(genesis(), [
      chainEvent(1, "put"),
      chainEvent(2, "put", { expected: { kind: "revision", value: 1 } }),
    ]);
    strictEqual(first.result.receipts.length, 2);
    const run = step(first.next, [
      // sequence 3 を飛ばして 4 が、前件に 2 を指す
      chainEvent(4, "put", {
        previousEventId: makeUuid(502),
        expected: { kind: "revision", value: 2 },
      }),
    ]);
    strictEqual(rejectReason(onlyReceipt(run.result)), "missing-predecessor");
    deepStrictEqual(run.result.entries, first.result.entries);
  });

  it("履歴に前件の event が無ければ receipt を信頼せず保留する", () => {
    const first = step(genesis(), [
      chainEvent(1, "put"),
      chainEvent(2, "put", { expected: { kind: "revision", value: 1 } }),
    ]);
    strictEqual(first.result.receipts.length, 2);
    // inbox の履歴から前件 (sequence 2) を落として評価する。
    const truncated: Generation = {
      ...first.next,
      history: [chainEvent(1, "put")],
    };
    const run = evaluate(truncated, [
      chainEvent(3, "put", {
        previousEventId: makeUuid(502),
        expected: { kind: "revision", value: 2 },
      }),
    ]);
    strictEqual(run.receipts.length, 0);
    strictEqual(run.deferred.length, 1);
    deepStrictEqual(run.deferred, [
      {
        outcome: "deferred",
        eventId: makeUuid(503),
        missingEventId: makeUuid(502),
      },
    ]);
    deepStrictEqual(run.entries, first.result.entries);
  });

  it("前件が deferred のままなら後続も未到着の ID で保留する", () => {
    const first = step(genesis(), [
      chainEvent(2, "put", {
        previousEventId: makeUuid(501),
        expected: { kind: "after-event", eventId: makeUuid(501) },
      }),
      chainEvent(3, "put", {
        expected: { kind: "after-event", eventId: makeUuid(502) },
      }),
    ]);
    deepStrictEqual(
      first.result.deferred.map((receipt) =>
        receipt.outcome === "deferred" ? receipt.missingEventId : "",
      ),
      [makeUuid(501), makeUuid(501)],
    );
    strictEqual(first.result.receipts.length, 0);
    strictEqual(first.result.entries.length, 0);
  });

  it("別 stream の採用済み receipt だけを根拠にせず保留する", () => {
    const first = step(genesis(), [chainEvent(1, "put")]);
    const sharedId = acceptedSharedId(first.result);
    // 前件の event も履歴も渡さない（別 stream の receipt だけが存在する）。
    const run = evaluate(first.next, [
      makePutEvent({
        eventId: makeUuid(710),
        sequence: 2,
        previousEventId: makeUuid(501),
        sourceEntry: makeSourceEntry({ machineId: OTHER_MACHINE_ID }),
        targetSharedId: sharedId,
        expected: { kind: "revision", value: 1 },
      }),
    ]);
    strictEqual(run.receipts.length, 0);
    deepStrictEqual(run.deferred, [
      {
        outcome: "deferred",
        eventId: makeUuid(710),
        missingEventId: makeUuid(501),
      },
    ]);
    deepStrictEqual(run.entries, first.result.entries);
  });

  it("通り過ぎた sequence へ戻る event は regression", () => {
    const first = step(genesis(), [
      chainEvent(1, "put"),
      chainEvent(2, "put", { expected: { kind: "revision", value: 1 } }),
      chainEvent(3, "put", { expected: { kind: "revision", value: 2 } }),
    ]);
    strictEqual(first.result.receipts.length, 3);
    const firstReceipt = first.result.receipts[0];
    if (firstReceipt?.outcome !== "accepted")
      throw new Error("missing accepted receipt");
    const sharedId = firstReceipt.sharedId;
    // sequence 2 の event を履歴から落としたうえで、同じ sequence 2 を別 ID で送る。
    const run = evaluate(first.next, [
      chainEvent(1, "put"),
      chainEvent(3, "put", { expected: { kind: "revision", value: 2 } }),
      chainEvent(2, "put", {
        eventId: makeUuid(720),
        targetSharedId: sharedId,
        expected: { kind: "revision", value: 1 },
      }),
    ]);
    strictEqual(run.replayed.length, 2);
    strictEqual(rejectReason(onlyReceipt(run)), "regression");
  });

  it("after-event が別の共有項目を指す後続は採用しない", () => {
    const first = step(genesis(), [
      chainEvent(1, "put"),
      makePutEvent({
        eventId: makeUuid(601),
        sequence: 1,
        previousEventId: null,
        sourceEntry: makeSourceEntry({ machineId: OTHER_MACHINE_ID }),
      }),
    ]);
    strictEqual(first.result.receipts.length, 2);
    const ownSharedId = acceptedSharedId(
      evaluate(genesis(), [chainEvent(1, "put")]),
    );
    const otherEntry = first.result.entries.find(
      (entry) => entry.sharedId !== ownSharedId,
    );
    if (otherEntry === undefined) throw new Error("missing second entry");
    const run = step(first.next, [
      // 前件は自 stream の採用済み event だが、対象は別の共有項目。
      chainEvent(2, "put", {
        previousEventId: makeUuid(501),
        expected: { kind: "after-event", eventId: makeUuid(501) },
        targetSharedId: otherEntry.sharedId,
      }),
    ]);
    strictEqual(rejectReason(onlyReceipt(run.result)), "foreign-stream");
    deepStrictEqual(run.result.entries, first.result.entries);
  });

  it("採用済みの sequence を後から届いた小さい ID が奪わず、正当な後続を汚染しない", () => {
    // 1 回目: ID900 だけが届き、sequence 1 を採用する。
    const winner = chainEvent(1, "put", { eventId: makeUuid(900) });
    const first = step(genesis(), [winner]);
    const sharedId = acceptedSharedId(first.result);
    const winnerReceipt = onlyReceipt(first.result);

    // 2 回目: 履歴全体 + 偽の sequence 1（より小さい ID100）+ 正当な sequence 2。
    const forged = chainEvent(1, "put", {
      eventId: makeUuid(100),
      payload: { ...defaultPutPayload(), body: "偽の初回" },
    });
    const next = chainEvent(2, "put", {
      previousEventId: makeUuid(900),
      expected: { kind: "after-event", eventId: makeUuid(900) },
      payload: { ...defaultPutPayload(), body: "正当な更新" },
    });
    const run = step(first.next, [forged, next]);

    // 偽の event は sequence-reuse で拒否し、採用済みの receipt は変えない。
    strictEqual(run.result.receipts.length, 2);
    strictEqual(
      rejectReason(receiptOfEvent(run.result.receipts, makeUuid(100))),
      "sequence-reuse",
    );
    deepStrictEqual(run.result.replayed, [winnerReceipt]);
    // 正当な後続は採用される（前件が偽の ID に置き換わっていない）。
    const accepted = receiptOfEvent(run.result.receipts, makeUuid(502));
    strictEqual(accepted.outcome, "accepted");
    strictEqual(accepted.outcome === "accepted" ? accepted.revision : -1, 2);
    strictEqual(
      accepted.outcome === "accepted" ? accepted.sharedId : "",
      sharedId,
    );
    strictEqual(run.result.entries[0]?.body, "正当な更新");
    strictEqual(run.result.entries[0]?.revision, 2);
    // 偽の event の ID では何も採用されていない。
    strictEqual(
      run.next.receipts.some(
        (receipt) =>
          receipt.eventId === makeUuid(100) && receipt.outcome === "accepted",
      ),
      false,
    );
    strictEqual(run.result.state.origins.length, 1);

    // 拒否された重複は再送でも同じ終端 receipt を返し、正本を変えない。
    const replay = step(run.next, [forged]);
    strictEqual(replay.result.receipts.length, 0);
    strictEqual(replay.result.unstored.length, 0);
    deepStrictEqual(
      rejectReason(receiptOfEvent(replay.result.replayed, makeUuid(100))),
      "sequence-reuse",
    );
    strictEqual(replay.result.replayed.length, 3);
    deepStrictEqual(replay.result.entries, run.result.entries);
    deepStrictEqual(replay.result.state, run.result.state);
  });

  it("拒否済みの sequence-reuse の記録は、後の run で前件の勝者にならない", () => {
    // 1 回目: ID900 が sequence 1 を採用する。
    const winner = chainEvent(1, "put", { eventId: makeUuid(900) });
    const first = step(genesis(), [winner]);
    const sharedId = acceptedSharedId(first.result);

    // 2 回目: 同じ sequence 1 を名乗る ID700 が届き、sequence-reuse で確定する。
    const duplicate = chainEvent(1, "put", {
      eventId: makeUuid(700),
      payload: { ...defaultPutPayload(), body: "重複" },
    });
    const rejected = step(first.next, [duplicate]);
    strictEqual(rejectReason(onlyReceipt(rejected.result)), "sequence-reuse");
    const duplicateReceipt = onlyReceipt(rejected.result);

    // 3 回目: 拒否済みの記録が履歴に残っていても、正当な後続は採用される。
    const run = step(rejected.next, [
      chainEvent(2, "put", {
        previousEventId: makeUuid(900),
        expected: { kind: "after-event", eventId: makeUuid(900) },
      }),
    ]);
    const receipt = onlyReceipt(run.result);
    strictEqual(receipt.outcome, "accepted");
    strictEqual(
      receipt.outcome === "accepted" ? receipt.sharedId : "",
      sharedId,
    );
    strictEqual(run.result.entries[0]?.revision, 2);
    // 拒否済みの終端 receipt は不変のまま残る。
    deepStrictEqual(
      receiptOfEvent(run.next.receipts, makeUuid(700)),
      duplicateReceipt,
    );
    strictEqual(run.result.state.origins.length, 1);
  });

  it("未処理同士の同じ sequence の衝突は入力順によらず決定的に 1 件を残す", () => {
    const low = chainEvent(1, "put", {
      eventId: makeUuid(120),
      payload: { ...defaultPutPayload(), body: "小さい ID" },
    });
    const high = chainEvent(1, "put", {
      eventId: makeUuid(920),
      payload: { ...defaultPutPayload(), body: "大きい ID" },
    });
    const forward = evaluate(genesis(), [low, high]);
    const backward = evaluate(genesis(), [high, low]);
    for (const run of [forward, backward]) {
      strictEqual(run.receipts.length, 2);
      const first = run.receipts[0];
      const second = run.receipts[1];
      strictEqual(first?.eventId, makeUuid(120));
      strictEqual(first?.outcome, "accepted");
      strictEqual(rejectReason(second ?? low), "sequence-reuse");
      strictEqual(run.entries.length, 1);
      strictEqual(run.entries[0]?.body, "小さい ID");
    }
    deepStrictEqual(forward.entries, backward.entries);
    deepStrictEqual(forward.state, backward.state);
    deepStrictEqual(forward.receipts, backward.receipts);
  });

  it("循環する前件参照は cycle とし、上限で繰り越した event 経由でも採用しない", () => {
    const cyclicA = makePutEvent({
      eventId: makeUuid(801),
      sequence: 2,
      previousEventId: makeUuid(802),
      expected: { kind: "revision", value: 1 },
    });
    const cyclicB = makePutEvent({
      eventId: makeUuid(802),
      sequence: 3,
      previousEventId: makeUuid(801),
      expected: { kind: "revision", value: 2 },
    });
    const whole = evaluate(genesis(), [cyclicA, cyclicB]);
    strictEqual(whole.receipts.length, 2);
    deepStrictEqual(
      whole.receipts.map((receipt) => rejectReason(receipt)),
      ["cycle", "cycle"],
    );
    strictEqual(whole.entries.length, 0);

    // 上限 1 件で 2 件目（前件）を繰り越しても、索引には載っているので採用しない。
    const capped = evaluate(genesis(), [cyclicA, cyclicB], 1);
    strictEqual(capped.receipts.length, 1);
    strictEqual(
      rejectReason(
        capped.receipts[0] ?? {
          outcome: "deferred",
          eventId: "",
          missingEventId: "",
        },
      ),
      "cycle",
    );
    deepStrictEqual(
      capped.skipped.map((event) => event.eventId),
      [makeUuid(802)],
    );
    strictEqual(capped.entries.length, 0);
  });
});

describe("reduceCatalogEvents: 再送・衝突・上限", () => {
  it("同じ ID・同じ内容の再送は同じ receipt を返し、正本を変えない", () => {
    const first = step(genesis(), [chainEvent(1, "put")]);
    const accepted = onlyReceipt(first.result);

    const again = evaluate(first.next, first.next.history);
    strictEqual(again.receipts.length, 0);
    strictEqual(again.deferred.length, 0);
    strictEqual(again.replayed.length, 1);
    deepStrictEqual(again.replayed[0], accepted);
    deepStrictEqual(again.entries, first.next.entries);
    deepStrictEqual(again.state, first.next.state);
  });

  it("同じ ID で内容が違う受信は rejected (hash-mismatch) にし、receipt を増やさない", () => {
    const first = step(genesis(), [chainEvent(1, "put")]);
    const tampered = chainEvent(1, "put", {
      payload: { ...defaultPutPayload(), body: "差し替え" },
    });
    const run = evaluate(first.next, [tampered]);
    strictEqual(run.receipts.length, 0);
    strictEqual(run.unstored.length, 1);
    strictEqual(
      run.unstored[0]?.outcome === "rejected" ? run.unstored[0].reason : "",
      "hash-mismatch",
    );
    deepStrictEqual(run.entries, first.next.entries);
    deepStrictEqual(run.state, first.next.state);
  });

  it("未処理の同じ batch に同じ ID で違う内容が並んだら、入力順によらず両方受け付けない", () => {
    const genuine = chainEvent(1, "put");
    const tampered = chainEvent(1, "put", {
      payload: { ...defaultPutPayload(), body: "差し替え" },
    });
    const forward = evaluate(genesis(), [genuine, tampered]);
    const backward = evaluate(genesis(), [tampered, genuine]);
    for (const run of [forward, backward]) {
      strictEqual(run.receipts.length, 0);
      strictEqual(run.deferred.length, 0);
      strictEqual(run.unstored.length, 2);
      deepStrictEqual(
        run.unstored.map((receipt) => rejectReason(receipt)),
        ["hash-mismatch", "hash-mismatch"],
      );
      strictEqual(run.entries.length, 0);
      deepStrictEqual(run.state.processedEvents, []);
    }
    deepStrictEqual(forward.entries, backward.entries);
    deepStrictEqual(forward.state, backward.state);
    deepStrictEqual(forward.unstored, backward.unstored);
  });

  it("処理済みの event は終端 receipt を保ったまま衝突だけを報告する", () => {
    const first = step(genesis(), [chainEvent(1, "put")]);
    const accepted = onlyReceipt(first.result);
    const tampered = chainEvent(1, "put", {
      payload: { ...defaultPutPayload(), body: "差し替え" },
    });
    const run = evaluate(first.next, [tampered, chainEvent(1, "put")]);
    strictEqual(run.receipts.length, 0);
    strictEqual(run.unstored.length, 1);
    deepStrictEqual(run.replayed, [accepted]);
    deepStrictEqual(run.entries, first.next.entries);
    deepStrictEqual(run.state, first.next.state);
  });

  it("deferred の再評価で結果が変わらなければ再公開しない", () => {
    const first = step(genesis(), [
      chainEvent(3, "put", {
        previousEventId: makeUuid(502),
        expected: { kind: "after-event", eventId: makeUuid(502) },
      }),
    ]);
    strictEqual(first.result.deferred.length, 1);
    const again = evaluate(first.next, first.next.history);
    strictEqual(again.receipts.length, 0);
    strictEqual(again.deferred.length, 0);
    strictEqual(again.replayed.length, 1);
    deepStrictEqual(again.replayed[0], first.result.deferred[0]);
    deepStrictEqual(
      again.state.processedEvents,
      first.next.state.processedEvents,
    );
  });

  it("上限を超えた event は skipped として次回へ繰り越す", () => {
    const events: CollectionEvent[] = [];
    for (let sequence = 1; sequence <= 105; sequence += 1) {
      events.push(
        chainEvent(sequence, "put", {
          expected:
            sequence === 1
              ? { kind: "absent" }
              : { kind: "after-event", eventId: makeUuid(500 + sequence - 1) },
        }),
      );
    }
    const first = step(genesis(), events);
    strictEqual(first.result.receipts.length, 100);
    strictEqual(first.result.skipped.length, 5);
    strictEqual(first.result.entries[0]?.revision, 100);
    strictEqual(first.result.deferred.length, 0);

    const second = step(first.next, events);
    strictEqual(second.result.receipts.length, 5);
    strictEqual(second.result.replayed.length, 100);
    strictEqual(second.result.skipped.length, 0);
    strictEqual(second.result.entries[0]?.revision, 105);
  });

  it("固定上限を超える指定（>100 / NaN / Infinity）でも 100 件を超えない", () => {
    const events: CollectionEvent[] = [];
    for (let sequence = 1; sequence <= 105; sequence += 1) {
      events.push(
        chainEvent(sequence, "put", {
          expected:
            sequence === 1
              ? { kind: "absent" }
              : { kind: "after-event", eventId: makeUuid(500 + sequence - 1) },
        }),
      );
    }
    for (const maxEvents of [1000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const run = evaluate(genesis(), events, maxEvents);
      strictEqual(run.receipts.length, 100);
      strictEqual(run.skipped.length, 5);
    }
    // 0 や負値は 1 件として扱う（何も処理しない状態にしない）。
    strictEqual(evaluate(genesis(), events, 0).receipts.length, 1);
    strictEqual(evaluate(genesis(), events, -5).receipts.length, 1);
  });

  it("同じ sourceEntry の初回 put を重ねても共有 ID を二重に作らない", () => {
    const first = step(genesis(), [chainEvent(1, "put")]);
    const duplicate = step(first.next, [
      chainEvent(2, "put", {
        eventId: makeUuid(820),
        expected: { kind: "absent" },
      }),
    ]);
    const receipt = onlyReceipt(duplicate.result);
    strictEqual(receipt.outcome, "conflict");
    strictEqual(duplicate.result.entries.length, 1);
    strictEqual(duplicate.result.state.origins.length, 1);
  });
});

describe("deriveSharedId", () => {
  it("同じ seed からは同じ ID を作り、使用済みなら決定的に再割当する", () => {
    const seed = `${DESTINATION}/${makeUuid(1)}/${REPO_KEY}/L-000000000001`;
    const first = deriveSharedId(seed, new Set<string>());
    strictEqual(first.length, 14);
    ok(/^L-[0-9a-f]{12}$/.test(first));
    strictEqual(deriveSharedId(seed, new Set<string>()), first);
    const reassigned = deriveSharedId(seed, new Set<string>([first]));
    strictEqual(reassigned.length, 14);
    ok(reassigned !== first);
  });
});

describe("unknown schema は J1 の parse で止まる", () => {
  it("未知 version の event は reducer へ渡る前に拒否される", () => {
    const parsed = parseCollectionEvent({
      ...makePutEvent(),
      version: 2,
    });
    strictEqual(parsed.ok, false);
    strictEqual(parsed.ok === false ? parsed.reason : "", "unknown-version");
  });
});
