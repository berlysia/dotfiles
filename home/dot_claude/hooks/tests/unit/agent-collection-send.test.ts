import { deepStrictEqual, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import { serializeCollectionEvent } from "../../lib/agent-collection/events.ts";
import {
  learningsInboxBranch,
  learningsInboxEventPath,
} from "../../lib/agent-collection/paths.ts";
import { sendPending, type SendDeps } from "../../lib/agent-collection/send.ts";
import type {
  CollectionEvent,
  CollectionGitTransport,
  DestinationRef,
  GitTransportError,
  GitTransportOutcome,
  PublishTreeResult,
  RemoteTreeRecord,
  RouteDecision,
  SentRecord,
} from "../../lib/agent-collection/types.ts";
import {
  MACHINE_ID,
  OTHER_MACHINE_ID,
  POLICY_HASH,
  REPO_KEY,
  makePutEvent,
  makeUuid,
} from "../support/agent-collection-fixtures.ts";

const DESTINATION: DestinationRef = {
  id: "acme",
  repo: "github.com/different-org/knowledge",
  authProfile: "acme",
  policyHash: POLICY_HASH,
};
const OTHER_POLICY = "f".repeat(64);

const routed = (): RouteDecision => ({
  kind: "routed",
  sourceRepo: REPO_KEY,
  destination: DESTINATION,
});

type MemoryOptions = {
  /** 応答を失った push を再現する（remote は進むが conflict を返す）。 */
  loseResponse?: boolean;
  /** push の直前に別の書き手が ref を進めた状況を再現する。 */
  advanceBeforePublish?: boolean;
};

type MemoryTransport = {
  transport: CollectionGitTransport;
  calls: { readRef: number; readTree: number; publishTree: number };
  tipOf: (destinationId: string, ref: string) => string | null;
  filesOf: (destinationId: string, ref: string) => Record<string, string>;
  seed: (
    destinationId: string,
    ref: string,
    files: Record<string, string>,
  ) => Promise<void>;
  advance: (destinationId: string, ref: string) => void;
};

function memoryTransport(options: MemoryOptions = {}): MemoryTransport {
  type State = {
    tip: string | null;
    history: Map<string, Record<string, string>>;
  };
  const refs = new Map<string, State>();
  const calls = { readRef: 0, readTree: 0, publishTree: 0 };
  let counter = 0;
  const keyOf = (destinationId: string, ref: string): string =>
    `${destinationId}\u0000${ref}`;
  const stateOf = (destinationId: string, ref: string): State => {
    const key = keyOf(destinationId, ref);
    const existing = refs.get(key);
    if (existing !== undefined) return existing;
    const created: State = { tip: null, history: new Map() };
    refs.set(key, created);
    return created;
  };
  const nextTip = (): string => {
    counter += 1;
    return counter.toString(16).padStart(40, "0");
  };
  const recordsOf = (files: Record<string, string>): RemoteTreeRecord[] =>
    Object.entries(files).map(([path, text]) => ({
      path,
      mode: "100644",
      bytes: Buffer.from(text, "utf8"),
    }));

  const transport: CollectionGitTransport = {
    readRef: async (request) => {
      calls.readRef += 1;
      const state = stateOf(request.destinationId, request.ref);
      return { ok: true, value: { ref: request.ref, tip: state.tip } };
    },
    listInboxes: async () => ({
      ok: false,
      error: { kind: "io", operation: "listInboxes", reason: "unused" },
    }),
    readTree: async (request) => {
      calls.readTree += 1;
      const state = stateOf(request.destinationId, request.ref);
      if (state.tip === null)
        return {
          ok: false,
          error: { kind: "missing-ref", ref: request.ref },
        };
      if (state.tip !== request.tip)
        return {
          ok: false,
          error: {
            kind: "conflict",
            ref: request.ref,
            expectedTip: request.tip,
            actualTip: state.tip,
          },
        };
      const files = state.history.get(state.tip) ?? {};
      return {
        ok: true,
        value: { ref: request.ref, tip: state.tip, records: recordsOf(files) },
      };
    },
    publishTree: async (request) => {
      calls.publishTree += 1;
      const state = stateOf(request.destinationId, request.ref);
      if (options.advanceBeforePublish === true) state.tip = nextTip();
      if (state.tip !== request.expectedTip) {
        const error: GitTransportError = {
          kind: "conflict",
          ref: request.ref,
          expectedTip: request.expectedTip,
          actualTip: state.tip ?? "",
        };
        return { ok: false, error };
      }
      const files: Record<string, string> = {};
      for (const record of request.records)
        files[record.path] = Buffer.from(record.bytes).toString("utf8");
      const tip = nextTip();
      state.tip = tip;
      state.history.set(tip, files);
      if (options.loseResponse === true)
        return {
          ok: false,
          error: {
            kind: "io",
            operation: "publishTree",
            reason: "response-lost",
          } satisfies GitTransportError,
        };
      const value: PublishTreeResult = { ref: request.ref, tip };
      return {
        ok: true,
        value,
      } satisfies GitTransportOutcome<PublishTreeResult>;
    },
  };

  return {
    transport,
    calls,
    tipOf: (destinationId, ref) => stateOf(destinationId, ref).tip,
    filesOf: (destinationId, ref) => {
      const state = stateOf(destinationId, ref);
      if (state.tip === null) return {};
      return state.history.get(state.tip) ?? {};
    },
    seed: async (destinationId, ref, files) => {
      const state = stateOf(destinationId, ref);
      const tip = nextTip();
      state.tip = tip;
      state.history.set(tip, files);
    },
    advance: (destinationId, ref) => {
      const state = stateOf(destinationId, ref);
      state.tip = nextTip();
    },
  };
}

function branch(): string {
  const result = learningsInboxBranch(MACHINE_ID);
  if (!result.ok) throw new Error("fixture machine id is invalid");
  return result.branch;
}

function eventPath(eventId: string): string {
  const path = learningsInboxEventPath(MACHINE_ID, eventId);
  if (!path.ok) throw new Error("fixture event id is invalid");
  return path.path;
}

function sendDeps(
  memory: MemoryTransport,
  events: readonly CollectionEvent[],
  overrides: Partial<SendDeps> = {},
): { deps: SendDeps; sent: SentRecord[] } {
  const sent: SentRecord[] = [];
  const deps: SendDeps = {
    destination: DESTINATION,
    machineId: MACHINE_ID,
    events,
    transport: memory.transport,
    recheckRoute: () => routed(),
    writeSent: async (record) => {
      sent.push(record);
      return { ok: true };
    },
    ...overrides,
  };
  return { deps, sent };
}

describe("agent-collection send", () => {
  it("pending の event を machine ごとの inbox branch へ送り、sent を確定する", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(901), sequence: 1 });
    const { deps, sent } = sendDeps(memory, [event]);
    const report = await sendPending(deps);

    deepStrictEqual(
      report.results.map((result) => result.kind),
      ["sent"],
    );
    const outcome = report.results[0];
    if (outcome === undefined || outcome.kind !== "sent")
      throw new Error("expected sent");
    strictEqual(outcome.reconciled, false);
    strictEqual(report.tip, memory.tipOf("acme", branch()));
    strictEqual(sent.length, 1);
    strictEqual(sent[0]?.eventId, event.eventId);
    strictEqual(sent[0]?.sentCommit, event.sourceCommit);
    strictEqual(sent[0]?.remoteTip, report.tip);
    deepStrictEqual(Object.keys(memory.filesOf("acme", branch())), [
      eventPath(event.eventId),
    ]);
    strictEqual(
      memory.filesOf("acme", branch())[eventPath(event.eventId)],
      serializeCollectionEvent(event),
    );
  });

  it("同じ ID/hash の再送は冪等に終わり、push しない", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(902), sequence: 1 });
    const first = sendDeps(memory, [event]);
    await sendPending(first.deps);
    const publishesAfterFirst = memory.calls.publishTree;

    const second = sendDeps(memory, [event]);
    const report = await sendPending(second.deps);
    deepStrictEqual(
      report.results.map((result) => result.kind),
      ["already-sent"],
    );
    strictEqual(memory.calls.publishTree, publishesAfterFirst);
    strictEqual(second.sent.length, 1);
  });

  it("同じ ID で本文が違う event を拒否する", async () => {
    const memory = memoryTransport();
    const eventId = makeUuid(903);
    const original = makePutEvent({ eventId, sequence: 1 });
    await memory.seed("acme", branch(), {
      [eventPath(eventId)]: serializeCollectionEvent(original),
    });
    const changed = makePutEvent({
      eventId,
      sequence: 1,
      payload: {
        title: "別の見出し",
        body: "別の本文。",
        on: null,
        src: null,
        why: null,
        updated: "2026-10-16T00:00:00Z",
      },
    });
    const { deps, sent } = sendDeps(memory, [changed]);
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      { eventId, kind: "rejected", reason: "hash-mismatch" },
    ]);
    strictEqual(sent.length, 0);
  });

  it("push 直前に no-sync へ変わった event を送らない", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(904), sequence: 1 });
    const { deps } = sendDeps(memory, [event], {
      recheckRoute: () => ({ kind: "local-only", reason: "no-sync" }),
    });
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      {
        eventId: event.eventId,
        kind: "held",
        reason: "local-only",
        routeReason: "no-sync",
      },
    ]);
    strictEqual(memory.calls.publishTree, 0);
    deepStrictEqual(memory.filesOf("acme", branch()), {});
  });

  it("origin が曖昧なら blocked として保留する", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(905), sequence: 1 });
    const { deps } = sendDeps(memory, [event], {
      recheckRoute: () => ({ kind: "blocked", reason: "ambiguous-origin" }),
    });
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      {
        eventId: event.eventId,
        kind: "held",
        reason: "blocked",
        routeReason: "ambiguous-origin",
      },
    ]);
  });

  it("設定の repo が変わった（policyHash が違う）event を送らない", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(906), sequence: 1 });
    const { deps } = sendDeps(memory, [event], {
      recheckRoute: () => ({
        kind: "routed",
        sourceRepo: REPO_KEY,
        destination: { ...DESTINATION, policyHash: OTHER_POLICY },
      }),
    });
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      { eventId: event.eventId, kind: "held", reason: "destination-changed" },
    ]);
    strictEqual(memory.calls.publishTree, 0);
  });

  it("別 destination の pending と別端末の event を混ぜて送らない", async () => {
    const memory = memoryTransport();
    const foreignDestination = makePutEvent({
      eventId: makeUuid(907),
      destination: "personal",
    });
    const foreignMachine = makePutEvent({
      eventId: makeUuid(908),
      sourceEntry: {
        machineId: OTHER_MACHINE_ID,
        repoKey: REPO_KEY,
        localId: "L-000000000001",
      },
    });
    const { deps } = sendDeps(memory, [foreignDestination, foreignMachine]);
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      {
        eventId: foreignDestination.eventId,
        kind: "held",
        reason: "foreign-destination",
      },
      {
        eventId: foreignMachine.eventId,
        kind: "held",
        reason: "foreign-machine",
      },
    ]);
    strictEqual(memory.calls.readRef, 0);
    strictEqual(memory.calls.publishTree, 0);
  });

  it("宛先検証に失敗したら送らずに保留する", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(909), sequence: 1 });
    const { deps } = sendDeps(memory, [event], {
      authorize: async () => ({ ok: false, reason: "insufficient-permission" }),
    });
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      { eventId: event.eventId, kind: "held", reason: "auth" },
    ]);
    strictEqual(memory.calls.publishTree, 0);
  });

  it("push の競合は成功にせず、確認できるまで sent にしない", async () => {
    const memory = memoryTransport({ advanceBeforePublish: true });
    const event = makePutEvent({ eventId: makeUuid(910), sequence: 1 });
    const { deps, sent } = sendDeps(memory, [event]);
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      { eventId: event.eventId, kind: "failed", reason: "conflict" },
    ]);
    strictEqual(sent.length, 0);
  });

  it("push の応答を失っても remote を読み直して sent にする", async () => {
    const memory = memoryTransport({ loseResponse: true });
    const event = makePutEvent({ eventId: makeUuid(911), sequence: 1 });
    const { deps, sent } = sendDeps(memory, [event]);
    const report = await sendPending(deps);
    const outcome = report.results[0];
    if (outcome === undefined || outcome.kind !== "sent")
      throw new Error(
        `expected reconciled sent: ${JSON.stringify(report.results)}`,
      );
    strictEqual(outcome.reconciled, true);
    strictEqual(sent.length, 1);
  });

  it("配送後の sent 記録に失敗したら成功件数に数えず、再実行で冪等に終わる", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(912), sequence: 1 });
    const broken = sendDeps(memory, [event], {
      writeSent: async () => ({ ok: false, reason: "write-failed" }),
    });
    const failed = await sendPending(broken.deps);
    deepStrictEqual(failed.results, [
      {
        eventId: event.eventId,
        kind: "sent-record-failed",
        tip: failed.tip ?? "",
      },
    ]);
    // remote には届いている。
    strictEqual(
      Object.hasOwn(memory.filesOf("acme", branch()), eventPath(event.eventId)),
      true,
    );

    const retry = sendDeps(memory, [event]);
    const report = await sendPending(retry.deps);
    deepStrictEqual(
      report.results.map((result) => result.kind),
      ["already-sent"],
    );
    strictEqual(retry.sent.length, 1);
  });

  it("stream 順に並べ、複数 event を 1 回の push にまとめる", async () => {
    const memory = memoryTransport();
    const first = makePutEvent({ eventId: makeUuid(913), sequence: 1 });
    const second = makePutEvent({
      eventId: makeUuid(914),
      sequence: 2,
      previousEventId: first.eventId,
      expected: { kind: "revision", value: 1 },
      payload: {
        title: "二つ目",
        body: "二つ目の本文。",
        on: null,
        src: null,
        why: null,
        updated: "2026-10-16T00:00:00Z",
      },
    });
    const { deps, sent } = sendDeps(memory, [second, first]);
    const report = await sendPending(deps);
    deepStrictEqual(
      report.results.map((result) => [result.eventId, result.kind]),
      [
        [first.eventId, "sent"],
        [second.eventId, "sent"],
      ],
    );
    strictEqual(memory.calls.publishTree, 1);
    deepStrictEqual(
      Object.keys(memory.filesOf("acme", branch())).sort(),
      [eventPath(first.eventId), eventPath(second.eventId)].sort(),
    );
    deepStrictEqual(
      sent.map((record) => record.eventId),
      [first.eventId, second.eventId],
    );
  });

  it("候補ごとに policy を再評価し、途中で止まった分だけ保留する", async () => {
    const memory = memoryTransport();
    const first = makePutEvent({ eventId: makeUuid(915), sequence: 1 });
    const second = makePutEvent({
      eventId: makeUuid(916),
      sequence: 2,
      previousEventId: first.eventId,
      expected: { kind: "revision", value: 1 },
      payload: {
        title: "二つ目",
        body: "二つ目の本文。",
        on: null,
        src: null,
        why: null,
        updated: "2026-10-16T00:00:00Z",
      },
    });
    const { deps } = sendDeps(memory, [first, second], {
      recheckRoute: (event) =>
        event.eventId === second.eventId
          ? { kind: "local-only", reason: "disabled" }
          : routed(),
    });
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      {
        eventId: first.eventId,
        kind: "sent",
        tip: report.tip ?? "",
        reconciled: false,
      },
      {
        eventId: second.eventId,
        kind: "held",
        reason: "local-only",
        routeReason: "disabled",
      },
    ]);
    deepStrictEqual(Object.keys(memory.filesOf("acme", branch())), [
      eventPath(first.eventId),
    ]);
  });
});

