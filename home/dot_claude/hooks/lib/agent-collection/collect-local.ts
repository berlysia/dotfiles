// plan-2 T2: 確定 commit の journal を宛先別 outbox へ変換する。
//
// - 未処理の確定 commit を順に読み、対応する blob を event 化する（work tree は読まない）。
// - 宛先は event に固定する。現在の設定と一致しない未送信 event を別宛先へ再割当しない。
// - outbox の永続化後にだけ走査 cursor を進める。途中停止後は同じ event が 1 件になる。
// - 既存履歴の取込（cursor が無い repo）は dry-run を要求する。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isValidRepoKey, keyToFileName } from "../repo-key.ts";
import type { RunGit } from "../run-git.ts";
import { parseCollectionEvent } from "./events.ts";
import {
  EMPTY_PAYLOAD_HASH,
  JOURNAL_DIR,
  parseJournalEntry,
  payloadHashOf,
} from "./journal.ts";
import {
  movePendingToRejected,
  movePendingToSent,
  outboxPaths,
  readCursor,
  readPendingEvent,
  readRejectedRecord,
  readSentRecord,
  writeCursor,
  writeOutboxEvent,
  type OutboxPaths,
} from "./outbox.ts";
import { collectionEventHash } from "./events.ts";
import {
  EVENT_VERSION,
  MAX_EVENTS_PER_RUN,
  type CollectionEvent,
  type CollectionJournalEntry,
  type ExpectedRevision,
  type ScanCursor,
  type SharedEntryPayload,
  type SourceEntry,
} from "./types.ts";

/** 確定 blob から 1 entry の payload を読む。本文の文法は呼出側（store.ts）が所有する。 */
export type CommittedPayloadReader = (input: {
  repoKey: string;
  localId: string;
  bytes: Uint8Array;
}) => SharedEntryPayload | null;

/**
 * 共有 entry への明示提案（J7a）で書いた snapshot を読む口。呼出側（CLI）が注入する。
 * 無い transaction は absent、壊れている場合は invalid として保留する
 * （別のローカル本文で代用しない）。
 */
export type ProposalSnapshotRead =
  | { kind: "absent" }
  | { kind: "invalid"; reason: string }
  | { kind: "ok"; event: CollectionEvent };

export type ProposalSnapshotReader = (input: {
  store: string;
  transactionId: string;
  /** journal を含んでいる確定 commit。working tree ではなくこの commit から読む。 */
  commit: string;
  runGit: RunGit;
}) => ProposalSnapshotRead;

export type CollectLocalDeps = {
  store: string;
  home: string;
  machineId: string;
  runGit: RunGit;
  readCommittedPayload: CommittedPayloadReader;
  dryRun: boolean;
  /**
   * 既存履歴の初回取込を明示的に承認したか。dry-run を見た後にだけ true にする。
   * cursor が無い repo の履歴を無条件に送信待ちにしない。
   */
  initialImportApproved?: boolean;
  /** 明示提案の snapshot。省略すると従来どおり確定 blob から payload を読む。 */
  readProposalSnapshot?: ProposalSnapshotReader;
};

export type CollectSkip = { transactionId: string; reason: string };

export type CollectLocalReport = {
  dryRun: boolean;
  scannedCommits: number;
  scannedEntries: number;
  /** pending/<eventId>.json を新しく作った event。dry-run では常に空。 */
  written: readonly string[];
  /** 既に同じ内容が outbox にあった event。 */
  reused: readonly string[];
  /** dry-run で書くはずだった event。 */
  wouldWrite: readonly string[];
  skipped: readonly CollectSkip[];
  held: readonly CollectSkip[];
  /** 1 回の上限（MAX_EVENTS_PER_RUN）に達し、残りを次回へ繰り越したか。 */
  truncated: boolean;
};

export type CollectLocalError =
  | "not-a-store"
  | "history-read-failed"
  | "history-forked"
  | "journal-unreadable"
  | "cursor-unreadable"
  | "cursor-unknown-commit"
  | "cursor-write-failed"
  | "invalid-destination"
  | "initial-import-requires-dry-run";

export type CollectLocalResult =
  | { ok: true; report: CollectLocalReport }
  | { ok: false; reason: CollectLocalError; report: CollectLocalReport };

const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;
const JOURNAL_PATH_PATTERN =
  /^collection-journal\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;

type GitText = { ok: true; text: string } | { ok: false };

