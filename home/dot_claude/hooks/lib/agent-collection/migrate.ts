import type { RunGit } from "../run-git.ts";
// J7a: 既存 store からの初期移行と、共有 entry への提案の永続化に使う共通部品。
//
// 依存の向きを保つため、この module は agent-learnings を import しない。
// store の git 引数は journal.ts と同じ形をここで組み立て、store lock は CLI から注入する。
import {
  mkdirSync,
  readFileSync,
  openSync,
  closeSync,
  fstatSync,
  constants,
} from "node:fs";
import { join } from "node:path";
import { parseCollectionEvent, serializeCollectionEvent } from "./events.ts";
import {
  checkPathContainment,
  captureJournalChanges,
  payloadHashOf,
  readCommittedJournalTransactions,
  scanJournal,
  writeFileDurable,
} from "./journal.ts";
import {
  SOURCE_COMMIT_PATTERN,
  type CollectionEvent,
  type CollectionJournalEntry,
  type DestinationRef,
  type PutEvent,
  type RouteDecision,
  type SharedEntryPayload,
  type SourceEntry,
} from "./types.ts";

const gitArgs = (store: string, args: readonly string[]): string[] => [
  "--git-dir",
  join(store, ".git"),
  "--work-tree",
  store,
  ...args,
];

export type SnapshotRead =
  | { kind: "absent" }
  | { kind: "invalid"; reason: string }
  | { kind: "ok"; event: CollectionEvent };

export const PROPOSAL_DIR = "collection-proposals";
const MAX_SNAPSHOT_BYTES = 64 * 1024;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function snapshotPath(store: string, transactionId: string): string {
  return join(store, PROPOSAL_DIR, `${transactionId}.json`);
}

/** commit に含まれた snapshot を読む（working tree を根拠にしない）。 */
export function readCommittedSnapshot(input: {
  store: string;
  transactionId: string;
  commit: string;
  runGit: RunGit;
}): SnapshotRead {
  if (!UUID.test(input.transactionId))
    return { kind: "invalid", reason: "transaction-id" };
  if (!SOURCE_COMMIT_PATTERN.test(input.commit))
    return { kind: "invalid", reason: "commit" };
  const path = `${PROPOSAL_DIR}/${input.transactionId}.json`;
  const listed = input.runGit(
    gitArgs(input.store, ["ls-tree", "--name-only", input.commit, "--", path]),
    input.store,
  );
  if (!listed.ok) return { kind: "invalid", reason: "unreadable" };
  if (listed.stdout.trim() === "") return { kind: "absent" };
  const size = input.runGit(
    gitArgs(input.store, ["cat-file", "-s", `${input.commit}:${path}`]),
    input.store,
  );
  if (!size.ok) return { kind: "invalid", reason: "unreadable" };
  const length = Number(size.stdout.trim());
  if (!Number.isSafeInteger(length)) return { kind: "invalid", reason: "size" };
  if (length > MAX_SNAPSHOT_BYTES)
    return { kind: "invalid", reason: "too-large" };
  const blob = input.runGit(
    gitArgs(input.store, ["show", `${input.commit}:${path}`]),
    input.store,
  );
  if (!blob.ok) return { kind: "invalid", reason: "unreadable" };
  const parsed = parseCollectionEvent(blob.stdout);
  return parsed.ok
    ? { kind: "ok", event: parsed.event }
    : { kind: "invalid", reason: parsed.reason };
}

/**
 * work tree の snapshot を読む（未確定の再試行用）。symlink・過大・壊れた内容は
 * invalid として返し、上書きしない。
 */
export function readWorkTreeSnapshot(
  store: string,
  transactionId: string,
): SnapshotRead {
  if (!UUID.test(transactionId))
    return { kind: "invalid", reason: "transaction-id" };
  const path = snapshotPath(store, transactionId);
  const contained = checkPathContainment(store, path);
  if (!contained.ok)
    return contained.reason === "missing"
      ? { kind: "absent" }
      : { kind: "invalid", reason: contained.reason };
  let text: string;
  try {
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES)
        return { kind: "invalid", reason: "size" };
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "invalid", reason: "unreadable" };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_SNAPSHOT_BYTES)
    return { kind: "invalid", reason: "too-large" };
  const parsed = parseCollectionEvent(text);
  return parsed.ok
    ? { kind: "ok", event: parsed.event }
    : { kind: "invalid", reason: parsed.reason };
}