describe("agent-collection send ordering and duplicates", () => {
  it("authorize 中に no-sync へ変わったら publish しない", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(930), sequence: 1 });
    let noSync = false;
    const { deps, sent } = sendDeps(memory, [event], {
      recheckRoute: () =>
        noSync ? { kind: "local-only", reason: "no-sync" } : routed(),
      authorize: async () => {
        noSync = true;
        return { ok: true };
      },
    });
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      {
        eventId: event.eventId,
        kind: "held",
        reason: "local-only",
        routeReason: "no-sync",
      },
    ]);
    strictEqual(memory.calls.publishTree, 0);
    strictEqual(sent.length, 0);
    deepStrictEqual(memory.filesOf("acme", branch()), {});
  });

  it("authorize 中に宛先 repo が変わったら publish しない", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(931), sequence: 1 });
    let changed = false;
    const { deps } = sendDeps(memory, [event], {
      recheckRoute: () =>
        changed
          ? {
              kind: "routed",
              sourceRepo: REPO_KEY,
              destination: { ...DESTINATION, policyHash: OTHER_POLICY },
            }
          : routed(),
      authorize: async () => {
        changed = true;
        return { ok: true };
      },
    });
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      { eventId: event.eventId, kind: "held", reason: "destination-changed" },
    ]);
    strictEqual(memory.calls.publishTree, 0);
  });

  it("同じ ID で内容が違う pending を 2 件とも publish しない", async () => {
    const memory = memoryTransport();
    const eventId = makeUuid(932);
    const first = makePutEvent({ eventId, sequence: 1 });
    const second = makePutEvent({
      eventId,
      sequence: 1,
      payload: {
        title: "別の見出し",
        body: "別の本文。",
        on: null,
        src: null,
        why: null,
        updated: "2026-10-16T00:00:00Z",
      },
    });
    const { deps, sent } = sendDeps(memory, [first, second]);
    const report = await sendPending(deps);
    deepStrictEqual(report.results, [
      { eventId, kind: "rejected", reason: "hash-mismatch" },
      { eventId, kind: "rejected", reason: "hash-mismatch" },
    ]);
    strictEqual(memory.calls.publishTree, 0);
    strictEqual(sent.length, 0);
    deepStrictEqual(memory.filesOf("acme", branch()), {});
  });

  it("同じ ID で同じ内容の重複 pending は 1 件だけ送る", async () => {
    const memory = memoryTransport();
    const event = makePutEvent({ eventId: makeUuid(933), sequence: 1 });
    const { deps, sent } = sendDeps(memory, [event, { ...event }]);
    const report = await sendPending(deps);
    deepStrictEqual(
      report.results.map((result) => result.kind),
      ["sent", "sent"],
    );
    strictEqual(memory.calls.publishTree, 1);
    // 同じ ID は 1 件だけ送り、sent も 1 件に固定する（冪等）。
    strictEqual(sent.length, 1);
    strictEqual(Object.keys(memory.filesOf("acme", branch())).length, 1);
  });
});