function gitText(
  store: string,
  runGit: RunGit,
  args: readonly string[],
): GitText {
  const result = runGit(
    ["--git-dir", join(store, ".git"), "--work-tree", store, ...args],
    store,
  );
  return result.ok ? { ok: true, text: result.stdout } : { ok: false };
}

type Located = { commit: string; entry: CollectionJournalEntry };

type Scan = {
  commits: readonly string[];
  located: readonly Located[];
  held: readonly CollectSkip[];
};

type ScanResult =
  | { ok: true; value: Scan }
  | { ok: false; reason: CollectLocalError };

function scanCommittedJournals(deps: CollectLocalDeps): ScanResult {
  const log = gitText(deps.store, deps.runGit, [
    "log",
    "--reverse",
    "--format=%H",
    "--",
    JOURNAL_DIR,
  ]);
  if (!log.ok) return { ok: false, reason: "history-read-failed" };
  const commits = log.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  for (const commit of commits)
    if (!COMMIT_PATTERN.test(commit))
      return { ok: false, reason: "history-read-failed" };
  if (commits.length === 0)
    return { ok: true, value: { commits: [], located: [], held: [] } };

  // 履歴の非祖先関係（merge で持ち込まれた journal）は推測せず保留する。
  const merges = gitText(deps.store, deps.runGit, [
    "rev-list",
    "--merges",
    "HEAD",
    "--",
    JOURNAL_DIR,
  ]);
  if (!merges.ok) return { ok: false, reason: "history-read-failed" };
  if (merges.text.trim() !== "") return { ok: false, reason: "history-forked" };

  const located: Located[] = [];
  const held: CollectSkip[] = [];
  for (const commit of commits) {
    const names = gitText(deps.store, deps.runGit, [
      "show",
      "--name-only",
      "--format=",
      commit,
      "--",
      JOURNAL_DIR,
    ]);
    if (!names.ok) return { ok: false, reason: "history-read-failed" };
    const paths = names.text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .sort();
    for (const path of paths) {
      const matched = JOURNAL_PATH_PATTERN.exec(path);
      if (matched === null) {
        held.push({ transactionId: path, reason: "unknown-journal-path" });
        continue;
      }
      const transactionId = matched[1] ?? "";
      const blob = gitText(deps.store, deps.runGit, [
        "show",
        `${commit}:${path}`,
      ]);
      if (!blob.ok) {
        held.push({ transactionId, reason: "journal-missing" });
        continue;
      }
      const parsed = parseJournalEntry(blob.text);
      if (!parsed.ok) {
        held.push({
          transactionId,
          reason: `invalid-journal:${parsed.reason}`,
        });
        continue;
      }
      if (parsed.entry.transactionId !== transactionId) {
        held.push({ transactionId, reason: "journal-id-mismatch" });
        continue;
      }
      located.push({ commit, entry: parsed.entry });
    }
  }
  return { ok: true, value: { commits, located, held } };
}

const isRouted = (
  entry: CollectionJournalEntry,
): entry is CollectionJournalEntry & {
  route: Extract<CollectionJournalEntry["route"], { kind: "routed" }>;
} => entry.route.kind === "routed";

type Position = "pending" | "processed" | "unknown";

function cursorPosition(
  cursor: ScanCursor,
  commits: readonly string[],
  commit: string,
  transactionId: string,
): Position {
  if (cursor.lastCommittedRevision === null) return "pending";
  const at = commits.indexOf(cursor.lastCommittedRevision);
  // 走査した journal 履歴に無い commit を指す cursor は、位置を推測できない。
  if (at < 0) return "unknown";
  const current = commits.indexOf(commit);
  if (current < 0) return "unknown";
  // cursor より新しい commit の entry は未処理、古い commit の entry は処理済み。
  // 後者を pending に戻すと、送信済みで pending を消した event を作り直してしまう。
  if (at > current) return "processed";
  if (at < current) return "pending";
  const last = cursor.lastTransactionId;
  return last !== null && transactionId <= last ? "processed" : "pending";
}

type Slot = { paths: OutboxPaths };

/**
 * journal → outbox。destinations は journal の route が指す宛先だけを使い、
 * 現在の設定では決め直さない。
 */
const sameExpected = (
  left: ExpectedRevision,
  right: ExpectedRevision,
): boolean => JSON.stringify(left) === JSON.stringify(right);