/** snapshot を新規に書く。既存の内容と違えば上書きしない。 */
export function writeSnapshot(
  store: string,
  transactionId: string,
  event: CollectionEvent,
): { ok: true } | { ok: false; reason: string } {
  if (!UUID.test(transactionId))
    return { ok: false, reason: "invalid-transaction-id" };
  const dir = join(store, PROPOSAL_DIR);
  const contained = checkPathContainment(store, dir);
  if (!contained.ok && contained.reason !== "missing")
    return { ok: false, reason: "unsafe-proposal-dir" };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return { ok: false, reason: "snapshot-write-failed" };
  }
  const current = readWorkTreeSnapshot(store, transactionId);
  if (current.kind === "ok")
    return serializeCollectionEvent(current.event) ===
      serializeCollectionEvent(event)
      ? { ok: true }
      : { ok: false, reason: "snapshot-conflict" };
  if (current.kind === "invalid")
    return { ok: false, reason: "snapshot-invalid" };
  const written = writeFileDurable(
    snapshotPath(store, transactionId),
    serializeCollectionEvent(event),
    0o600,
    { root: store },
  );
  return written.ok
    ? { ok: true }
    : { ok: false, reason: "snapshot-write-failed" };
}

/** snapshot を最初に入れた commit（無ければ null）。 */
export function snapshotCommit(
  store: string,
  transactionId: string,
  runGit: RunGit,
): string | null {
  if (!UUID.test(transactionId)) return null;
  const found = runGit(
    gitArgs(store, [
      "log",
      "--diff-filter=A",
      "--format=%H",
      "-1",
      "--",
      `${PROPOSAL_DIR}/${transactionId}.json`,
    ]),
    store,
  );
  const value = found.ok ? found.stdout.trim() : "";
  return SOURCE_COMMIT_PATTERN.test(value) ? value : null;
}

export function buildPutEvent(input: {
  eventId: string;
  destination: DestinationRef;
  sourceEntry: SourceEntry;
  sequence: number;
  previousEventId: string | null;
  targetSharedId: string | null;
  expected: PutEvent["expected"];
  payload: SharedEntryPayload;
  sourceCommit: string;
}): PutEvent {
  return {
    version: 1,
    kind: "put",
    eventId: input.eventId,
    destination: input.destination.id,
    policyHash: input.destination.policyHash,
    sourceEntry: input.sourceEntry,
    targetSharedId: input.targetSharedId,
    sequence: input.sequence,
    previousEventId: input.previousEventId,
    expected: input.expected,
    sourceCommit: input.sourceCommit,
    payload: input.payload,
  };
}

export function headCommitOf(store: string, runGit: RunGit): string | null {
  const head = runGit(gitArgs(store, ["rev-parse", "HEAD"]), store);
  const value = head.ok ? head.stdout.trim() : "";
  return SOURCE_COMMIT_PATTERN.test(value) ? value : null;
}

/** 指定したパスだけを stage して commit する（無関係な staged/unstaged を巻き込まない）。 */
export function commitPaths(
  store: string,
  paths: readonly string[],
  message: string,
  runGit: RunGit,
): { ok: true } | { ok: false; reason: string } {
  if (paths.length === 0) return { ok: true };
  const add = runGit(gitArgs(store, ["add", "-A", "--", ...paths]), store);
  if (!add.ok) return { ok: false, reason: "commit-failed" };
  const status = runGit(gitArgs(store, ["status", "--porcelain"]), store);
  if (!status.ok) return { ok: false, reason: "commit-failed" };
  if (status.stdout.trim() === "") return { ok: true };
  const commit = runGit(
    gitArgs(store, [
      "-c",
      "user.name=agent-learnings",
      "-c",
      "user.email=agent-learnings@localhost",
      "commit",
      "-q",
      "-m",
      message,
      "--",
      ...paths,
    ]),
    store,
  );
  return commit.ok ? { ok: true } : { ok: false, reason: "commit-failed" };
}

// ---- 移行 ----------------------------------------------------------------------

export type MigrationScope = "active" | "archive";
export type MigrationEntry = { localId: string; payload: SharedEntryPayload };
export type MigrationSkipReason =
  | "invalid-id"
  | "already-shared"
  | "already-migrated";
export type MigrationCandidate = {
  localId: string;
  payload: SharedEntryPayload;
  payloadHash: string;
};

export type MigrationPlan = {
  dryRun: boolean;
  scope: MigrationScope;
  repoKey: string;
  destinationId: string | null;
  destination: DestinationRef | null;
  sourceRepo: string | null;
  policyHash: string | null;
  candidates: readonly MigrationCandidate[];
  held: readonly { localId: string; reason: "local-only" | "blocked" }[];
  skipped: readonly { localId: string; reason: MigrationSkipReason }[];
  journalProblem: string | null;
};

const LOCAL_ID = /^L-[0-9a-f]{12}$/;

