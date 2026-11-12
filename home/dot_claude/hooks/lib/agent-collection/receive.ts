// 受信。catalog branch を object として読み、検証した 1 世代だけを cache へ
// 原子的に入れ替える。adoption（採用・競合）の判断はここではしない（J4）。
//
// - 上限: catalog 16MiB。単体で超過したら capacity-exceeded として停止し、
//   再試行だけで解消すると表示しない（旧 cache は残す）。
// - state・receipts・entries の対応が崩れていれば世代全体を拒否する。
// - 失敗しても旧 cache を消さず、status 用に理由を残す。
import {
  recordReceiveFailure,
  readGeneration,
  writeGeneration,
  type CacheDeps,
  type CacheFs,
  type CacheGeneration,
  type CacheReadResult,
} from "./cache.ts";
import { learningsInboxBranch } from "./paths.ts";
import {
  parseCatalogTree,
  parseInboxTree,
  type InboxEventRecord,
} from "./remote-tree.ts";
import {
  CATALOG_MAX_BYTES,
  LEARNINGS_CATALOG_BRANCH,
  RECEIVE_MAX_BYTES,
  type CollectionGitTransport,
  type GitTransportError,
} from "./types.ts";

export type ReceiveFailureReason =
  | "io"
  | "auth"
  | "invalid-tree"
  | "inconsistent"
  | "capacity-exceeded"
  | "conflict"
  | "cache-write";

export type ReceiveResult =
  | { kind: "updated"; destinationId: string; generation: CacheGeneration }
  | { kind: "unchanged"; destinationId: string; generation: CacheGeneration }
  | { kind: "empty"; destinationId: string }
  | {
      kind: "failed";
      destinationId: string;
      reason: ReceiveFailureReason;
      detail: string;
    };

export type ReceiveDeps = {
  home: string;
  transport: CollectionGitTransport;
  fs?: CacheFs;
  now?: () => Date;
};

export type ReceiveRequest = {
  destinationId: string;
  /** 現在の route policy。違う policyHash の旧 cache は使わない。 */
  policyHash: string;
};

