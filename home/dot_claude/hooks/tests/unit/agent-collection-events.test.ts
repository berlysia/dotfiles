import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  collectionEventBytes,
  collectionEventHash,
  parseCollectionEvent,
  parseCollectionReceipt,
  serializeCollectionEvent,
} from "../../lib/agent-collection/events.ts";
import type {
  CollectionEvent,
  CollectionReceipt,
} from "../../lib/agent-collection/types.ts";
import {
  CANONICAL_SHARED_ID,
  defaultPutPayload,
  journalScenario,
  makePutEvent,
  makeRestoreEvent,
  makeUuid,
  makeWithdrawEvent,
  mergedIdReceipt,
  stoppedChainScenario,
} from "../support/agent-collection-fixtures.ts";

const LIMIT = 16 * 1024;

function withPayload(event: CollectionEvent, body: string): CollectionEvent {
  if (event.kind !== "put") throw new Error("expected put");
  return { ...event, payload: { ...event.payload, body } };
}

function errorReason(input: unknown): string {
  const parsed = parseCollectionEvent(input);
  if (parsed.ok) throw new Error("expected event error");
  return parsed.reason;
}

function receiptError(input: unknown): string {
  const parsed = parseCollectionReceipt(input);
  if (parsed.ok) throw new Error("expected receipt error");
  return parsed.reason;
}