export function planMigration(input: {
  dryRun: boolean;
  scope: MigrationScope;
  repoKey: string;
  route: RouteDecision;
  entries: readonly MigrationEntry[];
  committedJournal: readonly CollectionJournalEntry[];
  machineId: string | null;
  sharedLocalIds: readonly string[];
  journalProblem: string | null;
}): MigrationPlan {
  const destination =
    input.route.kind === "routed" ? input.route.destination : null;
  const base = {
    dryRun: input.dryRun,
    scope: input.scope,
    repoKey: input.repoKey,
    destinationId: destination?.id ?? null,
    destination,
    sourceRepo: input.route.kind === "routed" ? input.route.sourceRepo : null,
    policyHash: destination?.policyHash ?? null,
    journalProblem: input.journalProblem,
  };
  if (input.journalProblem !== null)
    return { ...base, candidates: [], held: [], skipped: [] };
  if (destination === null)
    return {
      ...base,
      candidates: [],
      held: input.entries.map((entry) => ({
        localId: entry.localId,
        reason: input.route.kind === "blocked" ? "blocked" : "local-only",
      })),
      skipped: [],
    };
  const candidates: MigrationCandidate[] = [];
  const skipped: { localId: string; reason: MigrationSkipReason }[] = [];
  const sorted = [...input.entries].sort((left, right) =>
    left.localId < right.localId ? -1 : left.localId > right.localId ? 1 : 0,
  );
  for (const entry of sorted) {
    if (!LOCAL_ID.test(entry.localId)) {
      skipped.push({ localId: entry.localId, reason: "invalid-id" });
      continue;
    }
    if (input.sharedLocalIds.includes(entry.localId)) {
      skipped.push({ localId: entry.localId, reason: "already-shared" });
      continue;
    }
    const payloadHash = payloadHashOf(entry.payload);
    const migrated = input.committedJournal.some(
      (existing) =>
        // 端末が分からないときは確定扱いにしない（別端末の履歴を根拠にしない）。
        input.machineId !== null &&
        existing.machineId === input.machineId &&
        existing.repoKey === input.repoKey &&
        existing.localId === entry.localId &&
        existing.payloadHash === payloadHash &&
        existing.route.kind === "routed" &&
        existing.route.destinationId === destination.id &&
        existing.route.policyHash === destination.policyHash,
    );
    if (migrated) {
      skipped.push({ localId: entry.localId, reason: "already-migrated" });
      continue;
    }
    candidates.push({
      localId: entry.localId,
      payload: entry.payload,
      payloadHash,
    });
  }
  return { ...base, candidates, held: [], skipped };
}

export type MigrationApplyResult =
  | {
      ok: true;
      transactionIds: readonly string[];
      commit: string;
      reused: number;
    }
  | { ok: false; reason: string };

/**
 * 適用。lock の取得は呼出側（CLI）から注入される。lock の中では
 * plan の整合（宛先・policy・source）と HEAD の確定 payload を確かめ直す。
 */
