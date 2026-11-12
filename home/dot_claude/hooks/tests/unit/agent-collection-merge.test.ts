import { deepStrictEqual, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  type CatalogEntry,
  type CatalogSnapshot,
  catalogTombstoneFor,
  resolveCatalogAlias,
} from "../../lib/agent-collection/catalog-format.ts";
import { buildCatalogTreeRecords } from "../../lib/agent-collection/collector.ts";
import { planCatalogMerge } from "../../lib/agent-collection/merge.ts";
import {
  emptyCatalogState,
  reduceCatalogEvents,
  type ReduceCatalogResult,
} from "../../lib/agent-collection/reducer.ts";
import {
  parseCatalogTree,
  type CatalogTreeError,
} from "../../lib/agent-collection/remote-tree.ts";
import {
  LEARNINGS_CATALOG_BRANCH,
  type CatalogState,
  type CollectionEvent,
  type CollectionGitTransport,
  type CollectionReceipt,
  type PublishTreeRequest,
  type RemoteTreeRecord,
  type SourceEntry,
} from "../../lib/agent-collection/types.ts";
import {
  OTHER_MACHINE_ID,
  POLICY_HASH,
  defaultPutPayload,
  makePutEvent,
  makeSourceEntry,
  makeUuid,
  makeWithdrawEvent,
} from "../support/agent-collection-fixtures.ts";

const DESTINATION_ID = "acme";
const CATALOG_REF = LEARNINGS_CATALOG_BRANCH;

const SOURCE_A: SourceEntry = makeSourceEntry({ localId: "L-0000000000a1" });
const SOURCE_B: SourceEntry = makeSourceEntry({ localId: "L-0000000000b2" });
const SOURCE_C: SourceEntry = makeSourceEntry({ localId: "L-0000000000c3" });
const SOURCE_OTHER_REPO: SourceEntry = makeSourceEntry({
  repoKey: "github.com/acme/site",
  localId: "L-0000000000d4",
});
const SOURCE_OTHER_MACHINE: SourceEntry = makeSourceEntry({
  machineId: OTHER_MACHINE_ID,
  localId: "L-0000000000e5",
});
/** 競合を解消する独立提案の端末（新しい stream）。 */
const SOURCE_RESOLUTION: SourceEntry = makeSourceEntry({
  machineId: OTHER_MACHINE_ID,
  localId: "L-0000000000f6",
});

type StoredTree = { tip: string; records: readonly RemoteTreeRecord[] };

/**
 * publishTree だけを持つ差し替え。expectedTip に対する fast-forward を行い、
 * 公開する tree は毎回 parseCatalogTree で往復させる。
 */
