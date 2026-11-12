import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  type CatalogSnapshot,
  catalogTombstoneFor,
} from "../../lib/agent-collection/catalog-format.ts";
import {
  buildCatalogTreeRecords,
  clampByteLimit,
  collectDestination,
  type CollectResult,
} from "../../lib/agent-collection/collector.ts";
import { serializeCollectionEvent } from "../../lib/agent-collection/events.ts";
import {
  learningsInboxBranch,
  learningsInboxEventPath,
} from "../../lib/agent-collection/paths.ts";
import {
  emptyCatalogState,
  reduceCatalogEvents,
} from "../../lib/agent-collection/reducer.ts";
import {
  parseCatalogTree,
  parseInboxTree,
  type CatalogTreeError,
} from "../../lib/agent-collection/remote-tree.ts";
import {
  CATALOG_MAX_BYTES,
  LEARNINGS_CATALOG_BRANCH,
  MAX_EVENTS_PER_RUN,
  RECEIVE_MAX_BYTES,
  type CollectionEvent,
  type CollectionGitTransport,
  type CollectionReceipt,
  type DestinationRef,
  type PublishTreeRequest,
  type ReadRefRequest,
  type ReadTreeRequest,
  type RemoteTreeRecord,
} from "../../lib/agent-collection/types.ts";
import {
  MACHINE_ID,
  OTHER_MACHINE_ID,
  POLICY_HASH,
  defaultPutPayload,
  makePutEvent,
  makeRestoreEvent,
  makeSourceEntry,
  makeUuid,
  makeWithdrawEvent,
} from "../support/agent-collection-fixtures.ts";

const DESTINATION: DestinationRef = {
  id: "acme",
  repo: "github.com/different-org/knowledge",
  authProfile: "acme",
  policyHash: POLICY_HASH,
};

const CATALOG_REF = LEARNINGS_CATALOG_BRANCH;

function record(path: string, text: string): RemoteTreeRecord {
  return { path, mode: "100644", bytes: Buffer.from(text, "utf8") };
}

type StoredTree = { tip: string; records: readonly RemoteTreeRecord[] };

/**
 * J1 の CollectionGitTransport を差し替える。publishTree は expectedTip に対する
 * fast-forward だけを行い、公開する tree は毎回 parseCatalogTree で往復させる
 * （catalog として読めない tree を「公開できた」ことにしない）。
 */
type FakeTransport = {
  transport: CollectionGitTransport;
  trees: Map<string, StoredTree>;
  publishes: PublishTreeRequest[];
  refReads: ReadRefRequest[];
  treeReads: ReadTreeRequest[];
  /** publish の直前に 1 度だけ呼ぶ（別 collector の公開を再現する）。 */
  beforePublish: (() => void)[];
  /** publish を失敗させる挙動（先頭から 1 度ずつ使う）。 */
  failures: ("io" | "auth")[];
  commit: (ref: string, records: readonly RemoteTreeRecord[]) => string;
};