export async function applyMigration(
  plan: MigrationPlan,
  deps: {
    store: string;
    machineId: string;
    runGit: RunGit;
    verifyPlan: (
      plan: MigrationPlan,
    ) => { ok: true } | { ok: false; reason: string };
    readHeadPayload: (localId: string) => SharedEntryPayload | null;
    commit: (
      paths: readonly string[],
      message: string,
    ) => { ok: true } | { ok: false; reason: string };
    /** store lock（CLI が既存の withStoreLock を渡す）。 */
    withLock: (fn: () => MigrationApplyResult) => Promise<MigrationApplyResult>;
    /**
     * 落ちたプロセスが残した未確定の journal を、route の計算より先に退避する
     * （CLI が agent-learnings の sweepOrphanJournals を渡す）。
     */
    sweepOrphans?: () => void;
  },
): Promise<MigrationApplyResult> {
  if (plan.dryRun) return { ok: false, reason: "dry-run-plan" };
  if (plan.journalProblem !== null)
    return { ok: false, reason: plan.journalProblem };
  const destination = plan.destination;
  if (destination === null || plan.destinationId === null)
    return { ok: false, reason: "no-destination" };
  if (plan.candidates.length === 0)
    return { ok: false, reason: "no-candidates" };
  if (plan.sourceRepo !== plan.repoKey)
    return { ok: false, reason: "source-mismatch" };
  if (
    plan.destinationId !== destination.id ||
    plan.policyHash !== destination.policyHash
  )
    return { ok: false, reason: "destination-mismatch" };
  for (const candidate of plan.candidates) {
    if (payloadHashOf(candidate.payload) !== candidate.payloadHash)
      return { ok: false, reason: `plan-payload:${candidate.localId}` };
  }
  return deps.withLock(() => {
    const verified = deps.verifyPlan(plan);
    if (!verified.ok) return { ok: false as const, reason: verified.reason };
    // HEAD の確定 blob と候補の hash を lock の中で照合する（work tree を根拠にしない）。
    for (const candidate of plan.candidates) {
      const head = deps.readHeadPayload(candidate.localId);
      if (head === null)
        return {
          ok: false as const,
          reason: `head-missing:${candidate.localId}`,
        };
      if (payloadHashOf(head) !== candidate.payloadHash)
        return {
          ok: false as const,
          reason: `plan-mismatch:${candidate.localId}`,
        };
    }
    // 未確定の orphan を scan / route の計算より先に退避する。
    deps.sweepOrphans?.();
    const journal = scanJournal(deps.store);
    if (!journal.ok) return { ok: false as const, reason: journal.reason };
    if (journal.invalid.length > 0)
      return { ok: false as const, reason: "journal-invalid" };
    const committed = readCommittedJournalTransactions(deps.store, deps.runGit);
    if (!committed.ok) return { ok: false as const, reason: committed.reason };
    const decision: RouteDecision = {
      kind: "routed",
      sourceRepo: plan.repoKey,
      destination,
    };
    const transactions: CollectionJournalEntry[] = [];
    const toCommit: string[] = [];
    for (const candidate of plan.candidates) {
      const existing = journal.entries.find(
        (entry) =>
          entry.machineId === deps.machineId &&
          entry.repoKey === plan.repoKey &&
          entry.localId === candidate.localId &&
          entry.payloadHash === candidate.payloadHash &&
          entry.route.kind === "routed" &&
          entry.route.destinationId === destination.id &&
          entry.route.policyHash === destination.policyHash &&
          entry.route.targetSharedId === null,
      );
      if (existing !== undefined) {
        // 既にある journal は再利用する（snapshot も書き換えない）。
        if (!committed.transactions.has(existing.transactionId)) {
          const snapshot = readWorkTreeSnapshot(
            deps.store,
            existing.transactionId,
          );
          if (snapshot.kind === "invalid")
            return {
              ok: false as const,
              reason: `snapshot-invalid:${existing.transactionId}`,
            };
          if (snapshot.kind === "absent")
            return {
              ok: false as const,
              reason: `snapshot-missing:${existing.transactionId}`,
            };
          toCommit.push(
            `collection-journal/${existing.transactionId}.json`,
            `${PROPOSAL_DIR}/${existing.transactionId}.json`,
          );
        }
        transactions.push(existing);
        continue;
      }
      const captured = captureJournalChanges(
        {
          store: deps.store,
          machineId: deps.machineId,
          repoKey: plan.repoKey,
          channel: "learnings",
          decision,
          committedTransactions: committed.transactions,
        },
        [
          {
            localId: candidate.localId,
            operation: "add",
            payload: candidate.payload,
            move: null,
          },
        ],
      );
      if (!captured.ok) return { ok: false as const, reason: captured.reason };
      for (const transaction of captured.transactions) {
        const entry = transaction.entry;
        if (entry.route.kind !== "routed") {
          transactions.push(entry);
          continue;
        }
        const event = buildPutEvent({
          eventId: entry.route.eventId,
          destination,
          sourceEntry: {
            machineId: entry.machineId,
            repoKey: entry.repoKey,
            localId: entry.localId,
          },
          sequence: entry.route.sequence,
          previousEventId: entry.route.previousEventId,
          targetSharedId: null,
          expected: entry.route.expected,
          payload: candidate.payload,
          sourceCommit: headCommitOf(deps.store, deps.runGit) ?? "",
        });
        const written = writeSnapshot(deps.store, entry.transactionId, event);
        if (!written.ok) return { ok: false as const, reason: written.reason };
        transactions.push(entry);
        toCommit.push(
          `collection-journal/${entry.transactionId}.json`,
          `${PROPOSAL_DIR}/${entry.transactionId}.json`,
        );
      }
    }
    const committedNow = deps.commit(
      toCommit,
      `agent-learnings: migrate ${plan.repoKey} to ${destination.id}`,
    );
    if (!committedNow.ok)
      return { ok: false as const, reason: committedNow.reason };
    const head = headCommitOf(deps.store, deps.runGit);
    if (head === null) return { ok: false as const, reason: "no-commit" };
    for (const entry of transactions) {
      const present = deps.runGit(
        gitArgs(deps.store, [
          "cat-file",
          "-e",
          `HEAD:${PROPOSAL_DIR}/${entry.transactionId}.json`,
        ]),
        deps.store,
      );
      if (!present.ok)
        return { ok: false as const, reason: "snapshot-not-committed" };
    }
    return {
      ok: true as const,
      transactionIds: transactions.map((entry) => entry.transactionId),
      commit: head,
      reused: transactions.length - toCommit.length / 2,
    };
  });
}