function createTransport(): {
  transport: CollectionGitTransport;
  trees: Map<string, StoredTree>;
  publishes: PublishTreeRequest[];
  failures: ("io" | "auth")[];
} {
  let counter = 0;
  const nextTip = (): string => {
    counter += 1;
    return counter.toString(16).padStart(40, "0");
  };
  const trees = new Map<string, StoredTree>();
  const publishes: PublishTreeRequest[] = [];
  const failures: ("io" | "auth")[] = [];

  const transport: CollectionGitTransport = {
    readRef: async (request) => {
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
      const stored = trees.get(request.ref);
      if (stored === undefined || stored.tip !== request.tip)
        return { ok: false, error: { kind: "missing-ref", ref: request.ref } };
      return {
        ok: true,
        value: { ref: request.ref, tip: stored.tip, records: stored.records },
      };
    },
    publishTree: async (request) => {
      publishes.push(request);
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

  return { transport, trees, publishes, failures };
}

type Fixture = ReturnType<typeof createTransport>;

/**
 * entries / state / receipts を 1 つの tree にして公開し、実 parse で読み戻す。
 * 公開できなければ null（= 統合を報告してはいけない状態）。
 */
async function publish(
  fixture: Fixture,
  previous: CatalogSnapshot | null,
  entries: readonly CatalogEntry[],
  state: CatalogState,
  receipts: readonly CollectionReceipt[],
): Promise<CatalogSnapshot | null> {
  const build = buildCatalogTreeRecords(previous, entries, state, receipts);
  if (!build.ok)
    throw new Error(`could not build a catalog tree: ${build.detail}`);
  const outcome = await fixture.transport.publishTree({
    destinationId: DESTINATION_ID,
    ref: CATALOG_REF,
    expectedTip: previous?.tip ?? null,
    records: build.records,
    message: "agent-collection: merge",
  });
  if (!outcome.ok) return null;
  const parsed = parseCatalogTree({
    destinationId: DESTINATION_ID,
    ref: CATALOG_REF,
    tip: outcome.value.tip,
    records: build.records,
  });
  if (!parsed.ok)
    throw new Error(
      `published catalog did not round-trip: ${JSON.stringify(parsed.error)}`,
    );
  return parsed.snapshot;
}

function reduce(
  previous: CatalogSnapshot,
  events: readonly CollectionEvent[],
): ReduceCatalogResult {
  return reduceCatalogEvents({
    destinationId: DESTINATION_ID,
    policyHash: POLICY_HASH,
    state: previous.state,
    entries: previous.entries,
    receipts: previous.receipts,
    events,
  });
}

/** 現在の世代に event を足して評価し、公開まで行う。 */
async function applyAndPublish(
  fixture: Fixture,
  previous: CatalogSnapshot,
  events: readonly CollectionEvent[],
): Promise<{ snapshot: CatalogSnapshot; reduced: ReduceCatalogResult }> {
  const reduced = reduce(previous, events);
  const snapshot = await publish(
    fixture,
    previous,
    reduced.entries,
    reduced.state,
    [...reduced.receipts, ...reduced.deferred],
  );
  if (snapshot === null) throw new Error("publish failed");
  return { snapshot, reduced };
}

function putEvent(
  sourceEntry: SourceEntry,
  eventId: string,
  body: string,
): CollectionEvent {
  return makePutEvent({
    eventId,
    sequence: 1,
    previousEventId: null,
    sourceEntry,
    expected: { kind: "absent" },
    payload: { ...defaultPutPayload(), body },
  });
}

/** 空の catalog から、指定の sourceEntry ごとに 1 項目を作って公開する。 */
async function seedCatalog(
  fixture: Fixture,
  sources: readonly SourceEntry[],
): Promise<CatalogSnapshot> {
  const events = sources.map((sourceEntry, index) =>
    putEvent(sourceEntry, makeUuid(600 + index), `本文 ${index + 1}`),
  );
  const reduced = reduceCatalogEvents({
    destinationId: DESTINATION_ID,
    policyHash: POLICY_HASH,
    state: emptyCatalogState(),
    entries: [],
    receipts: [],
    events,
  });
  strictEqual(reduced.receipts.length, sources.length);
  const snapshot = await publish(
    fixture,
    null,
    reduced.entries,
    reduced.state,
    reduced.receipts,
  );
  if (snapshot === null) throw new Error("seed publish failed");
  return snapshot;
}

function sharedIdOf(snapshot: CatalogSnapshot, localId: string): string {
  const origin = snapshot.state.origins.find(
    (candidate) => candidate.localId === localId,
  );
  if (origin === undefined) throw new Error(`missing origin: ${localId}`);
  return origin.sharedId;
}

function entryOf(snapshot: CatalogSnapshot, sharedId: string): CatalogEntry {
  const entry = snapshot.entries.find(
    (candidate) => candidate.sharedId === sharedId,
  );
  if (entry === undefined) throw new Error(`missing entry: ${sharedId}`);
  return entry;
}

function receiptOf(
  receipts: readonly CollectionReceipt[],
  eventId: string,
): CollectionReceipt {
  const found = receipts.find((receipt) => receipt.eventId === eventId);
  if (found === undefined) throw new Error(`missing receipt: ${eventId}`);
  return found;
}

function plan(
  snapshot: CatalogSnapshot,
  sourceId: string,
  targetId: string,
  expectedSourceRevision: number,
  expectedTargetRevision: number,
  destinationId = DESTINATION_ID,
): ReturnType<typeof planCatalogMerge> {
  return planCatalogMerge({
    destinationId,
    state: snapshot.state,
    entries: snapshot.entries,
    source: { destinationId, id: sourceId },
    target: { destinationId, id: targetId },
    expectedSourceRevision,
    expectedTargetRevision,
  });
}

function rejectReasonOf(result: ReturnType<typeof planCatalogMerge>): string {
  return result.ok ? "ok" : result.reason;
}

describe("planCatalogMerge: 明示 merge の採用", () => {
  it("両方の revision を要求し、統合元を alias にして統合先の revision を 1 増やす", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    strictEqual(seeded.entries.length, 2);

    const merged = plan(seeded, b, a, 1, 1);
    if (!merged.ok) throw new Error(`merge rejected: ${merged.reason}`);
    strictEqual(merged.aliasId, b);
    strictEqual(merged.canonicalId, a);
    strictEqual(merged.canonicalRevision, 2);
    strictEqual(merged.entries.length, 1);
    strictEqual(merged.entries[0]?.sharedId, a);
    strictEqual(merged.entries[0]?.revision, 2);
    deepStrictEqual(merged.state.aliases, [{ aliasId: b, canonicalId: a }]);
    // 由来（origin）と処理済み情報は統合でも失わない。
    strictEqual(merged.state.origins.length, 2);
    strictEqual(merged.state.processedEvents.length, 2);
    strictEqual(resolveCatalogAlias(merged.state.aliases, b), a);

    const published = await publish(
      fixture,
      seeded,
      merged.entries,
      merged.state,
      [],
    );
    if (published === null) throw new Error("publish failed");
    // 実 parse で読み戻した entries / state / 既存 receipt。
    strictEqual(published.entries.length, 1);
    strictEqual(published.entries[0]?.sharedId, a);
    strictEqual(published.entries[0]?.revision, 2);
    strictEqual(published.entries[0]?.body, "本文 1");
    deepStrictEqual(published.state.aliases, [{ aliasId: b, canonicalId: a }]);
    strictEqual(resolveCatalogAlias(published.state.aliases, b), a);
    strictEqual(published.state.origins.length, 2);
    strictEqual(published.receipts.length, 2);
    for (const eventId of [makeUuid(600), makeUuid(601)]) {
      const receipt = receiptOf(published.receipts, eventId);
      strictEqual(receipt.outcome, "accepted");
    }
    // 統合元だった ID の receipt は alias 経由で canonical に解決できる。
    const sourceReceipt = receiptOf(published.receipts, makeUuid(601));
    strictEqual(
      resolveCatalogAlias(
        published.state.aliases,
        sourceReceipt.outcome === "accepted" ? sourceReceipt.sharedId : "",
      ),
      a,
    );
    strictEqual(fixture.publishes.length, 2);
  });

  it("同じ revision を 2 度は適用できない（公開後に古い revision を要求すると stale）", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    const merged = plan(seeded, b, a, 1, 1);
    if (!merged.ok) throw new Error(`merge rejected: ${merged.reason}`);
    const published = await publish(
      fixture,
      seeded,
      merged.entries,
      merged.state,
      [],
    );
    if (published === null) throw new Error("publish failed");
    strictEqual(published.entries[0]?.revision, 2);

    // 同じ計画をもう一度適用しようとすると、revision が進んでいるので拒否される。
    strictEqual(rejectReasonOf(plan(published, a, b, 1, 1)), "already-aliased");
    const replayPlan = plan(published, b, a, 1, 2);
    strictEqual(rejectReasonOf(replayPlan), "already-aliased");
    strictEqual(published.entries[0]?.revision, 2);
  });

  it("公開が失敗したら統合を報告せず、再試行で revision を 1 度だけ進める", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    const merged = plan(seeded, b, a, 1, 1);
    if (!merged.ok) throw new Error(`merge rejected: ${merged.reason}`);

    fixture.failures.push("io");
    const failed = await publish(
      fixture,
      seeded,
      merged.entries,
      merged.state,
      [],
    );
    strictEqual(failed, null);
    // 公開していないので catalog は元のまま（alias も revision も増えない）。
    deepStrictEqual(fixture.trees.get(CATALOG_REF)?.tip, seeded.tip);
    strictEqual(rejectReasonOf(plan(seeded, b, a, 1, 1)), "ok");

    const retried = await publish(
      fixture,
      seeded,
      merged.entries,
      merged.state,
      [],
    );
    if (retried === null) throw new Error("retry failed");
    strictEqual(retried.entries.length, 1);
    strictEqual(retried.entries[0]?.revision, 2);
    strictEqual(retried.state.aliases.length, 1);
  });

  it("統合元・統合先のどちらかが撤回済みなら拒否する", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B, SOURCE_C]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    const c = sharedIdOf(seeded, "L-0000000000c3");

    // B を撤回する（B の stream の sequence 2）。
    const events = [
      putEvent(SOURCE_A, makeUuid(600), "本文 1"),
      putEvent(SOURCE_B, makeUuid(601), "本文 2"),
      putEvent(SOURCE_C, makeUuid(602), "本文 3"),
      makeWithdrawEvent({
        eventId: makeUuid(610),
        sequence: 2,
        previousEventId: makeUuid(601),
        sourceEntry: SOURCE_B,
        expected: { kind: "revision", value: 1 },
      }),
    ];
    const withdrawn = await applyAndPublish(fixture, seeded, events);
    strictEqual(withdrawn.reduced.receipts.length, 1);
    strictEqual(catalogTombstoneFor(withdrawn.snapshot.state, b)?.revision, 2);

    // 統合元が撤回済み
    strictEqual(
      rejectReasonOf(plan(withdrawn.snapshot, b, a, 2, 1)),
      "tombstoned",
    );
    // 統合先が撤回済み
    strictEqual(
      rejectReasonOf(plan(withdrawn.snapshot, c, b, 1, 2)),
      "tombstoned",
    );
    // 生存している 2 項目の統合は通る。
    strictEqual(rejectReasonOf(plan(withdrawn.snapshot, c, a, 1, 1)), "ok");
  });
});