function createTransport(): FakeTransport {
  let counter = 0;
  const nextTip = (): string => {
    counter += 1;
    return counter.toString(16).padStart(40, "0");
  };
  const trees = new Map<string, StoredTree>();
  const publishes: PublishTreeRequest[] = [];
  const refReads: ReadRefRequest[] = [];
  const treeReads: ReadTreeRequest[] = [];
  const beforePublish: (() => void)[] = [];
  const failures: ("io" | "auth")[] = [];

  const commit = (
    ref: string,
    records: readonly RemoteTreeRecord[],
  ): string => {
    const tip = nextTip();
    trees.set(ref, { tip, records });
    return tip;
  };

  const transport: CollectionGitTransport = {
    readRef: async (request) => {
      refReads.push(request);
      const stored = trees.get(request.ref);
      if (stored === undefined)
        return { ok: false, error: { kind: "missing-ref", ref: request.ref } };
      return { ok: true, value: { ref: request.ref, tip: stored.tip } };
    },
    listInboxes: async () => ({
      ok: false,
      error: { kind: "io", operation: "listInboxes", reason: "unused" },
    }),
    readTree: async (request) => {
      treeReads.push(request);
      const stored = trees.get(request.ref);
      if (stored === undefined || stored.tip !== request.tip)
        return { ok: false, error: { kind: "missing-ref", ref: request.ref } };
      const size = stored.records.reduce(
        (total, entry) => total + entry.bytes.byteLength,
        0,
      );
      if (size > request.maxBytes)
        return {
          ok: false,
          error: {
            kind: "capacity-exceeded",
            limit: request.maxBytes,
            actual: size,
          },
        };
      return {
        ok: true,
        value: { ref: request.ref, tip: stored.tip, records: stored.records },
      };
    },
    publishTree: async (request) => {
      publishes.push(request);
      const hook = beforePublish.shift();
      if (hook !== undefined) hook();
      const stored = trees.get(request.ref);
      const actualTip = stored?.tip ?? null;
      if (actualTip !== request.expectedTip) {
        return {
          ok: false,
          error: {
            kind: "conflict",
            ref: request.ref,
            expectedTip: request.expectedTip,
            actualTip: actualTip ?? "0".repeat(40),
          },
        };
      }
      const failure = failures.shift();
      if (failure === "io")
        return {
          ok: false,
          error: {
            kind: "io",
            operation: "publishTree",
            reason: "transport down",
          },
        };
      if (failure === "auth") return { ok: false, error: { kind: "auth" } };
      const tip = nextTip();
      // 公開する tree は実 parse で往復させる（entries/state/receipts の対応込み）。
      const parsed = parseCatalogTree({
        destinationId: request.destinationId,
        ref: request.ref,
        tip,
        records: request.records,
      });
      if (!parsed.ok)
        throw new Error(
          `published tree is not a valid catalog: ${JSON.stringify(
            parsed.error satisfies CatalogTreeError,
          )}`,
        );
      trees.set(request.ref, { tip, records: request.records });
      return { ok: true, value: { ref: request.ref, tip } };
    },
  };

  return {
    transport,
    trees,
    publishes,
    refReads,
    treeReads,
    beforePublish,
    failures,
    commit,
  };
}

/** inbox に event を置く（追記のみ。呼ぶたびに全履歴を置き直す）。 */
function seedInbox(
  fake: FakeTransport,
  machineId: string,
  events: readonly CollectionEvent[],
): void {
  const branch = learningsInboxBranch(machineId);
  if (!branch.ok) throw new Error(`bad machine id: ${machineId}`);
  const records: RemoteTreeRecord[] = [];
  for (const event of events) {
    const path = learningsInboxEventPath(machineId, event.eventId);
    if (!path.ok) throw new Error("bad inbox path");
    records.push(record(path.path, serializeCollectionEvent(event)));
  }
  const parsed = parseInboxTree({
    destinationId: DESTINATION.id,
    ref: branch.branch,
    machineId,
    records,
  });
  if (!parsed.ok)
    throw new Error(`inbox fixture invalid: ${JSON.stringify(parsed.error)}`);
  fake.commit(branch.branch, records);
}

/** 公開済み catalog を実 parse で読み戻す。 */
function catalog(fake: FakeTransport): CatalogSnapshot {
  const stored = fake.trees.get(CATALOG_REF);
  if (stored === undefined) throw new Error("catalog is not published");
  const parsed = parseCatalogTree({
    destinationId: DESTINATION.id,
    ref: CATALOG_REF,
    tip: stored.tip,
    records: stored.records,
  });
  if (!parsed.ok)
    throw new Error(
      `published catalog is invalid: ${JSON.stringify(parsed.error)}`,
    );
  return parsed.snapshot;
}

function collect(
  fake: FakeTransport,
  inboxMachines: readonly string[],
  limits: { maxEvents?: number; maxCatalogBytes?: number } = {},
): Promise<CollectResult> {
  return collectDestination({
    destination: DESTINATION,
    transport: fake.transport,
    inboxMachines,
    ...(limits.maxEvents === undefined ? {} : { maxEvents: limits.maxEvents }),
    ...(limits.maxCatalogBytes === undefined
      ? {}
      : { maxCatalogBytes: limits.maxCatalogBytes }),
  });
}

