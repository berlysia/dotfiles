// outbox の event を宛先の inbox branch へ送る。J2 の走査実装には依存せず、
// 候補 event を受け取って配送だけを行う。
//
// - push 直前に候補ごとの宛先・policyHash・no-sync を再評価し、変わっていれば送らない。
// - 未送信 commit の履歴は再利用しない。remote tip の tree に許可 event だけを
//   足して組み直すので、対象外の本文が混じらない。
// - 同じ ID で同じ hash が remote にあれば成功（冪等）。同じ ID で違う本文は拒否。
// - push の応答を失ったら remote を読み直し、確認できるまで sent にしない。
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  collectionEventHash,
  parseCollectionEvent,
  serializeCollectionEvent,
} from "./events.ts";
import {
  destinationPaths,
  learningsInboxBranch,
  learningsInboxEventPath,
} from "./paths.ts";
import { parseInboxTree, type InboxEventRecord } from "./remote-tree.ts";
import {
  RECEIVE_MAX_BYTES,
  UUID_PATTERN,
  type BlockedReason,
  type CollectionEvent,
  type CollectionGitTransport,
  type DestinationRef,
  type GitTransportError,
  type LocalOnlyReason,
  type RemoteTreeRecord,
  type RouteDecision,
  type SentRecord,
} from "./types.ts";

export type HeldReason =
  | "local-only"
  | "blocked"
  | "destination-changed"
  | "foreign-destination"
  | "foreign-machine"
  | "invalid-event"
  | "invalid-machine"
  | "auth"
  | "not-attempted";

export type SendFailureReason =
  | "conflict"
  | "auth"
  | "io"
  | "invalid-tree"
  | "capacity"
  | "missing-ref";

export type SendEventOutcome =
  | { eventId: string; kind: "sent"; tip: string; reconciled: boolean }
  | { eventId: string; kind: "already-sent"; tip: string }
  | { eventId: string; kind: "sent-record-failed"; tip: string }
  | {
      eventId: string;
      kind: "held";
      reason: HeldReason;
      routeReason?: LocalOnlyReason | BlockedReason;
    }
  | { eventId: string; kind: "rejected"; reason: "hash-mismatch" }
  | { eventId: string; kind: "failed"; reason: SendFailureReason };

export type SendReport = {
  destinationId: string;
  machineId: string;
  /** 送信後の inbox branch tip（不明なら null）。 */
  tip: string | null;
  results: readonly SendEventOutcome[];
};

export type SentWriteResult = { ok: true } | { ok: false; reason: string };

export type SendDeps = {
  destination: DestinationRef;
  machineId: string;
  /** pending/<eventId>.json を読んだ結果（宛先混入も呼出側のまま渡してよい）。 */
  events: readonly CollectionEvent[];
  transport: CollectionGitTransport;
  /** push 直前に呼ぶ。J1 の resolveDestination を設定・origin・no-sync につなぐ。 */
  recheckRoute: (event: CollectionEvent) => RouteDecision;
  writeSent: (record: SentRecord) => Promise<SentWriteResult>;
  /** 書き込み前の宛先検証（J1 の verifyDestination）。省略時は呼出側の責任。 */
  authorize?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  maxBytes?: number;
};

const streamKey = (event: CollectionEvent): string =>
  `${event.sourceEntry.machineId}/${event.sourceEntry.repoKey}/${event.sourceEntry.localId}`;

function compareEvents(left: CollectionEvent, right: CollectionEvent): number {
  const leftKey = streamKey(left);
  const rightKey = streamKey(right);
  if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  return left.eventId < right.eventId
    ? -1
    : left.eventId > right.eventId
      ? 1
      : 0;
}

function failureOf(error: GitTransportError): SendFailureReason {
  switch (error.kind) {
    case "auth":
      return "auth";
    case "capacity-exceeded":
      return "capacity";
    case "invalid-tree":
      return "invalid-tree";
    case "conflict":
    case "not-fast-forward":
      return "conflict";
    case "missing-ref":
      return "missing-ref";
    default:
      return "io";
  }
}