function cacheDepsOf(deps: ReceiveDeps): CacheDeps {
  return {
    home: deps.home,
    ...(deps.fs === undefined ? {} : { fs: deps.fs }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
}

function transportFailure(
  error: GitTransportError,
  operation: "readRef" | "readTree",
): { reason: ReceiveFailureReason; detail: string } {
  switch (error.kind) {
    case "auth":
      return { reason: "auth", detail: "auth" };
    case "capacity-exceeded":
      return {
        reason: "capacity-exceeded",
        detail: `limit ${error.limit}, actual ${error.actual}`,
      };
    case "invalid-tree":
      return {
        reason: "invalid-tree",
        detail: `${error.path}: ${error.reason}`,
      };
    case "conflict":
    case "not-fast-forward":
      return { reason: "conflict", detail: `${operation}: ref moved` };
    case "missing-ref":
      // 呼出側が先に empty として扱う。ここへ来たら読み出し中に ref が消えた。
      return { reason: "conflict", detail: `missing-ref: ${error.ref}` };
    default:
      return {
        reason: "io",
        detail: `${operation}: ${error.operation === operation ? error.reason : error.operation}`,
      };
  }
}

/**
 * catalog branch を読み、検証した世代を cache の current にする。
 * `empty` は「まだ catalog が無い」であり失敗ではない（status を汚さない）。
 */
export async function receiveCatalog(
  deps: ReceiveDeps,
  request: ReceiveRequest,
): Promise<ReceiveResult> {
  const cacheDeps = cacheDepsOf(deps);
  const destinationId = request.destinationId;
  const fail = async (
    reason: ReceiveFailureReason,
    detail: string,
  ): Promise<ReceiveResult> => {
    await recordReceiveFailure(cacheDeps, {
      destinationId,
      reason: `${reason}: ${detail}`,
    });
    return { kind: "failed", destinationId, reason, detail };
  };

  const ref = LEARNINGS_CATALOG_BRANCH;
  const refRead = await deps.transport.readRef({ destinationId, ref });
  if (!refRead.ok) {
    const mapped = transportFailure(refRead.error, "readRef");
    if (refRead.error.kind === "missing-ref")
      return { kind: "empty", destinationId };
    return fail(mapped.reason, mapped.detail);
  }
  const tip = refRead.value.tip;
  if (tip === null) return { kind: "empty", destinationId };

  const tree = await deps.transport.readTree({
    destinationId,
    ref,
    tip,
    maxBytes: CATALOG_MAX_BYTES,
  });
  if (!tree.ok) {
    if (tree.error.kind === "missing-ref")
      return { kind: "empty", destinationId };
    const mapped = transportFailure(tree.error, "readTree");
    return fail(mapped.reason, mapped.detail);
  }

  const parsed = parseCatalogTree({
    destinationId,
    ref,
    tip,
    records: tree.value.records,
  });
  if (!parsed.ok) {
    const error = parsed.error;
    if (error.kind === "inconsistent")
      return fail("inconsistent", `${error.reason}: ${error.detail}`);
    if (error.kind === "snapshot")
      return fail("invalid-tree", `${error.reason}: ${error.detail}`);
    if (error.kind === "missing-state")
      return fail("invalid-tree", "missing-state");
    if (error.kind === "unexpected-path")
      return fail("invalid-tree", error.path);
    return fail("invalid-tree", error.path);
  }

  const current: CacheReadResult = await readGeneration(cacheDeps, {
    destinationId,
    policyHash: request.policyHash,
  });
  if (
    current.ok &&
    current.generation.catalogCommit === tip &&
    current.generation.policyHash === request.policyHash
  )
    return { kind: "unchanged", destinationId, generation: current.generation };

  const written = await writeGeneration(cacheDeps, {
    destinationId,
    policyHash: request.policyHash,
    catalogCommit: tip,
    catalog: parsed.snapshot,
  });
  if (!written.ok) {
    if (written.reason === "inconsistent")
      return fail("inconsistent", "cache-consistency");
    if (written.reason === "io") return fail("cache-write", "io");
    if (written.reason === "oversize")
      return fail("capacity-exceeded", "catalog 16MiB");
    return fail("invalid-tree", written.reason);
  }
  return { kind: "updated", destinationId, generation: written.generation };
}

export type InboxReceiveResult =
  | { kind: "empty"; destinationId: string; machineId: string }
  | {
      kind: "events";
      destinationId: string;
      machineId: string;
      tip: string;
      events: readonly InboxEventRecord[];
    }
  | {
      kind: "failed";
      destinationId: string;
      machineId: string;
      reason: ReceiveFailureReason;
      detail: string;
    };

/**
 * 1 端末分の inbox branch を検証して全件返す。J3 は切り捨てない
 * （100 件の処理上限は採用する J4 が持つ）。サイズ上限は capacity-exceeded
 * として停止する。順序は stream 内 sequence 順、stream 間は識別子順。
 */
export async function receiveInboxEvents(
  deps: ReceiveDeps,
  request: { destinationId: string; machineId: string },
): Promise<InboxReceiveResult> {
  const destinationId = request.destinationId;
  const machineId = request.machineId;
  const branch = learningsInboxBranch(machineId);
  if (!branch.ok)
    return {
      kind: "failed",
      destinationId,
      machineId,
      reason: "invalid-tree",
      detail: "invalid-machine-id",
    };

  const refRead = await deps.transport.readRef({
    destinationId,
    ref: branch.branch,
  });
  if (!refRead.ok) {
    const mapped = transportFailure(refRead.error, "readRef");
    return {
      kind: "failed",
      destinationId,
      machineId,
      reason: mapped.reason,
      detail: mapped.detail,
    };
  }
  const tip = refRead.value.tip;
  if (tip === null) return { kind: "empty", destinationId, machineId };

  const tree = await deps.transport.readTree({
    destinationId,
    ref: branch.branch,
    tip,
    maxBytes: RECEIVE_MAX_BYTES,
  });
  if (!tree.ok) {
    const mapped = transportFailure(tree.error, "readTree");
    return {
      kind: "failed",
      destinationId,
      machineId,
      reason: mapped.reason,
      detail: mapped.detail,
    };
  }
  const parsed = parseInboxTree({
    destinationId,
    ref: branch.branch,
    machineId,
    records: tree.value.records,
  });
  if (!parsed.ok)
    return {
      kind: "failed",
      destinationId,
      machineId,
      reason: "invalid-tree",
      detail: parsed.error.kind,
    };

  const ordered = [...parsed.events].sort((left, right) => {
    const leftKey = `${left.event.sourceEntry.repoKey}/${left.event.sourceEntry.localId}`;
    const rightKey = `${right.event.sourceEntry.repoKey}/${right.event.sourceEntry.localId}`;
    if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    return left.event.sequence - right.event.sequence;
  });
  return {
    kind: "events",
    destinationId,
    machineId,
    tip,
    events: ordered,
  };
}