/** 別 collector が同じ inbox から作る公開 tree（競合の再現に使う）。 */
function recordsFromEvents(
  events: readonly CollectionEvent[],
): readonly RemoteTreeRecord[] {
  const reduced = reduceCatalogEvents({
    destinationId: DESTINATION.id,
    policyHash: DESTINATION.policyHash,
    state: emptyCatalogState(),
    entries: [],
    receipts: [],
    events,
  });
  const build = buildCatalogTreeRecords(null, reduced.entries, reduced.state, [
    ...reduced.receipts,
    ...reduced.deferred,
  ]);
  if (!build.ok) throw new Error("could not build the other collector tree");
  return build.records;
}

function receiptOf(
  receipts: readonly CollectionReceipt[],
  eventId: string,
): CollectionReceipt {
  const found = receipts.find((receipt) => receipt.eventId === eventId);
  if (found === undefined) throw new Error(`missing receipt: ${eventId}`);
  return found;
}

function outcomeOf(receipt: CollectionReceipt): string {
  return receipt.outcome === "accepted"
    ? `accepted:${receipt.revision}:${receipt.sharedId}`
    : receipt.outcome === "rejected"
      ? `rejected:${receipt.reason}`
      : receipt.outcome;
}

function published(
  result: CollectResult,
): Extract<CollectResult, { kind: "published" }> {
  if (result.kind !== "published")
    throw new Error(`expected published, got ${JSON.stringify(result)}`);
  return result;
}

/** 1 本の連続した chain（sequence 1..count）。 */
function chainEvents(count: number, machineId = MACHINE_ID): CollectionEvent[] {
  const events: CollectionEvent[] = [];
  let previousEventId: string | null = null;
  for (let sequence = 1; sequence <= count; sequence += 1) {
    const eventId = makeUuid(1000 + sequence);
    events.push(
      makePutEvent({
        eventId,
        sequence,
        previousEventId,
        sourceEntry: makeSourceEntry({ machineId }),
        expected:
          sequence === 1
            ? { kind: "absent" }
            : { kind: "after-event", eventId: previousEventId ?? "" },
        payload: { ...defaultPutPayload(), body: `本文 ${sequence}` },
      }),
    );
    previousEventId = eventId;
  }
  return events;
}