/** sent/<eventId>.json を原子的に書く既定の writer。 */
export function createSentWriter(
  home: string,
  destinationId: string,
): (record: SentRecord) => Promise<SentWriteResult> {
  return async (record) => {
    if (!UUID_PATTERN.test(record.eventId))
      return { ok: false, reason: "invalid-event-id" };
    const paths = destinationPaths(home, destinationId);
    if (!paths.ok) return { ok: false, reason: "invalid-destination-id" };
    if ((await sentPathIssue(home, paths.paths.sent)) !== null)
      return { ok: false, reason: "unsafe-path" };
    const target = join(paths.paths.sent, `${record.eventId}.json`);
    const tmp = `${target}.tmp-${randomBytes(6).toString("hex")}`;
    let handle: FileHandle | null = null;
    try {
      await mkdir(paths.paths.sent, { recursive: true, mode: 0o700 });
      handle = await open(tmp, "w", 0o600);
      await handle.writeFile(
        `${JSON.stringify({
          eventId: record.eventId,
          sentCommit: record.sentCommit,
          remoteTip: record.remoteTip,
        })}\n`,
      );
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(tmp, target);
      await syncDirectory(paths.paths.sent);
      return { ok: true };
    } catch {
      if (handle !== null) await handle.close().catch(() => undefined);
      await rm(tmp, { force: true }).catch(() => undefined);
      return { ok: false, reason: "write-failed" };
    }
  };
}

/**
 * home から sent ディレクトリまでの各 component を検査する。途中の symlink は
 * 書き込み先を差し替えるため拒否する。
 */
async function sentPathIssue(
  home: string,
  target: string,
): Promise<string | null> {
  const rel = relative(home, target);
  if (rel === "") return null;
  if (rel.startsWith("..") || isAbsolute(rel)) return "outside-home";
  let current = home;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) return "symlink-component";
      if (!stats.isDirectory()) return "not-directory";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return "unreadable";
    }
  }
  return null;
}

/** ディレクトリの fsync。未対応の環境だけを許容し、実際の失敗は返さない。 */
async function syncDirectory(path: string): Promise<void> {
  try {
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === "EINVAL" ||
      code === "ENOTSUP" ||
      code === "EISDIR" ||
      code === "ENOSYS"
    )
      return;
    throw error;
  }
}

type PublishPlan = {
  event: CollectionEvent;
  path: string;
  bytes: Uint8Array;
};

/**
 * 候補 event を inbox branch へ送る。1 回の push で複数 event をまとめ、
 * 結果は候補ごとに返す（成功件数だけを記録し、残りは保留）。
 */