describe("planCatalogMerge: 拒否する組み合わせ", () => {
  it("別 destination・別 sourceRepo・同じ ID・不正な ID を拒否する", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [
      SOURCE_A,
      SOURCE_B,
      SOURCE_OTHER_REPO,
    ]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    const other = sharedIdOf(seeded, "L-0000000000d4");

    const foreignDestination = planCatalogMerge({
      destinationId: DESTINATION_ID,
      state: seeded.state,
      entries: seeded.entries,
      source: { destinationId: "personal", id: b },
      target: { destinationId: DESTINATION_ID, id: a },
      expectedSourceRevision: 1,
      expectedTargetRevision: 1,
    });
    strictEqual(rejectReasonOf(foreignDestination), "foreign-destination");
    strictEqual(rejectReasonOf(plan(seeded, other, a, 1, 1)), "repo-mismatch");
    strictEqual(rejectReasonOf(plan(seeded, a, a, 1, 1)), "same-entry");
    strictEqual(rejectReasonOf(plan(seeded, "L-zzz", a, 1, 1)), "invalid-id");
    strictEqual(seeded.entries.length, 3);
  });

  it("存在しない ID と古い revision を拒否する", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");

    strictEqual(
      rejectReasonOf(plan(seeded, "L-0000000000ff", a, 1, 1)),
      "missing-entry",
    );
    strictEqual(
      rejectReasonOf(plan(seeded, b, "L-0000000000ff", 1, 1)),
      "missing-entry",
    );
    strictEqual(rejectReasonOf(plan(seeded, b, a, 2, 1)), "stale-revision");
    strictEqual(rejectReasonOf(plan(seeded, b, a, 1, 2)), "stale-revision");
    strictEqual(rejectReasonOf(plan(seeded, b, a, 0, 1)), "stale-revision");
    strictEqual(
      rejectReasonOf(plan(seeded, b, a, Number.NaN, 1)),
      "stale-revision",
    );
    strictEqual(rejectReasonOf(plan(seeded, b, a, 1, 1)), "ok");
  });

  it("既に統合済みの ID と、壊れた alias 連鎖を拒否する", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B, SOURCE_C]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    const c = sharedIdOf(seeded, "L-0000000000c3");
    const merged = plan(seeded, b, a, 1, 1);
    if (!merged.ok) throw new Error(`merge rejected: ${merged.reason}`);
    const published = await publish(
      fixture,
      seeded,
      merged.entries,
      merged.state,
      [],
    );
    if (published === null) throw new Error("publish failed");

    // alias を積み重ねない。
    strictEqual(rejectReasonOf(plan(published, b, c, 1, 1)), "already-aliased");
    strictEqual(rejectReasonOf(plan(published, c, b, 1, 1)), "already-aliased");

    // alias の循環は不正 catalog。統合の材料にしない。
    const corrupt: CatalogState = {
      ...published.state,
      aliases: [
        { aliasId: a, canonicalId: c },
        { aliasId: c, canonicalId: a },
      ],
    };
    const cyclic = planCatalogMerge({
      destinationId: DESTINATION_ID,
      state: corrupt,
      entries: published.entries,
      source: { destinationId: DESTINATION_ID, id: b },
      target: { destinationId: DESTINATION_ID, id: a },
      expectedSourceRevision: 1,
      expectedTargetRevision: 2,
    });
    strictEqual(rejectReasonOf(cyclic), "alias-loop");
  });
});