describe("collectDestination: 公開と往復", () => {
  it("終端 receipt を公開し、撤回・復帰でも本文と receipt を保つ", async () => {
    const fake = createTransport();
    const added = makePutEvent({
      eventId: makeUuid(101),
      sequence: 1,
      previousEventId: null,
      payload: { ...defaultPutPayload(), body: "撤回しても残る本文" },
    });

    seedInbox(fake, MACHINE_ID, [added]);
    const first = published(await collect(fake, [MACHINE_ID]));
    strictEqual(first.receipts.length, 1);
    strictEqual(
      outcomeOf(receiptOf(first.receipts, added.eventId)).startsWith(
        "accepted:1:",
      ),
      true,
    );
    const sharedId = catalog(fake).entries[0]?.sharedId ?? "";
    ok(sharedId.startsWith("L-"));
    strictEqual(catalog(fake).state.processedEvents.length, 1);

    // 撤回。body は catalog に残り、tombstone だけが非表示を担う。
    const withdrawn = makeWithdrawEvent({
      eventId: makeUuid(102),
      sequence: 2,
      previousEventId: added.eventId,
      expected: { kind: "revision", value: 1 },
    });
    seedInbox(fake, MACHINE_ID, [added, withdrawn]);
    const second = published(await collect(fake, [MACHINE_ID]));
    strictEqual(
      outcomeOf(receiptOf(second.receipts, withdrawn.eventId)).startsWith(
        "accepted:2:",
      ),
      true,
    );
    const withdrawnSnapshot = catalog(fake);
    strictEqual(withdrawnSnapshot.entries[0]?.body, "撤回しても残る本文");
    deepStrictEqual(withdrawnSnapshot.state.tombstones, [
      { sharedId, revision: 2, eventId: withdrawn.eventId },
    ]);
    strictEqual(
      catalogTombstoneFor(withdrawnSnapshot.state, sharedId)?.revision,
      2,
    );
    // 既存の終端 receipt はそのまま残る。
    deepStrictEqual(receiptOf(withdrawnSnapshot.receipts, added.eventId), {
      outcome: "accepted",
      eventId: added.eventId,
      sharedId,
      revision: 1,
    });

    // 明示 restore。撤回前の本文で復帰する。
    const restored = makeRestoreEvent({
      eventId: makeUuid(103),
      sequence: 3,
      previousEventId: withdrawn.eventId,
      expected: { kind: "revision", value: 2 },
    });
    seedInbox(fake, MACHINE_ID, [added, withdrawn, restored]);
    const third = published(await collect(fake, [MACHINE_ID]));
    strictEqual(
      outcomeOf(receiptOf(third.receipts, restored.eventId)).startsWith(
        "accepted:3:",
      ),
      true,
    );
    const restoredSnapshot = catalog(fake);
    deepStrictEqual(restoredSnapshot.state.tombstones, []);
    strictEqual(restoredSnapshot.entries[0]?.body, "撤回しても残る本文");
    strictEqual(restoredSnapshot.entries[0]?.revision, 3);
    strictEqual(restoredSnapshot.receipts.length, 3);
  });

  it("publish が成功するまで accepted を報告しない", async () => {
    const fake = createTransport();
    const event = makePutEvent({ eventId: makeUuid(201) });
    seedInbox(fake, MACHINE_ID, [event]);

    fake.failures.push("io");
    const failed = await collect(fake, [MACHINE_ID]);
    strictEqual(failed.kind, "failed");
    strictEqual(failed.kind === "failed" ? failed.reason : "", "io");
    strictEqual(fake.trees.has(CATALOG_REF), false);

    // 再起動後、同じ inbox から 1 度だけ採用する（revision を二重に進めない）。
    const restarted = published(await collect(fake, [MACHINE_ID]));
    strictEqual(restarted.previousTip, null);
    strictEqual(restarted.receipts.length, 1);
    strictEqual(catalog(fake).entries[0]?.revision, 1);

    // 3 回目は何も変わらないので公開しない（no-change の冪等性）。
    const idle = await collect(fake, [MACHINE_ID]);
    strictEqual(idle.kind, "idle");
    strictEqual(idle.kind === "idle" ? idle.reason : "", "nothing-to-publish");
    strictEqual(fake.publishes.length, 2);
    strictEqual(catalog(fake).entries[0]?.revision, 1);
  });

  it("inbox が空なら idle で何も公開しない", async () => {
    const fake = createTransport();
    const result = await collect(fake, [MACHINE_ID]);
    strictEqual(result.kind, "idle");
    strictEqual(result.kind === "idle" ? result.reason : "", "no-events");
    strictEqual(fake.publishes.length, 0);
  });
});