export async function sendPending(deps: SendDeps): Promise<SendReport> {
  const destinationId = deps.destination.id;
  const maxBytes = deps.maxBytes ?? RECEIVE_MAX_BYTES;
  const results = new Map<string, SendEventOutcome>();
  const ordered = [...deps.events].sort(compareEvents);
  const finish = (tip: string | null): SendReport => ({
    destinationId,
    machineId: deps.machineId,
    tip,
    results: ordered.map(
      (event) =>
        results.get(event.eventId) ?? {
          eventId: event.eventId,
          kind: "held" as const,
          reason: "not-attempted" as const,
        },
    ),
  });

  const branch = learningsInboxBranch(deps.machineId);
  if (!branch.ok) {
    for (const event of ordered)
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: "invalid-machine",
      });
    return finish(null);
  }

  // 1. 構造の検証。宛先・端末が違う pending は送らない。
  const structural: CollectionEvent[] = [];
  for (const event of ordered) {
    if (results.has(event.eventId)) continue;
    if (!parseCollectionEvent(serializeCollectionEvent(event)).ok) {
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: "invalid-event",
      });
      continue;
    }
    if (event.destination !== destinationId) {
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: "foreign-destination",
      });
      continue;
    }
    if (event.sourceEntry.machineId !== deps.machineId) {
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: "foreign-machine",
      });
      continue;
    }
    structural.push(event);
  }

  // 2. 同じ event ID で内容が違う pending は決定的に拒否し、どちらも送らない。
  //    同じ ID で同じ hash の重複は 1 件だけ送る（冪等）。
  const hashesById = new Map<string, Set<string>>();
  for (const event of structural) {
    const hashes = hashesById.get(event.eventId) ?? new Set<string>();
    hashes.add(collectionEventHash(event));
    hashesById.set(event.eventId, hashes);
  }
  const candidates: CollectionEvent[] = [];
  const planned = new Set<string>();
  for (const event of structural) {
    if ((hashesById.get(event.eventId)?.size ?? 0) > 1) {
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "rejected",
        reason: "hash-mismatch",
      });
      continue;
    }
    if (planned.has(event.eventId)) continue;
    planned.add(event.eventId);
    candidates.push(event);
  }
  if (candidates.length === 0) return finish(null);

  // 3. 現在の inbox branch を読む（冪等判定と tree の材料）。
  const refRequest = { destinationId, ref: branch.branch } as const;
  const readRef = await deps.transport.readRef(refRequest);
  if (!readRef.ok) {
    for (const event of candidates)
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "failed",
        reason: failureOf(readRef.error),
      });
    return finish(null);
  }
  const tip = readRef.value.tip;
  let existingRecords: readonly RemoteTreeRecord[] = [];
  const existing = new Map<string, InboxEventRecord>();
  if (tip !== null) {
    const tree = await deps.transport.readTree({
      ...refRequest,
      tip,
      maxBytes,
    });
    if (!tree.ok) {
      for (const event of candidates)
        results.set(event.eventId, {
          eventId: event.eventId,
          kind: "failed",
          reason: failureOf(tree.error),
        });
      return finish(tip);
    }
    const parsed = parseInboxTree({
      destinationId,
      ref: branch.branch,
      machineId: deps.machineId,
      records: tree.value.records,
    });
    if (!parsed.ok) {
      for (const event of candidates)
        results.set(event.eventId, {
          eventId: event.eventId,
          kind: "failed",
          reason: "invalid-tree",
        });
      return finish(tip);
    }
    existingRecords = tree.value.records;
    for (const record of parsed.events)
      existing.set(record.event.eventId, record);
  }

  // 4. 書き込み前の宛先検証を先に済ませる。authorize の待ち時間に no-sync や
  //    宛先が変わっても、その後に再評価してから publish する。
  const authorized =
    deps.authorize === undefined
      ? { ok: true as const }
      : await deps.authorize();
  if (!authorized.ok) {
    for (const event of candidates)
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: "auth",
      });
    return finish(tip);
  }

  const plan: PublishPlan[] = [];
  const delivered: {
    event: CollectionEvent;
    tip: string;
    kind: "sent" | "already-sent";
    reconciled: boolean;
  }[] = [];
  for (const event of candidates) {
    // 宛先・policyHash・no-sync を publish の直前に再評価する（await を挟まない）。
    const decision = deps.recheckRoute(event);
    if (decision.kind !== "routed") {
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: decision.kind === "blocked" ? "blocked" : "local-only",
        routeReason: decision.reason,
      });
      continue;
    }
    if (
      decision.destination.id !== destinationId ||
      decision.destination.repo !== deps.destination.repo ||
      decision.destination.policyHash !== deps.destination.policyHash ||
      event.policyHash !== deps.destination.policyHash
    ) {
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: "destination-changed",
      });
      continue;
    }
    const known = existing.get(event.eventId);
    if (known !== undefined) {
      if (known.hash === collectionEventHash(event)) {
        delivered.push({
          event,
          tip: tip ?? "",
          kind: "already-sent",
          reconciled: false,
        });
      } else {
        results.set(event.eventId, {
          eventId: event.eventId,
          kind: "rejected",
          reason: "hash-mismatch",
        });
      }
      continue;
    }
    const path = learningsInboxEventPath(deps.machineId, event.eventId);
    if (!path.ok) {
      results.set(event.eventId, {
        eventId: event.eventId,
        kind: "held",
        reason: "invalid-event",
      });
      continue;
    }
    plan.push({
      event,
      path: path.path,
      bytes: Buffer.from(serializeCollectionEvent(event), "utf8"),
    });
  }

  if (plan.length > 0) {
    const records: RemoteTreeRecord[] = [
      ...existingRecords,
      ...plan.map((item) => ({
        path: item.path,
        mode: "100644" as const,
        bytes: item.bytes,
      })),
    ];
    const published = await deps.transport.publishTree({
      ...refRequest,
      expectedTip: tip,
      records,
      message: `agent-collection: inbox ${destinationId} ${plan.length} event(s)`,
    });
    if (published.ok) {
      for (const item of plan)
        delivered.push({
          event: item.event,
          tip: published.value.tip,
          kind: "sent",
          reconciled: false,
        });
    } else {
      // 応答喪失の照合: 同じ ID/hash が remote にあれば配送済みとして扱う。
      const reconciled = await reconcile(
        deps,
        branch.branch,
        plan,
        failureOf(published.error),
        maxBytes,
      );
      for (const outcome of reconciled)
        if (outcome.kind !== "sent") results.set(outcome.eventId, outcome);
      const planById = new Map(
        plan.map((item) => [item.event.eventId, item.event]),
      );
      for (const outcome of reconciled) {
        if (outcome.kind !== "sent" || outcome.tip === "") continue;
        const event = planById.get(outcome.eventId);
        if (event === undefined) continue;
        delivered.push({
          event,
          tip: outcome.tip,
          kind: "sent",
          reconciled: outcome.reconciled,
        });
      }
    }
  }

  // 5. 配送できた event だけ sent を確定する。記録に失敗したらそこで止め、
  //    残りは未着手として保留する（成功件数に数えない）。
  let recordFailure = false;
  for (const item of delivered) {
    if (recordFailure) {
      results.set(item.event.eventId, {
        eventId: item.event.eventId,
        kind: "held",
        reason: "not-attempted",
      });
      continue;
    }
    const written = await deps.writeSent({
      eventId: item.event.eventId,
      sentCommit: item.event.sourceCommit,
      remoteTip: item.tip,
    });
    if (written.ok) {
      results.set(
        item.event.eventId,
        item.kind === "already-sent"
          ? { eventId: item.event.eventId, kind: "already-sent", tip: item.tip }
          : {
              eventId: item.event.eventId,
              kind: "sent",
              tip: item.tip,
              reconciled: item.reconciled,
            },
      );
    } else {
      recordFailure = true;
      results.set(item.event.eventId, {
        eventId: item.event.eventId,
        kind: "sent-record-failed",
        tip: item.tip,
      });
    }
  }

  const lastTip =
    delivered.length > 0 ? (delivered[delivered.length - 1]?.tip ?? tip) : tip;
  return finish(lastTip);
}