describe("merge 後の読み取りと書き込み", () => {
  it("旧 ID への編集は merged-id と canonical ID を返し、統合先を書き換えない", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    const merged = plan(seeded, b, a, 1, 1);
    if (!merged.ok) throw new Error(`merge rejected: ${merged.reason}`);
    const published = await publish(
      fixture,
      seeded,
      merged.entries,
      merged.state,
      [],
    );
    if (published === null) throw new Error("publish failed");

    const history = [
      putEvent(SOURCE_A, makeUuid(600), "本文 1"),
      putEvent(SOURCE_B, makeUuid(601), "本文 2"),
    ];
    // 明示の旧 ID への編集。
    const explicitEdit = makePutEvent({
      eventId: makeUuid(700),
      sequence: 2,
      previousEventId: makeUuid(601),
      sourceEntry: SOURCE_B,
      targetSharedId: b,
      expected: { kind: "revision", value: 1 },
      payload: { ...defaultPutPayload(), body: "旧 ID への編集" },
    });
    const explicit = reduceCatalogEvents({
      destinationId: DESTINATION_ID,
      policyHash: POLICY_HASH,
      state: published.state,
      entries: published.entries,
      receipts: published.receipts,
      events: [...history, explicitEdit],
    });
    const explicitReceipt = explicit.receipts[0];
    strictEqual(explicitReceipt?.outcome, "rejected");
    strictEqual(
      explicitReceipt?.outcome === "rejected" ? explicitReceipt.reason : "",
      "merged-id",
    );
    strictEqual(
      explicitReceipt?.outcome === "rejected" &&
        explicitReceipt.reason === "merged-id"
        ? explicitReceipt.canonicalId
        : "",
      a,
    );
    deepStrictEqual(explicit.entries, published.entries);
    strictEqual(explicit.entries[0]?.revision, 2);

    // 明示 target ではなく origin 対応で旧 ID に解決される場合も同じ。
    const originEdit = makePutEvent({
      eventId: makeUuid(701),
      sequence: 2,
      previousEventId: makeUuid(601),
      sourceEntry: SOURCE_B,
      expected: { kind: "revision", value: 2 },
      payload: { ...defaultPutPayload(), body: "由来経由の編集" },
    });
    const implicit = reduceCatalogEvents({
      destinationId: DESTINATION_ID,
      policyHash: POLICY_HASH,
      state: published.state,
      entries: published.entries,
      receipts: published.receipts,
      events: [...history, originEdit],
    });
    const implicitReceipt = implicit.receipts[0];
    strictEqual(
      implicitReceipt?.outcome === "rejected" ? implicitReceipt.reason : "",
      "merged-id",
    );
    deepStrictEqual(implicit.entries, published.entries);
  });

  it("連続した merge でも旧 ID の origin と receipt を canonical に解決する", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_B, SOURCE_C]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const b = sharedIdOf(seeded, "L-0000000000b2");
    const c = sharedIdOf(seeded, "L-0000000000c3");

    // C を revision 2 にしておく（進んでいる側を統合先にする）。
    const history = [
      putEvent(SOURCE_A, makeUuid(600), "本文 1"),
      putEvent(SOURCE_B, makeUuid(601), "本文 2"),
      putEvent(SOURCE_C, makeUuid(602), "本文 3"),
      makePutEvent({
        eventId: makeUuid(603),
        sequence: 2,
        previousEventId: makeUuid(602),
        sourceEntry: SOURCE_C,
        expected: { kind: "revision", value: 1 },
        payload: { ...defaultPutPayload(), body: "C の更新" },
      }),
    ];
    const updated = await applyAndPublish(fixture, seeded, history);
    strictEqual(entryOf(updated.snapshot, c).revision, 2);

    // B → A
    const first = plan(updated.snapshot, b, a, 1, 1);
    if (!first.ok) throw new Error(`merge rejected: ${first.reason}`);
    const afterFirst = await publish(
      fixture,
      updated.snapshot,
      first.entries,
      first.state,
      [],
    );
    if (afterFirst === null) throw new Error("publish failed");
    strictEqual(entryOf(afterFirst, a).revision, 2);

    // A → C（alias が B → A → C の連鎖になる）
    const second = plan(afterFirst, a, c, 2, 2);
    if (!second.ok) throw new Error(`merge rejected: ${second.reason}`);
    strictEqual(second.canonicalRevision, 3);
    const afterSecond = await publish(
      fixture,
      afterFirst,
      second.entries,
      second.state,
      [],
    );
    if (afterSecond === null) throw new Error("publish failed");

    strictEqual(afterSecond.entries.length, 1);
    strictEqual(afterSecond.entries[0]?.sharedId, c);
    strictEqual(afterSecond.entries[0]?.revision, 3);
    // 旧 ID はどちらも canonical に解決できる。
    strictEqual(resolveCatalogAlias(afterSecond.state.aliases, a), c);
    strictEqual(resolveCatalogAlias(afterSecond.state.aliases, b), c);
    // 由来は 3 件すべて残り、すべて canonical に解決できる。
    strictEqual(afterSecond.state.origins.length, 3);
    for (const origin of afterSecond.state.origins)
      strictEqual(
        resolveCatalogAlias(afterSecond.state.aliases, origin.sharedId),
        c,
      );
    // 先の receipt は不変のまま残り、alias 経由で canonical に対応する。
    strictEqual(afterSecond.receipts.length, 4);
    for (const eventId of [
      makeUuid(600),
      makeUuid(601),
      makeUuid(602),
      makeUuid(603),
    ]) {
      const receipt = receiptOf(afterSecond.receipts, eventId);
      strictEqual(receipt.outcome, "accepted");
      strictEqual(
        resolveCatalogAlias(
          afterSecond.state.aliases,
          receipt.outcome === "accepted" ? receipt.sharedId : "",
        ),
        c,
      );
    }
    strictEqual(fixture.publishes.length, 4);
  });

  it("競合を解消する明示提案は、元の conflict receipt を保存したまま扱う", async () => {
    const fixture = createTransport();
    const seeded = await seedCatalog(fixture, [SOURCE_A, SOURCE_C]);
    const a = sharedIdOf(seeded, "L-0000000000a1");
    const c = sharedIdOf(seeded, "L-0000000000c3");

    const history: CollectionEvent[] = [
      putEvent(SOURCE_A, makeUuid(600), "本文 1"),
      putEvent(SOURCE_C, makeUuid(601), "本文 2"),
    ];

    // A を revision 2 にする。
    const updateA = makePutEvent({
      eventId: makeUuid(710),
      sequence: 2,
      previousEventId: makeUuid(600),
      sourceEntry: SOURCE_A,
      expected: { kind: "revision", value: 1 },
      payload: { ...defaultPutPayload(), body: "A の更新" },
    });
    history.push(updateA);
    const updated = await applyAndPublish(fixture, seeded, history);
    strictEqual(entryOf(updated.snapshot, a).revision, 2);

    // 別端末が revision 1 のまま提案 → conflict receipt。
    const staleProposal = makePutEvent({
      eventId: makeUuid(720),
      sequence: 1,
      previousEventId: null,
      sourceEntry: SOURCE_OTHER_MACHINE,
      targetSharedId: a,
      expected: { kind: "revision", value: 1 },
      payload: { ...defaultPutPayload(), body: "別端末の提案" },
    });
    history.push(staleProposal);
    const conflicted = await applyAndPublish(
      fixture,
      updated.snapshot,
      history,
    );
    const conflictReceipt = receiptOf(
      conflicted.snapshot.receipts,
      makeUuid(720),
    );
    strictEqual(conflictReceipt.outcome, "conflict");
    deepStrictEqual(conflictReceipt, {
      outcome: "conflict",
      eventId: makeUuid(720),
      expected: { kind: "revision", value: 1 },
      currentRevision: 2,
    });

    // 競合した chain の後続は predecessor-failed。自動で新しい正本へ載せ替えない。
    const chained = makePutEvent({
      eventId: makeUuid(721),
      sequence: 2,
      previousEventId: makeUuid(720),
      sourceEntry: SOURCE_OTHER_MACHINE,
      targetSharedId: a,
      expected: { kind: "revision", value: 2 },
      payload: { ...defaultPutPayload(), body: "競合した chain の続き" },
    });
    history.push(chained);
    const afterChained = await applyAndPublish(
      fixture,
      conflicted.snapshot,
      history,
    );
    const chainedReceipt = receiptOf(
      afterChained.snapshot.receipts,
      makeUuid(721),
    );
    strictEqual(chainedReceipt.outcome, "rejected");
    strictEqual(
      chainedReceipt.outcome === "rejected" ? chainedReceipt.reason : "",
      "predecessor-failed",
    );
    deepStrictEqual(
      receiptOf(afterChained.snapshot.receipts, makeUuid(720)),
      conflictReceipt,
    );

    // 現 revision を expected にした独立提案（新しい stream）→ accepted。
    const resolution = makePutEvent({
      eventId: makeUuid(722),
      sequence: 1,
      previousEventId: null,
      sourceEntry: SOURCE_RESOLUTION,
      targetSharedId: a,
      expected: { kind: "revision", value: 2 },
      payload: { ...defaultPutPayload(), body: "競合の解消提案" },
    });
    history.push(resolution);
    const resolved = await applyAndPublish(
      fixture,
      afterChained.snapshot,
      history,
    );
    const accepted = receiptOf(resolved.snapshot.receipts, makeUuid(722));
    strictEqual(accepted.outcome, "accepted");
    strictEqual(accepted.outcome === "accepted" ? accepted.revision : -1, 3);
    strictEqual(entryOf(resolved.snapshot, a).revision, 3);
    strictEqual(entryOf(resolved.snapshot, a).body, "競合の解消提案");
    // 競合の receipt は解消後もそのまま残る。
    deepStrictEqual(
      receiptOf(resolved.snapshot.receipts, makeUuid(720)),
      conflictReceipt,
    );

    // The source revision counter remains historical after aliasing.
    // merge しても conflict receipt を含む履歴は保持される。
    const merged = plan(resolved.snapshot, a, c, 3, 1);
    if (!merged.ok) throw new Error(`merge rejected: ${merged.reason}`);
    strictEqual(merged.canonicalRevision, 2);
    const afterMerge = await publish(
      fixture,
      resolved.snapshot,
      merged.entries,
      merged.state,
      [],
    );
    if (afterMerge === null) throw new Error("publish failed");
    strictEqual(afterMerge.entries.length, 1);
    strictEqual(afterMerge.entries[0]?.sharedId, c);
    strictEqual(afterMerge.entries[0]?.revision, 2);
    deepStrictEqual(
      receiptOf(afterMerge.receipts, makeUuid(720)),
      conflictReceipt,
    );
    // 停止した chain の receipt も不変のまま残る。
    deepStrictEqual(
      receiptOf(afterMerge.receipts, makeUuid(721)),
      chainedReceipt,
    );
    const mergedAccepted = receiptOf(afterMerge.receipts, makeUuid(722));
    strictEqual(mergedAccepted.outcome, "accepted");
    strictEqual(
      resolveCatalogAlias(
        afterMerge.state.aliases,
        mergedAccepted.outcome === "accepted" ? mergedAccepted.sharedId : "",
      ),
      c,
    );
    strictEqual(afterMerge.receipts.length, 6);
  });
});