describe("collectDestination: deferred の公開と再評価", () => {
  it("deferred だけの batch でも receipt を公開し、未到着 ID を示す", async () => {
    const fake = createTransport();
    const first = makePutEvent({
      eventId: makeUuid(301),
      sequence: 1,
      previousEventId: null,
    });
    const missing = makeUuid(302);
    const third = makePutEvent({
      eventId: makeUuid(303),
      sequence: 3,
      previousEventId: missing,
      expected: { kind: "after-event", eventId: missing },
      payload: { ...defaultPutPayload(), body: "前件待ち" },
    });

    seedInbox(fake, MACHINE_ID, [first, third]);
    const result = published(await collect(fake, [MACHINE_ID]));
    strictEqual(result.receipts.length, 1);
    strictEqual(result.deferred.length, 1);
    strictEqual(
      result.deferred[0]?.outcome === "deferred"
        ? result.deferred[0].missingEventId
        : "",
      missing,
    );

    // 公開された catalog から未到着 ID が読める（status が示せる）。
    const snapshot = catalog(fake);
    deepStrictEqual(receiptOf(snapshot.receipts, third.eventId), {
      outcome: "deferred",
      eventId: third.eventId,
      missingEventId: missing,
    });
    ok(
      snapshot.state.processedEvents.some(
        (record) => record.eventId === third.eventId,
      ),
    );

    // 再起動しても結果が変わらないなら再公開しない。
    const again = await collect(fake, [MACHINE_ID]);
    strictEqual(again.kind, "idle");
    strictEqual(
      again.kind === "idle" ? again.reason : "",
      "nothing-to-publish",
    );
    strictEqual(again.kind === "idle" ? again.replayed.length : -1, 2);
    strictEqual(fake.publishes.length, 1);

    // 未到着の 2 が届いたら deferred を accepted に置換する。
    const second = makePutEvent({
      eventId: missing,
      sequence: 2,
      previousEventId: first.eventId,
      expected: { kind: "revision", value: 1 },
    });
    seedInbox(fake, MACHINE_ID, [first, second, third]);
    const arrived = published(await collect(fake, [MACHINE_ID]));
    strictEqual(arrived.deferred.length, 0);
    strictEqual(
      outcomeOf(receiptOf(arrived.receipts, third.eventId)).startsWith(
        "accepted:3:",
      ),
      true,
    );
    const afterArrival = catalog(fake);
    strictEqual(
      receiptOf(afterArrival.receipts, third.eventId).outcome,
      "accepted",
    );
    strictEqual(afterArrival.entries[0]?.revision, 3);
    // 先の終端 receipt はそのまま（不変）。
    deepStrictEqual(receiptOf(afterArrival.receipts, first.eventId), {
      outcome: "accepted",
      eventId: first.eventId,
      sharedId: afterArrival.entries[0]?.sharedId,
      revision: 1,
    });
  });

  it("前件が拒否されたら deferred を predecessor-failed で置換する", async () => {
    const fake = createTransport();
    const first = makePutEvent({
      eventId: makeUuid(311),
      sequence: 1,
      previousEventId: null,
    });
    const failing = makePutEvent({
      eventId: makeUuid(312),
      sequence: 2,
      previousEventId: first.eventId,
      // 既にある項目に対する absent は競合する。
      expected: { kind: "absent" },
    });
    const third = makePutEvent({
      eventId: makeUuid(313),
      sequence: 3,
      previousEventId: failing.eventId,
      expected: { kind: "after-event", eventId: failing.eventId },
    });

    // 1 回目: 2 が未到着なので 3 は deferred。
    seedInbox(fake, MACHINE_ID, [first, third]);
    const waiting = published(await collect(fake, [MACHINE_ID]));
    strictEqual(waiting.deferred.length, 1);
    strictEqual(
      waiting.deferred[0]?.outcome === "deferred"
        ? waiting.deferred[0].missingEventId
        : "",
      failing.eventId,
    );

    // 2 回目: 前件が届いたが conflict。後続は predecessor-failed で確定する。
    seedInbox(fake, MACHINE_ID, [first, failing, third]);
    const replaced = published(await collect(fake, [MACHINE_ID]));
    strictEqual(replaced.deferred.length, 0);
    strictEqual(
      outcomeOf(receiptOf(replaced.receipts, failing.eventId)),
      "conflict",
    );
    strictEqual(
      outcomeOf(receiptOf(replaced.receipts, third.eventId)),
      "rejected:predecessor-failed",
    );
    const snapshot = catalog(fake);
    const thirdReceipt = receiptOf(snapshot.receipts, third.eventId);
    strictEqual(thirdReceipt.outcome, "rejected");
    strictEqual(
      thirdReceipt.outcome === "rejected" ? thirdReceipt.reason : "",
      "predecessor-failed",
    );
    strictEqual(snapshot.entries.length, 1);
    strictEqual(snapshot.entries[0]?.revision, 1);
  });
});