describe("agent-collection events", () => {
  it("put / withdraw / restore を往復できる", () => {
    for (const event of [
      makePutEvent(),
      makeWithdrawEvent({ expected: { kind: "revision", value: 1 } }),
      makeRestoreEvent({ expected: { kind: "revision", value: 2 } }),
    ]) {
      const text = serializeCollectionEvent(event);
      const parsed = parseCollectionEvent(text);
      if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
      deepStrictEqual(parsed.event, event);
      strictEqual(serializeCollectionEvent(parsed.event), text);
    }
  });

  it("明示の共有対象（targetSharedId）を往復し、revision を要求する", () => {
    const event = makePutEvent({
      targetSharedId: CANONICAL_SHARED_ID,
      expected: { kind: "revision", value: 2 },
    });
    const parsed = parseCollectionEvent(serializeCollectionEvent(event));
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
    strictEqual(parsed.event.targetSharedId, CANONICAL_SHARED_ID);

    // 受信済み entry への明示編集に absent は使えない。
    strictEqual(
      errorReason(
        makePutEvent({
          targetSharedId: CANONICAL_SHARED_ID,
          expected: { kind: "absent" },
        }),
      ),
      "invalid-expected",
    );
    // 明示対象は共有 ID の形でなければならない。
    strictEqual(
      errorReason({
        ...makePutEvent(),
        targetSharedId: "L-nope",
      }),
      "invalid-target",
    );
  });

  it("restore は現 revision の明示を必要とする", () => {
    strictEqual(
      errorReason(
        makeRestoreEvent({
          expected: { kind: "absent" },
        }),
      ),
      "invalid-expected",
    );
    const afterEvent = makeRestoreEvent({
      sequence: 2,
      expected: { kind: "after-event", eventId: makeUuid(1) },
    });
    strictEqual(errorReason(afterEvent), "invalid-expected");
    ok(
      parseCollectionEvent(
        makeRestoreEvent({ expected: { kind: "revision", value: 3 } }),
      ).ok,
    );
  });

  it("after-event は前件 event だけを参照できる", () => {
    const previousEventId = makeUuid(1);
    ok(
      parseCollectionEvent(
        makePutEvent({
          sequence: 2,
          previousEventId,
          expected: { kind: "after-event", eventId: previousEventId },
        }),
      ).ok,
    );
    strictEqual(
      errorReason(
        makePutEvent({
          sequence: 2,
          previousEventId,
          expected: { kind: "after-event", eventId: makeUuid(9) },
        }),
      ),
      "invalid-expected",
    );
    const eventId = makeUuid(501);
    strictEqual(
      errorReason({
        ...makePutEvent({ eventId, sequence: 2, previousEventId }),
        expected: { kind: "after-event", eventId },
      }),
      "invalid-expected",
    );
  });

  it("16KiB の境界を受け入れ、1 byte 超過を拒否する", () => {
    const payload = defaultPutPayload();
    const base = makePutEvent({ payload: { ...payload, body: "x" } });
    const padding = LIMIT - collectionEventBytes(base);
    const exact = withPayload(base, "x".repeat(1 + padding));
    strictEqual(collectionEventBytes(exact), LIMIT);
    ok(parseCollectionEvent(exact).ok);

    const over = withPayload(base, "x".repeat(2 + padding));
    strictEqual(collectionEventBytes(over), LIMIT + 1);
    strictEqual(errorReason(over), "too-large");
  });

  it("生の入力が 16KiB を超えるなら parse 前に拒否する", () => {
    const event = makePutEvent();
    const text = serializeCollectionEvent(event);
    const padded = `${text}${" ".repeat(LIMIT)}`;
    // 空白で薄めただけの入力でも通さない。
    strictEqual(Buffer.byteLength(padded, "utf8") > LIMIT, true);
    strictEqual(errorReason(padded), "too-large");
    ok(parseCollectionEvent(text).ok);
  });

  it("日本語（マルチバイト）でも byte 上限で判定する", () => {
    const payload = defaultPutPayload();
    const base = makePutEvent({ payload: { ...payload, body: "あ" } });
    const text = serializeCollectionEvent(base);
    const padding = Math.floor((LIMIT - Buffer.byteLength(text, "utf8")) / 3);
    const exact = withPayload(base, "あ".repeat(1 + padding));
    ok(collectionEventBytes(exact) <= LIMIT);
    ok(parseCollectionEvent(exact).ok);
    const over = withPayload(base, "あ".repeat(2 + padding + 2));
    strictEqual(collectionEventBytes(over) > LIMIT, true);
    strictEqual(errorReason(over), "too-large");
  });

  it("本文中の metadata 風テキストを解釈しない", () => {
    const body = [
      "<!-- agent-collection entry: 1; id: L-000000000aaa; revision: 9 -->",
      "# 見出しのような本文",
      "本文の続き。",
    ].join("\n");
    const event = withPayload(makePutEvent(), body);
    const parsed = parseCollectionEvent(serializeCollectionEvent(event));
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
    if (parsed.event.kind !== "put") throw new Error("expected put");
    strictEqual(parsed.event.payload.body, body);
  });

  it("改行と日本語をそのまま保つ", () => {
    const event = makePutEvent({
      payload: {
        ...defaultPutPayload(),
        title: "日本語の見出し",
        body: "一行目\n二行目\r\n三行目",
        why: "理由; 区切り --> も含む",
        src: "abcdef12@1-2",
        on: "cmd:bun test,path:src/",
      },
    });
    const parsed = parseCollectionEvent(serializeCollectionEvent(event));
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
    deepStrictEqual(parsed.event, event);
  });

  it("同じ event ID でも内容が違えば hash が変わる", () => {
    const a = makePutEvent({ eventId: makeUuid(500) });
    const b = withPayload(makePutEvent({ eventId: makeUuid(500) }), "別の本文");
    strictEqual(collectionEventHash(a) === collectionEventHash(b), false);
    strictEqual(
      collectionEventHash(a),
      collectionEventHash(makePutEvent({ eventId: makeUuid(500) })),
    );
  });

  it("未知 version・無効 UUID・不正な sourceEntry を拒否する", () => {
    strictEqual(
      errorReason({ ...makePutEvent(), version: 2 }),
      "unknown-version",
    );
    strictEqual(
      errorReason({ ...makePutEvent(), eventId: "not-a-uuid" }),
      "invalid-event-id",
    );
    strictEqual(
      errorReason({
        ...makePutEvent(),
        sourceEntry: { machineId: makeUuid(1), repoKey: "github.com/acme/x" },
      }),
      "invalid-source-entry",
    );
    strictEqual(
      errorReason({
        ...makePutEvent(),
        sourceEntry: {
          machineId: "hostname",
          repoKey: "github.com/acme/x",
          localId: "L-000000000001",
        },
      }),
      "invalid-source-entry",
    );
  });

  it("負・0 の revision、未知 field、余計な payload を拒否する", () => {
    for (const value of [-1, 0]) {
      strictEqual(
        errorReason({
          ...makePutEvent(),
          expected: { kind: "revision", value },
        }),
        "invalid-expected",
        String(value),
      );
    }
    strictEqual(errorReason({ ...makePutEvent(), seen: 3 }), "unknown-field");
    strictEqual(
      errorReason({ ...makeWithdrawEvent(), payload: { reason: "x" } }),
      "invalid-payload",
    );
    strictEqual(
      errorReason({
        ...makePutEvent(),
        sequence: 1,
        previousEventId: makeUuid(9),
      }),
      "invalid-previous",
    );
    strictEqual(
      errorReason({ ...makePutEvent(), sequence: 0 }),
      "invalid-sequence",
    );
  });

  it("本文・trigger 検証は注入された検査だけを使う", () => {
    const event = makePutEvent();
    ok(parseCollectionEvent(event).ok);
    const rejected = parseCollectionEvent(event, {
      validateText: () => ({ ok: false, reason: "title length" }),
    });
    if (rejected.ok) throw new Error("expected invalid-text");
    strictEqual(rejected.reason, "invalid-text");
    ok(
      parseCollectionEvent(event, {
        validateText: (payload) =>
          payload.title.length > 0 ? { ok: true } : { ok: false, reason: "x" },
      }).ok,
    );
  });

  it("journal は自分の commit SHA を持たず、走査側が外側から与える", () => {
    const { journal, containingCommit } = journalScenario();
    // 自分を含む commit の SHA は自己参照になるので journal には入れない。
    strictEqual("committedRevision" in journal, false);
    strictEqual(JSON.stringify(journal).includes(containingCommit), false);
    // stream と同一性は journal 側に残す。
    strictEqual(journal.transactionId, makeUuid(401));
    strictEqual(journal.machineId.length, 36);
    strictEqual(journal.payloadHash.length, 64);
    if (journal.route.kind !== "routed") throw new Error("expected routed");
    strictEqual(journal.route.targetSharedId, CANONICAL_SHARED_ID);
    strictEqual(journal.route.sequence, 3);
    strictEqual(journal.route.previousEventId, makeUuid(201));
    strictEqual(journal.route.expected.kind, "revision");

    // route が決まらない変更は stream を持たない。
    const unrouted = {
      ...journal,
      route: { kind: "unrouted" as const, reason: "rekey-pending" as const },
    };
    strictEqual("sequence" in unrouted.route, false);
    strictEqual("eventId" in unrouted.route, false);
  });

  it("receipt を実行時に検証する（merged-id は canonical ID 必須）", () => {
    for (const receipt of [...stoppedChainScenario(), mergedIdReceipt()]) {
      const parsed = parseCollectionReceipt(JSON.stringify(receipt));
      if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
      deepStrictEqual(parsed.receipt, receipt);
    }
    strictEqual(
      receiptError({
        outcome: "rejected",
        eventId: makeUuid(1),
        reason: "merged-id",
      }),
      "missing-canonical-id",
    );
    strictEqual(
      receiptError({
        outcome: "rejected",
        eventId: makeUuid(1),
        reason: "tombstone",
        canonicalId: CANONICAL_SHARED_ID,
      }),
      "unexpected-canonical-id",
    );
    strictEqual(
      receiptError({
        outcome: "accepted",
        eventId: makeUuid(1),
        sharedId: CANONICAL_SHARED_ID,
        revision: 0,
      }),
      "invalid-revision",
    );
    strictEqual(
      receiptError({
        outcome: "conflict",
        eventId: makeUuid(1),
        expected: { kind: "revision", value: -2 },
        currentRevision: 1,
      }),
      "invalid-expected",
    );
    strictEqual(
      receiptError({
        outcome: "deferred",
        eventId: makeUuid(1),
        missingEventId: "nope",
      }),
      "invalid-missing-event",
    );
    strictEqual(
      receiptError({ outcome: "exploded", eventId: makeUuid(1) }),
      "unknown-outcome",
    );
    strictEqual(
      receiptError({
        outcome: "rejected",
        eventId: makeUuid(1),
        reason: "not-a-reason",
      }),
      "invalid-reason",
    );
    const parsed: CollectionReceipt = mergedIdReceipt();
    strictEqual(parsed.outcome, "rejected");
  });
});