/**
 * proposal snapshot の event が journal の binding と一致するか確かめ、含んでいる
 * commit を sourceCommit にして返す。1 つでも食い違えば配送しない。
 */
function bindProposalEvent(
  event: CollectionEvent,
  entry: CollectionJournalEntry & {
    route: Extract<CollectionJournalEntry["route"], { kind: "routed" }>;
  },
  commit: string,
): { ok: true; event: CollectionEvent } | { ok: false; reason: string } {
  if (event.eventId !== entry.route.eventId)
    return { ok: false, reason: "event-id" };
  if (event.destination !== entry.route.destinationId)
    return { ok: false, reason: "destination" };
  if (event.policyHash !== entry.route.policyHash)
    return { ok: false, reason: "policy" };
  if (
    event.sourceEntry.machineId !== entry.machineId ||
    event.sourceEntry.repoKey !== entry.repoKey ||
    event.sourceEntry.localId !== entry.localId
  )
    return { ok: false, reason: "source-entry" };
  if (event.targetSharedId !== (entry.route.targetSharedId ?? null))
    return { ok: false, reason: "target" };
  if (event.sequence !== entry.route.sequence)
    return { ok: false, reason: "sequence" };
  if (event.previousEventId !== entry.route.previousEventId)
    return { ok: false, reason: "previous" };
  if (!sameExpected(event.expected, entry.route.expected))
    return { ok: false, reason: "expected" };
  // 操作と event 種別の対応。restore は journal 上 review-fix として記録している。
  const allowed =
    entry.operation === "review-fix"
      ? event.kind === "put" ||
        event.kind === "withdraw" ||
        event.kind === "restore"
      : entry.operation === "remove"
        ? event.kind === "withdraw"
        : event.kind === "put";
  if (!allowed) return { ok: false, reason: "kind" };
  if (event.kind === "put") {
    if (payloadHashOf(event.payload) !== entry.payloadHash)
      return { ok: false, reason: "payload-hash" };
  } else {
    if (entry.payloadHash !== EMPTY_PAYLOAD_HASH)
      return { ok: false, reason: "payload-hash" };
    if (Object.keys(event.payload).length !== 0)
      return { ok: false, reason: "payload" };
    // 撤回・復帰は対象の現 revision を明示した提案だけを配送する。
    if (event.expected.kind !== "revision")
      return { ok: false, reason: "expected" };
  }
  return {
    ok: true,
    event: { ...event, sourceCommit: commit } as CollectionEvent,
  };
}