describe("collectDestination: 同時実行と停止", () => {
  it("競合したら新しい tip から 1 回だけ再計算して公開する", async () => {
    const fake = createTransport();
    const mine = makePutEvent({
      eventId: makeUuid(401),
      sequence: 1,
      previousEventId: null,
    });
    const other = makePutEvent({
      eventId: makeUuid(402),
      sequence: 1,
      previousEventId: null,
      sourceEntry: makeSourceEntry({ machineId: OTHER_MACHINE_ID }),
    });
    seedInbox(fake, MACHINE_ID, [mine]);
    seedInbox(fake, OTHER_MACHINE_ID, [other]);

    // 別 collector が mine を先に公開する（この collector は tip を知らない）。
    fake.beforePublish.push(() =>
      fake.commit(CATALOG_REF, recordsFromEvents([mine])),
    );

    const result = published(
      await collect(fake, [MACHINE_ID, OTHER_MACHINE_ID]),
    );
    strictEqual(result.retried, true);
    strictEqual(fake.publishes.length, 2);
    // 再計算後は mine が再送、other だけが新規採用。revision を二重に進めない。
    strictEqual(result.receipts.length, 1);
    strictEqual(
      outcomeOf(receiptOf(result.receipts, other.eventId)).startsWith(
        "accepted:1:",
      ),
      true,
    );
    strictEqual(result.replayed.length, 1);
    const snapshot = catalog(fake);
    strictEqual(snapshot.entries.length, 2);
    const mineReceipt = receiptOf(snapshot.receipts, mine.eventId);
    strictEqual(
      mineReceipt.outcome === "accepted" ? mineReceipt.revision : -1,
      1,
    );
    strictEqual(
      snapshot.state.processedEvents.filter(
        (record) => record.eventId === mine.eventId,
      ).length,
      1,
    );
  });

  it("再評価しても競合するなら止める（2 回目の conflict で失敗）", async () => {
    const fake = createTransport();
    const mine = makePutEvent({
      eventId: makeUuid(411),
      sequence: 1,
      previousEventId: null,
    });
    const other = makePutEvent({
      eventId: makeUuid(412),
      sequence: 1,
      previousEventId: null,
      sourceEntry: makeSourceEntry({ machineId: OTHER_MACHINE_ID }),
    });
    seedInbox(fake, MACHINE_ID, [mine]);
    seedInbox(fake, OTHER_MACHINE_ID, [other]);
    // 1 回目は別 collector が mine を、2 回目は両方を公開する。
    fake.beforePublish.push(() =>
      fake.commit(CATALOG_REF, recordsFromEvents([mine])),
    );
    fake.beforePublish.push(() =>
      fake.commit(CATALOG_REF, recordsFromEvents([mine, other])),
    );

    const result = await collect(fake, [MACHINE_ID, OTHER_MACHINE_ID]);
    strictEqual(result.kind, "failed");
    strictEqual(result.kind === "failed" ? result.reason : "", "conflict");
    strictEqual(fake.publishes.length, 2);
    // 止めた後の catalog は別 collector の公開分のまま（採用を報告していない）。
    strictEqual(catalog(fake).entries.length, 2);
  });
});