/**
 * push の結果が不明なときに remote を読み直す。同じ ID/hash があれば配送済み、
 * 同じ ID で違う本文なら拒否、見つからなければ失敗として返す。
 */
async function reconcile(
  deps: SendDeps,
  ref: string,
  plan: readonly PublishPlan[],
  fallback: SendFailureReason,
  maxBytes: number,
): Promise<SendEventOutcome[]> {
  const outcomes: SendEventOutcome[] = [];
  const readRef = await deps.transport.readRef({
    destinationId: deps.destination.id,
    ref,
  });
  if (!readRef.ok || readRef.value.tip === null) {
    for (const item of plan)
      outcomes.push({
        eventId: item.event.eventId,
        kind: "failed",
        reason: readRef.ok ? fallback : failureOf(readRef.error),
      });
    return outcomes;
  }
  const tip = readRef.value.tip;
  const tree = await deps.transport.readTree({
    destinationId: deps.destination.id,
    ref,
    tip,
    maxBytes,
  });
  if (!tree.ok) {
    for (const item of plan)
      outcomes.push({
        eventId: item.event.eventId,
        kind: "failed",
        reason: failureOf(tree.error),
      });
    return outcomes;
  }
  const parsed = parseInboxTree({
    destinationId: deps.destination.id,
    ref,
    machineId: deps.machineId,
    records: tree.value.records,
  });
  if (!parsed.ok) {
    for (const item of plan)
      outcomes.push({
        eventId: item.event.eventId,
        kind: "failed",
        reason: "invalid-tree",
      });
    return outcomes;
  }
  const remote = new Map(
    parsed.events.map((record) => [record.event.eventId, record.hash]),
  );
  for (const item of plan) {
    const hash = remote.get(item.event.eventId);
    if (hash === undefined) {
      outcomes.push({
        eventId: item.event.eventId,
        kind: "failed",
        reason: fallback,
      });
    } else if (hash === collectionEventHash(item.event)) {
      outcomes.push({
        eventId: item.event.eventId,
        kind: "sent",
        tip,
        reconciled: true,
      });
    } else {
      outcomes.push({
        eventId: item.event.eventId,
        kind: "rejected",
        reason: "hash-mismatch",
      });
    }
  }
  return outcomes;
}