export function collectLocal(deps: CollectLocalDeps): CollectLocalResult {
  const written: string[] = [];
  const reused: string[] = [];
  const wouldWrite: string[] = [];
  const skipped: CollectSkip[] = [];
  const heldList: CollectSkip[] = [];
  let truncated = false;
  const baseReport = (
    scannedCommits: number,
    scannedEntries: number,
  ): CollectLocalReport => ({
    dryRun: deps.dryRun,
    scannedCommits,
    scannedEntries,
    written: [...written],
    reused: [...reused],
    wouldWrite: [...wouldWrite],
    skipped: [...skipped],
    held: [...heldList],
    truncated,
  });

  if (!existsSync(join(deps.store, ".git")))
    return { ok: false, reason: "not-a-store", report: baseReport(0, 0) };

  const scan = scanCommittedJournals(deps);
  if (!scan.ok)
    return { ok: false, reason: scan.reason, report: baseReport(0, 0) };
  if (scan.value.held.length > 0) {
    // 読めない・形の壊れた journal を飛ばして cursor を進めない。
    heldList.push(...scan.value.held);
    return {
      ok: false,
      reason: "journal-unreadable",
      report: baseReport(scan.value.commits.length, 0),
    };
  }

  const slots = new Map<string, Slot>();
  const slotFor = (destinationId: string): Slot | "invalid" => {
    const cached = slots.get(destinationId);
    if (cached !== undefined) return cached;
    const paths = outboxPaths(deps.home, destinationId);
    if (!paths.ok) return "invalid";
    const slot: Slot = { paths: paths.paths };
    slots.set(destinationId, slot);
    return slot;
  };

  // 初回取込は dry-run を要求する。cursor が無い repo の履歴を無条件に送信待ちにしない。
  if (!deps.dryRun && deps.initialImportApproved !== true) {
    const seen = new Set<string>();
    for (const { entry } of scan.value.located) {
      if (!isRouted(entry)) continue;
      const key = `${entry.route.destinationId}\u0000${entry.repoKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const slot = slotFor(entry.route.destinationId);
      if (slot === "invalid")
        return {
          ok: false,
          reason: "invalid-destination",
          report: baseReport(scan.value.commits.length, 0),
        };
      const cursor = readCursor(slot.paths, deps.machineId, entry.repoKey);
      if (!cursor.ok)
        return {
          ok: false,
          reason: "cursor-unreadable",
          report: baseReport(scan.value.commits.length, 0),
        };
      if (cursor.cursor === null)
        return {
          ok: false,
          reason: "initial-import-requires-dry-run",
          report: baseReport(scan.value.commits.length, 0),
        };
    }
  }

  const cursors = new Map<string, ScanCursor | null>();
  const cursorFor = (
    slot: Slot,
    repoKey: string,
  ): { ok: true; cursor: ScanCursor | null } | { ok: false } => {
    const key = `${slot.paths.root}\u0000${repoKey}`;
    const cached = cursors.get(key);
    if (cached !== undefined) return { ok: true, cursor: cached };
    const read = readCursor(slot.paths, deps.machineId, repoKey);
    if (!read.ok) return { ok: false };
    cursors.set(key, read.cursor);
    return { ok: true, cursor: read.cursor };
  };

  const advanceCursor = (
    slot: Slot,
    entry: CollectionJournalEntry & {
      route: Extract<CollectionJournalEntry["route"], { kind: "routed" }>;
    },
    commit: string,
  ): boolean => {
    const advanced = writeCursor(slot.paths, {
      machineId: deps.machineId,
      repoKey: entry.repoKey,
      lastCommittedRevision: commit,
      lastTransactionId: entry.transactionId,
    });
    if (!advanced.ok) return false;
    cursors.set(`${slot.paths.root}\u0000${entry.repoKey}`, {
      machineId: deps.machineId,
      repoKey: entry.repoKey,
      lastCommittedRevision: commit,
      lastTransactionId: entry.transactionId,
    });
    return true;
  };
  const cursorWriteFailed = (): CollectLocalResult => ({
    ok: false,
    reason: "cursor-write-failed",
    report: baseReport(scan.value.commits.length, scannedEntries),
  });

  let scannedEntries = 0;
  // stream 内 sequence の単調増加。順序が逆転した journal は推測せず保留する。
  const streamSequence = new Map<string, number>();
  // 同じ destination・端末・repo で先に保留した transaction があれば、後続も進めない
  // （cursor を保留の先へ進めて、失敗したはずの event を読み飛ばさない）。
  const barriers = new Set<string>();
  const storeKey = (destinationId: string, repoKey: string): string =>
    [destinationId, deps.machineId, repoKey].join("\u0000");
  // 未確定の rekey がある sourceEntry は、その journal より後の配送だけを保留する
  // （勝手に移送しない）。先行して確定した put を遡って抑止しない。
  const rekeyBlocked = new Set<string>();
  const sourceEntryKey = (entry: CollectionJournalEntry): string =>
    [entry.machineId, entry.repoKey, entry.localId].join("\u0000");

  for (const { commit, entry } of scan.value.located) {
    scannedEntries += 1;
    if (
      entry.operation === "rekey" &&
      entry.route.kind === "unrouted" &&
      entry.route.reason === "rekey-pending"
    )
      rekeyBlocked.add(sourceEntryKey(entry));
    if (!isRouted(entry)) {
      const reason =
        entry.route.kind === "unrouted" ? entry.route.reason : "local-only";
      skipped.push({
        transactionId: entry.transactionId,
        reason: `unrouted:${reason}`,
      });
      continue;
    }
    if (rekeyBlocked.has(sourceEntryKey(entry))) {
      skipped.push({
        transactionId: entry.transactionId,
        reason: "rekey-pending",
      });
      continue;
    }
    if (entry.repoKey === "common") {
      skipped.push({
        transactionId: entry.transactionId,
        reason: "common-excluded",
      });
      continue;
    }
    if (
      entry.operation === "evict" ||
      entry.operation === "promote" ||
      entry.operation === "rekey"
    ) {
      skipped.push({
        transactionId: entry.transactionId,
        reason: `excluded-operation:${entry.operation}`,
      });
      continue;
    }
    if (!isValidRepoKey(entry.repoKey)) {
      heldList.push({
        transactionId: entry.transactionId,
        reason: "invalid-repo-key",
      });
      continue;
    }
    const slot = slotFor(entry.route.destinationId);
    if (slot === "invalid")
      return {
        ok: false,
        reason: "invalid-destination",
        report: baseReport(scan.value.commits.length, scannedEntries),
      };
    const barrierKey = storeKey(entry.route.destinationId, entry.repoKey);
    if (barriers.has(barrierKey)) {
      heldList.push({
        transactionId: entry.transactionId,
        reason: "blocked-by-earlier-held",
      });
      continue;
    }
    const hold = (reason: string): void => {
      heldList.push({ transactionId: entry.transactionId, reason });
      barriers.add(barrierKey);
    };

    const streamKey = [
      entry.route.destinationId,
      entry.machineId,
      entry.repoKey,
      entry.localId,
    ].join("\u0000");
    const previousSequence = streamSequence.get(streamKey);
    if (previousSequence === undefined) {
      if (entry.route.sequence !== 1) {
        hold("sequence-gap-start");
        continue;
      }
    } else if (entry.route.sequence !== previousSequence + 1) {
      hold("sequence-regression");
      continue;
    }
    streamSequence.set(streamKey, entry.route.sequence);

    const read = cursorFor(slot, entry.repoKey);
    if (!read.ok)
      return {
        ok: false,
        reason: "cursor-unreadable",
        report: baseReport(scan.value.commits.length, scannedEntries),
      };
    if (read.cursor !== null) {
      const position = cursorPosition(
        read.cursor,
        scan.value.commits,
        commit,
        entry.transactionId,
      );
      if (position === "unknown")
        return {
          ok: false,
          reason: "cursor-unknown-commit",
          report: baseReport(scan.value.commits.length, scannedEntries),
        };
      if (position === "processed") continue;
    }

    const expected: ExpectedRevision = entry.route.expected;
    const proposal =
      deps.readProposalSnapshot?.({
        store: deps.store,
        transactionId: entry.transactionId,
        commit,
        runGit: deps.runGit,
      }) ?? ({ kind: "absent" } as const);
    if (proposal.kind === "invalid") {
      // 壊れた提案は別のローカル本文で代用しない（保留して人が直す）。
      hold(`proposal-invalid:${proposal.reason}`);
      continue;
    }
    if (proposal.kind === "ok") {
      const bound = bindProposalEvent(proposal.event, entry, commit);
      if (!bound.ok) {
        hold(`proposal-mismatch:${bound.reason}`);
        continue;
      }
      const parsedProposal = parseCollectionEvent(bound.event);
      if (!parsedProposal.ok) {
        hold(`invalid-event:${parsedProposal.reason}`);
        continue;
      }
      if (deps.dryRun) {
        wouldWrite.push(bound.event.eventId);
        continue;
      }
      const storedProposal = writeOutboxEvent(slot.paths, parsedProposal.event);
      if (!storedProposal.ok) {
        hold(storedProposal.reason);
        continue;
      }
      if (storedProposal.written) written.push(parsedProposal.event.eventId);
      else reused.push(parsedProposal.event.eventId);
      if (!advanceCursor(slot, entry, commit)) return cursorWriteFailed();
      if (written.length + reused.length >= MAX_EVENTS_PER_RUN) {
        truncated = true;
        break;
      }
      continue;
    }
    const kind = entry.operation === "remove" ? "withdraw" : "put";
    // 共有されていない entry の remove は withdraw にしない（central の conflict を先に作らない）。
    if (kind === "withdraw" && expected.kind === "absent") {
      hold("withdraw-without-shared-entry");
      continue;
    }
    const payload = kind === "put" ? readPayload(deps, commit, entry) : null;
    if (kind === "put" && payload === null) {
      hold("payload-missing");
      continue;
    }
    // 確定 blob から作った payload が journal の hash と一致しなければ配送しない。
    const actualHash =
      payload === null ? EMPTY_PAYLOAD_HASH : payloadHashOf(payload);
    if (actualHash !== entry.payloadHash) {
      hold("payload-hash-mismatch");
      continue;
    }
    const sourceEntry: SourceEntry = {
      machineId: entry.machineId,
      repoKey: entry.repoKey,
      localId: entry.localId,
    };
    const event: CollectionEvent =
      payload === null
        ? {
            version: EVENT_VERSION,
            eventId: entry.route.eventId,
            destination: entry.route.destinationId,
            policyHash: entry.route.policyHash,
            sourceEntry,
            targetSharedId: entry.route.targetSharedId,
            sequence: entry.route.sequence,
            previousEventId: entry.route.previousEventId,
            expected,
            kind: "withdraw",
            payload: {},
            sourceCommit: commit,
          }
        : {
            version: EVENT_VERSION,
            eventId: entry.route.eventId,
            destination: entry.route.destinationId,
            policyHash: entry.route.policyHash,
            sourceEntry,
            targetSharedId: entry.route.targetSharedId,
            sequence: entry.route.sequence,
            previousEventId: entry.route.previousEventId,
            expected,
            kind: "put",
            payload,
            sourceCommit: commit,
          };
    const parsed = parseCollectionEvent(event);
    if (!parsed.ok) {
      hold(`invalid-event:${parsed.reason}`);
      continue;
    }

    if (deps.dryRun) {
      wouldWrite.push(event.eventId);
      continue;
    }
    // 送信済み・拒否済みの記録は cursor を失っても尊重する（作り直して再送しない）。
    const sent = readSentRecord(slot.paths, event.eventId);
    if (sent.ok) {
      // 送信記録は、今の journal から作った event の sourceCommit と一致するときだけ根拠にする。
      // 作り話の sent で cursor を進めない（本文の取りこぼしを作らない）。
      if (sent.record.sentCommit !== event.sourceCommit) {
        hold("sent-record-mismatch");
        continue;
      }
      if (readPendingEvent(slot.paths, event.eventId).ok) {
        // 記録は書けたが pending の削除だけが残った crash。移動を完了してから進める。
        const moved = movePendingToSent(slot.paths, sent.record);
        if (!moved.ok) {
          hold("sent-pending-conflict");
          continue;
        }
      }
      skipped.push({
        transactionId: entry.transactionId,
        reason: "already-sent",
      });
      if (!advanceCursor(slot, entry, commit)) return cursorWriteFailed();
      continue;
    }
    if (sent.reason === "invalid") {
      hold("sent-record-invalid");
      continue;
    }
    const rejected = readRejectedRecord(slot.paths, event.eventId);
    if (rejected.ok) {
      // 記録された event が今の journal から作った event と一致するときだけ「拒否済み」とする。
      if (
        collectionEventHash(rejected.event) !==
        collectionEventHash(parsed.event)
      ) {
        hold("rejected-record-mismatch");
        continue;
      }
      if (readPendingEvent(slot.paths, event.eventId).ok) {
        // 拒否記録は書けたが pending の削除だけが残った crash。移動を完了する。
        const moved = movePendingToRejected(
          slot.paths,
          event.eventId,
          rejected.reason,
        );
        if (!moved.ok) {
          hold("rejected-pending-conflict");
          continue;
        }
      }
      skipped.push({
        transactionId: entry.transactionId,
        reason: "already-rejected",
      });
      if (!advanceCursor(slot, entry, commit)) return cursorWriteFailed();
      continue;
    }
    if (rejected.reason === "invalid") {
      hold("rejected-record-invalid");
      continue;
    }
    const stored = writeOutboxEvent(slot.paths, parsed.event);
    if (!stored.ok) {
      hold(stored.reason);
      continue;
    }
    if (stored.written) written.push(event.eventId);
    else reused.push(event.eventId);
    if (!advanceCursor(slot, entry, commit)) return cursorWriteFailed();
    if (written.length + reused.length >= MAX_EVENTS_PER_RUN) {
      truncated = true;
      break;
    }
  }

  return {
    ok: true,
    report: baseReport(scan.value.commits.length, scannedEntries),
  };
}

function readPayload(
  deps: CollectLocalDeps,
  commit: string,
  entry: CollectionJournalEntry & {
    route: Extract<CollectionJournalEntry["route"], { kind: "routed" }>;
  },
): SharedEntryPayload | null {
  if (!isValidRepoKey(entry.repoKey)) return null;
  const path = `repos/${keyToFileName(entry.repoKey)}`;
  const blob = gitText(deps.store, deps.runGit, ["show", `${commit}:${path}`]);
  if (!blob.ok) return null;
  return deps.readCommittedPayload({
    repoKey: entry.repoKey,
    localId: entry.localId,
    bytes: Buffer.from(blob.text, "utf8"),
  });
}