describe("collectDestination: 固定上限", () => {
  it("100 件を超える maxEvents 指定でも 100 件までとし、履歴は予算を食わない", async () => {
    const fake = createTransport();
    const events = chainEvents(105);
    seedInbox(fake, MACHINE_ID, events);

    const first = published(
      await collect(fake, [MACHINE_ID], { maxEvents: 1000 }),
    );
    strictEqual(first.receipts.length, MAX_EVENTS_PER_RUN);
    strictEqual(first.skipped.length, 5);
    strictEqual(first.entries, 1);

    // 処理済みの 100 件は次の run の 100 件予算を消費しない。
    const second = published(
      await collect(fake, [MACHINE_ID], { maxEvents: 1000 }),
    );
    strictEqual(second.receipts.length, 5);
    strictEqual(second.replayed.length, 100);
    strictEqual(second.skipped.length, 0);
    strictEqual(catalog(fake).entries[0]?.revision, 105);
  });

  it("NaN / Infinity / 負値の指定でも固定上限を緩めない", async () => {
    const events = chainEvents(105);
    for (const maxEvents of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const fake = createTransport();
      seedInbox(fake, MACHINE_ID, events);
      const result = published(
        await collect(fake, [MACHINE_ID], { maxEvents }),
      );
      strictEqual(result.receipts.length, MAX_EVENTS_PER_RUN);
      strictEqual(result.skipped.length, 5);
    }
    // 負値は「何も処理しない」ではなく 1 件として扱う。
    const negative = createTransport();
    seedInbox(negative, MACHINE_ID, events);
    const one = published(
      await collect(negative, [MACHINE_ID], { maxEvents: -5 }),
    );
    strictEqual(one.receipts.length, 1);
    strictEqual(one.skipped.length, 104);
    strictEqual(
      clampByteLimit(Number.NaN, CATALOG_MAX_BYTES),
      CATALOG_MAX_BYTES,
    );
    strictEqual(
      clampByteLimit(Number.POSITIVE_INFINITY, CATALOG_MAX_BYTES),
      CATALOG_MAX_BYTES,
    );
    strictEqual(
      clampByteLimit(64 * 1024 * 1024, CATALOG_MAX_BYTES),
      CATALOG_MAX_BYTES,
    );
  });

  it("catalog が 16MiB を超えたら、大きい maxCatalogBytes 指定でも capacity で止める", async () => {
    const fake = createTransport();
    seedInbox(fake, MACHINE_ID, [makePutEvent({ eventId: makeUuid(501) })]);
    fake.commit(CATALOG_REF, [
      {
        path: "learnings/state.json",
        mode: "100644",
        bytes: Buffer.alloc(CATALOG_MAX_BYTES + 1024),
      },
    ]);
    for (const maxCatalogBytes of [64 * 1024 * 1024, Number.NaN]) {
      const result = await collect(fake, [MACHINE_ID], { maxCatalogBytes });
      strictEqual(result.kind, "failed");
      strictEqual(result.kind === "failed" ? result.reason : "", "capacity");
      strictEqual(fake.publishes.length, 0);
    }
  });

  it("受信は inbox ごとに積算し、超えたら残りの inbox を読まずに止める", async () => {
    const fake = createTransport();
    // 1 件 16KiB 未満の event を多数並べ、inbox 1 本で 9MiB 前後にする。
    const body = "x".repeat(15000);
    const bigChain = (machineId: string): CollectionEvent[] => {
      const events: CollectionEvent[] = [];
      for (let index = 1; index <= 600; index += 1) {
        events.push(
          makePutEvent({
            eventId: makeUuid(3000 + index),
            sequence: index,
            previousEventId: index === 1 ? null : makeUuid(3000 + index - 1),
            sourceEntry: makeSourceEntry({
              machineId,
              localId: `L-0000000030${String(index % 100).padStart(2, "0")}`,
            }),
            expected: { kind: "absent" },
            payload: { ...defaultPutPayload(), body },
          }),
        );
      }
      return events;
    };
    seedInbox(fake, MACHINE_ID, bigChain(MACHINE_ID));
    seedInbox(fake, OTHER_MACHINE_ID, bigChain(OTHER_MACHINE_ID));
    const thirdMachine = "00000000-0000-4000-8000-000000000003";
    seedInbox(fake, thirdMachine, [
      makePutEvent({
        eventId: makeUuid(3900),
        sourceEntry: makeSourceEntry({ machineId: thirdMachine }),
      }),
    ]);

    const result = await collect(fake, [
      MACHINE_ID,
      OTHER_MACHINE_ID,
      thirdMachine,
    ]);
    strictEqual(result.kind, "failed");
    strictEqual(result.kind === "failed" ? result.reason : "", "capacity");
    strictEqual(fake.publishes.length, 0);
    // 3 本目は読まない（積算は inbox を読むたびに効く）。
    const inboxPrefix = "agent-learnings/inbox/";
    const readInboxes = fake.treeReads
      .map((request) => request.ref)
      .filter((ref) => ref.startsWith(inboxPrefix));
    deepStrictEqual(readInboxes, [
      `${inboxPrefix}${MACHINE_ID}`,
      `${inboxPrefix}${OTHER_MACHINE_ID}`,
    ]);
    ok(
      fake.treeReads.every(
        (request) =>
          request.ref !== CATALOG_REF || request.maxBytes <= CATALOG_MAX_BYTES,
      ),
    );
  });

  it("1 本の inbox が 16MiB を超えたら capacity で止める", async () => {
    const fake = createTransport();
    const branch = learningsInboxBranch(MACHINE_ID);
    if (!branch.ok) throw new Error("bad machine id");
    fake.commit(branch.branch, [
      {
        path: `learnings/events/${MACHINE_ID}/${makeUuid(900)}.json`,
        mode: "100644",
        bytes: Buffer.alloc(RECEIVE_MAX_BYTES + 1024),
      },
    ]);
    const result = await collect(fake, [MACHINE_ID]);
    strictEqual(result.kind, "failed");
    strictEqual(result.kind === "failed" ? result.reason : "", "capacity");
    strictEqual(fake.publishes.length, 0);
  });
});
