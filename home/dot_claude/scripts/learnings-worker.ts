#!/usr/bin/env -S bun run --silent

/**
 * agent-learnings worker. Takes SessionEnd jobs from the queue, reduces the
 * transcript, asks an isolated Claude for edit operations, validates them and
 * applies them to the repo's learnings file. See the agent-learnings spec
 * (K5-K7) for the contract; the pieces live in
 * `hooks/lib/agent-learnings/`.
 *
 * `runWorker` is a function of injected dependencies so `node --test` drives it
 * with a fake query function. Importing this file has no side effects.
 */

import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  buildUserPrompt,
  prepareCommonPrompt,
  runDistill,
  type DistillQueryFn,
} from "../hooks/lib/agent-learnings/claude/distill.ts";
import {
  checkTranscript,
  isTerminalTranscriptRejection,
  locateTranscript,
  reduceTranscript,
} from "../hooks/lib/agent-learnings/claude/transcript.ts";
import {
  isRecallPath,
  readRecall,
} from "../hooks/lib/agent-learnings/claude/recall.ts";
import {
  buildReviewSystemPrompt,
  buildReviewUserPrompt,
  reduceForReview,
} from "../hooks/lib/agent-learnings/claude/review-prompt.ts";
import {
  appendReviewRun,
  markReviewFailed,
  markReviewFinished,
  parseVerdicts,
  planReviewOps,
  readReviewState,
  reportFor,
  rotateReviewRunsLog,
  selectGroup,
  shouldRunReview,
  snapshotOf,
  triggerOfJob,
  writeReviewState,
  type JobOutcome,
  type ReviewRunLine,
  type ReviewState,
  type ShownEntry,
  type VerdictCounts,
} from "../hooks/lib/agent-learnings/core/review.ts";
import { isWorkerSession } from "../hooks/lib/agent-learnings/claude/worker-guard.ts";
import type { RunGit } from "../hooks/lib/run-git.ts";
import { runGit as realRunGit } from "../hooks/lib/run-git.ts";
import { applyInboxLocked } from "../hooks/lib/agent-learnings/core/inbox.ts";
import {
  reconcileLedger,
  prepareVotingInput,
  submitVote,
  type AppliedChange,
} from "../hooks/lib/agent-learnings/core/apply.ts";
import {
  COMMON_KEY,
  activeEntries,
  parseLearningsFile,
  makeSrc,
  serializeLearningsFile,
  timestampOf,
  type LearningsFile,
} from "../hooks/lib/agent-learnings/core/learnings-file.ts";
import {
  checkOpGroups,
  parseLlmOps,
} from "../hooks/lib/agent-learnings/core/llm-ops.ts";
import {
  touchLock,
  withStoreLock,
} from "../hooks/lib/agent-learnings/core/lock.ts";
import { readNoPromote } from "../hooks/lib/agent-learnings/core/no-promote.ts";
import { applyOps } from "../hooks/lib/agent-learnings/core/ops.ts";
import {
  appendRepeats,
  detectRepeats,
} from "../hooks/lib/agent-learnings/core/repeats.ts";
import {
  applyPromotes,
  buildCandidates,
} from "../hooks/lib/agent-learnings/core/promote.ts";
import { blockedHeadings } from "../hooks/lib/agent-learnings/core/voting.ts";
import {
  ledgerSize,
  readLedger,
  type LedgerRecord,
} from "../hooks/lib/agent-learnings/core/votes.ts";
import {
  appendRunLog,
  claimJob,
  completeJob,
  enqueueJob,
  failJob,
  failJobNow,
  readProcessed,
  readRecallSource,
  recallEnabled,
  recoverOrphans,
  releaseJob,
  writeProcessed,
  writeRecallSource,
  type QueueJob,
  type RunLogLine,
} from "../hooks/lib/agent-learnings/core/queue.ts";
import {
  isValidRepoKey,
  keyToFileName,
  resolveRepoKey,
} from "../hooks/lib/repo-key.ts";
import {
  commitStore,
  defaultStoreDir,
  ensureStateDirs,
  readLearnings,
  rotateLogs,
  storePaths,
  appendToArchive,
  captureRepoLearningsChange,
  discardJournalTransactions,
  diffEntryMutations,
  writeLearnings,
  type ShareEntryMutation,
} from "../hooks/lib/agent-learnings/core/store.ts";
import { loadRedactList } from "../hooks/lib/redact-secrets.ts";
import { getHomeDir } from "../hooks/lib/path-utils.ts";

export type WorkerDeps = {
  home: string;
  store: string;
  now: () => Date;
  queryFn: DistillQueryFn;
  // 定期の見直しが呼ぶ query 関数。省けば見直しは走らない（テストが偽の応答を注入する）
  reviewQueryFn?: DistillQueryFn;
  runGit: RunGit;
  claudePath: string | undefined;
  extraRedact: readonly RegExp[];
  env?: Readonly<Record<string, string | undefined>>; // 既定は process.env
  lockWaitMs?: number; // store lock の待ち。既定 30 秒
  llmTimeoutMs?: number; // LLM の打ち切り。既定 5 分
};
export type WorkerResult = {
  status: "done" | "skipped" | "worker-session";
  processed: number;
};

// 1 回の起動で処理するジョブの上限（1 回の LLM 費用と実行時間に上限を置く）
export const MAX_JOBS_PER_RUN = 10;
const MIN_USER_TURNS = 3;
const STORE_LOCK_WAIT_MS = 30_000;
// 1 件は LLM の 5 分と store lock の 30 秒待ちに収まるので、ジョブごとに更新すれば奪われない
const WORKER_LOCK = { lockName: "worker.lock", staleMs: 30 * 60_000 } as const;

type Run = {
  deps: WorkerDeps;
  env: Readonly<Record<string, string | undefined>>;
  tried: Set<string>;
  resetLogged: boolean;
};

function logRun(
  run: Run,
  job: QueueJob,
  result: RunLogLine["result"],
  reason?: string,
  counts: {
    applied?: number;
    dropped?: number;
    promoteBlocked?: number;
    votesDropped?: number;
  } = {},
): void {
  try {
    const line: RunLogLine & { promoteBlocked: number } = {
      schemaVersion: 1,
      at: run.deps.now().toISOString(),
      sessionId: job.sessionId,
      result,
      opsApplied: counts.applied ?? 0,
      opsDropped: counts.dropped ?? 0,
      promoteBlocked: counts.promoteBlocked ?? 0,
      votesDropped: counts.votesDropped ?? 0,
      ...(reason === undefined ? {} : { reason }),
    };
    appendRunLog(run.deps.store, line);
  } catch {
    // 実行記録に失敗しても整理は続ける
  }
}

// 昇格の候補にする他の repo のファイル。ファイル 1 行目の key から求めたファイル名が実際の
// ファイル名と一致し、format 1 で読めるものだけを使う（違うものは候補から外すだけ）
function readOtherRepoFiles(
  store: string,
  currentKey: string,
): Map<string, LearningsFile> {
  const others = new Map<string, LearningsFile>();
  const reposDir = storePaths(store).repos;
  let names: string[];
  try {
    if (!lstatSync(reposDir).isDirectory()) return others;
    names = readdirSync(reposDir).filter((name) => name.endsWith(".md"));
  } catch {
    return others;
  }
  for (const name of names) {
    try {
      const fd = openSync(
        join(reposDir, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let text: string;
      try {
        if (!fstatSync(fd).isFile()) continue;
        text = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const parsed = parseLearningsFile(text);
      if (!parsed.ok || parsed.value.readOnly) continue;
      const { key } = parsed.value;
      if (
        key === currentKey ||
        !isValidRepoKey(key) ||
        keyToFileName(key) !== name
      )
        continue;
      others.set(key, parsed.value);
    } catch {
      // 読めないファイルは候補に入れない
    }
  }
  return others;
}

// lock の中で読み直す。読めなくなったファイルは外す（その matchId の昇格は捨てられる）
function rereadOtherRepoFiles(
  store: string,
  keys: Iterable<string>,
): Map<string, LearningsFile> {
  const others = new Map<string, LearningsFile>();
  for (const key of keys) {
    const file = readLearnings(store, key);
    if (file.ok && !file.value.readOnly && file.value.key === key)
      others.set(key, file.value);
  }
  return others;
}

const optionalSrc = (src: string | undefined): { src?: string } =>
  src === undefined ? {} : { src };

// ジョブの検査・縮約・LLM・適用。ジョブの終わり方（complete / fail / release）はここで決める
async function processJob(run: Run, job: QueueJob): Promise<JobOutcome> {
  const { deps } = run;
  const { store } = deps;
  const retry = (result: "failed" | "rejected", reason: string): JobOutcome => {
    failJob(store, job);
    logRun(run, job, result, reason);
    return "retry";
  };
  const stop = (reason: string): JobOutcome => {
    failJobNow(store, job);
    logRun(run, job, "failed", reason);
    return "failed";
  };
  const skipRecall = (): JobOutcome => {
    completeJob(store, job.sessionId);
    logRun(run, job, "skipped", "recall already selected");
    return "skipped";
  };
  const projectsDir = join(deps.home, ".claude/projects");

  if (basename(job.transcriptPath) !== `${job.sessionId}.jsonl`)
    return retry("failed", "session mismatch");
  const allowed = checkTranscript(job.transcriptPath, projectsDir);
  if (!allowed.ok && allowed.reason !== "unreadable") {
    const reason = `transcript ${allowed.reason}`;
    return isTerminalTranscriptRejection(allowed.reason)
      ? stop(reason)
      : retry("failed", reason);
  }
  // 縮約の前に取ったサイズ。処理中に伸びたかの比較に使う（伸びを見逃さない側に倒れる）
  const sizeBefore = allowed.ok ? allowed.value.size : undefined;
  if (!isValidRepoKey(job.repoKey)) return retry("failed", "repo mismatch");
  if (
    existsSync(job.cwd) &&
    resolveRepoKey(job.cwd, deps.runGit) !== job.repoKey
  )
    return retry("failed", "repo mismatch");

  const processed = readProcessed(store);
  if (processed.corrupt && !run.resetLogged) {
    run.resetLogged = true;
    logRun(run, job, "skipped", "processed reset");
  }
  const record = processed.records[job.sessionId];
  const reduce = (fromOffset: number) =>
    reduceTranscript({
      transcriptPath: job.transcriptPath,
      projectsDir,
      fromOffset,
      extraRedact: deps.extraRedact,
    });
  let source: ReturnType<typeof readRecallSource>;
  try {
    source = readRecallSource(store, job.sessionId);
  } catch {
    return stop("recall state unreadable");
  }
  if (source === "recall") return skipRecall();
  const fromRecall = !allowed.ok;
  const archived =
    fromRecall &&
    recallEnabled(store) &&
    source === "available" &&
    record === undefined &&
    !processed.corrupt &&
    isRecallPath(job.transcriptPath, projectsDir)
      ? readRecall(job.sessionId, job.repoKey, deps.runGit, deps.extraRedact)
      : null;
  if (fromRecall && archived === null) return stop("transcript unreadable");
  let reduced = fromRecall ? null : reduce(record?.byteOffset ?? 0);
  if (
    reduced?.ok &&
    record !== undefined &&
    !reduced.value.restarted &&
    reduced.value.firstLineHash !== record.firstLineHash
  )
    reduced = reduce(0);
  if (reduced !== null && !reduced.ok) return retry("failed", "reduce failed");
  const jsonl = reduced?.ok ? reduced.value : undefined;
  const transcript = jsonl ?? archived;
  if (transcript === null) return retry("failed", "reduce failed");

  if (transcript.userTurns < MIN_USER_TURNS) {
    // 位置は記録しない。次に同じ session が終わったとき、この発言も合わせて数え直す
    completeJob(store, job.sessionId);
    logRun(run, job, "skipped", "fewer than 3 user turns");
    return "skipped";
  }

  const repoFile = readLearnings(store, job.repoKey);
  const commonFile = readLearnings(store, COMMON_KEY);
  if (
    !repoFile.ok ||
    repoFile.value.readOnly ||
    !commonFile.ok ||
    commonFile.value.readOnly
  ) {
    failJobNow(store, job);
    logRun(run, job, "failed", "learnings file unreadable");
    return "failed";
  }
  // 期限切れの学びは LLM に見せない。見せた id も、drop の対象にできる id もこの集合に揃える
  const activeRepoFile = activeEntries(repoFile.value, deps.now());
  const shownIds = new Set(activeRepoFile.entries.map((e) => e.id));
  const today = deps.now().toISOString().slice(0, 10);
  // updated に書く秒までの UTC 時刻。1 回の処理で 1 つだけ作る
  const stamp = timestampOf(deps.now());
  // 昇格の候補（lock の外で読む。見せた候補の id を覚えておき、lock の中で照合する）
  const noPromote = readNoPromote(store);
  const otherFiles = readOtherRepoFiles(store, job.repoKey);
  const candidateKeys = [...otherFiles.keys()];
  const candidates = buildCandidates({
    repoKey: job.repoKey,
    others: otherFiles,
    noPromote,
  });
  const newId = (): string => `L-${randomBytes(6).toString("hex")}`;
  const promptLedger = readLedger(store);
  const shownCommon = prepareCommonPrompt(
    commonFile.value,
    promptLedger.ok ? promptLedger.records : null,
    deps.now().toISOString(),
  );

  if (source !== undefined || recallEnabled(store)) {
    try {
      const selection = await withStoreLock(
        storePaths(store).state,
        { waitMs: deps.lockWaitMs ?? STORE_LOCK_WAIT_MS },
        () => {
          const current = readRecallSource(store, job.sessionId);
          if (current === "recall") return "skip";
          if (fromRecall) {
            const processed = readProcessed(store);
            if (
              !recallEnabled(store) ||
              current !== "available" ||
              processed.corrupt ||
              Object.hasOwn(processed.records, job.sessionId)
            )
              return "unavailable";
            writeRecallSource(store, job.sessionId, "recall");
          } else if (current === "available") {
            writeRecallSource(store, job.sessionId, "jsonl");
          }
          return "selected";
        },
      );
      if (!selection.ok) {
        releaseJob(store, job);
        logRun(run, job, "skipped", "lock busy");
        return "skipped";
      }
      if (selection.value === "skip") return skipRecall();
      if (selection.value === "unavailable")
        return stop("transcript unreadable");
    } catch {
      return stop("recall state unwritable");
    }
  }

  const answer = await runDistill({
    queryFn: deps.queryFn,
    userPrompt: buildUserPrompt({
      today,
      repoLearnings: serializeLearningsFile(activeRepoFile),
      commonLearnings: shownCommon.text,
      ledgerReadable: promptLedger.ok,
      otherRepoLearnings: candidates.text,
      transcript: transcript.text,
    }),
    cwd: storePaths(store).workerCwd,
    claudePath: deps.claudePath,
    parentEnv: run.env,
    ...(deps.llmTimeoutMs === undefined
      ? {}
      : { timeoutMs: deps.llmTimeoutMs }),
  });
  if (!answer.ok)
    return fromRecall
      ? stop(`llm ${answer.reason}`)
      : retry("failed", `llm ${answer.reason}`);
  const parsed = parseLlmOps(answer.raw);
  if (!parsed.ok)
    return fromRecall
      ? stop("response rejected")
      : retry("rejected", "response rejected");

  type Outcome =
    | {
        kind: "applied";
        applied: number;
        dropped: number;
        promoteBlocked: number;
        votesDropped: number;
      }
    | { kind: "unreadable" }
    | { kind: "ops-rejected"; reason?: string };
  const locked = await withStoreLock(
    storePaths(store).state,
    { waitMs: deps.lockWaitMs ?? STORE_LOCK_WAIT_MS },
    (): Outcome => {
      applyInboxLocked(store, {
        now: deps.now(),
        today: stamp,
        runGit: deps.runGit,
        extraRedact: deps.extraRedact,
        home: deps.home,
      });
      const ledgerBefore = ledgerSize(store);
      const changes: AppliedChange[] = [];
      const reconcile = () => {
        const result = reconcileLedger({
          store,
          today: stamp,
          now: deps.now().toISOString(),
          newApplyId: () => `A-${randomBytes(6).toString("hex")}`,
        });
        changes.push(...result.applied);
      };
      const commit = (lines: string[] = [], wroteFiles = false) => {
        const applyLines = changes.flatMap((change) => [
          `apply ${change.id} ${change.action} ${change.target} by ${change.by}`,
          ...change.evidence.map(
            (item) => `  fact (${item.session}): ${item.fact}`,
          ),
        ]);
        if (
          wroteFiles ||
          (ledgerBefore !== null && ledgerSize(store) !== ledgerBefore)
        )
          commitStore(
            store,
            `learnings: session ${job.sessionId.slice(0, 8)} (${job.repoKey})\n\n${[...lines, ...applyLines].join("\n")}`,
            deps.runGit,
          );
      };
      reconcile();
      const early = (outcome: Outcome): Outcome => {
        commit();
        return outcome;
      };
      const current = readLearnings(store, job.repoKey);
      if (!current.ok || current.value.readOnly)
        return early({ kind: "unreadable" });
      const common = readLearnings(store, COMMON_KEY);
      if (!common.ok || common.value.readOnly)
        return early({ kind: "unreadable" });
      let blocked: ReadonlySet<string> = new Set();
      if (parsed.promotes.length > 0) {
        const retired = readLearnings(store, "retired");
        const ledger = readLedger(store);
        if (!retired.ok || !ledger.ok)
          return early({
            kind: "ops-rejected",
            reason: "promotion safety data unreadable",
          });
        blocked = blockedHeadings({
          records: ledger.records,
          retired: retired.value.entries,
        });
      }
      const others = rereadOtherRepoFiles(store, candidateKeys);

      // どれかが拒否なら、どのファイルも書かずに応答全体を拒否する
      const groups = checkOpGroups(
        parsed.ops,
        parsed.promotes,
        candidates.ids,
        deps.extraRedact,
      );
      if (!groups.ok) return early({ kind: "ops-rejected" });
      const result = applyOps(current.value, parsed.ops, {
        today: stamp,
        // その呼び出しが縮約に渡した区間（実際の始まりと終わり）を出典にする
        source: {
          ...optionalSrc(
            jsonl === undefined
              ? undefined
              : makeSrc(job.sessionId, {
                  start: jsonl.startOffset,
                  end: jsonl.endOffset,
                }),
          ),
          whyFromEvidence: true,
        },
        repoKey: job.repoKey,
        newId,
        rules: { allowUrl: false },
        extraRedact: deps.extraRedact,
        droppableIds: shownIds,
      });
      if (!result.ok) return early({ kind: "ops-rejected" });
      const next = result.value;
      const promoted = applyPromotes({
        repoKey: job.repoKey,
        today: stamp,
        now: deps.now(),
        repoFile: next.file,
        others,
        common: common.value,
        noPromote,
        ops: parsed.promotes,
        newId,
        extraRedact: deps.extraRedact,
        droppableIds: new Set([...shownIds, ...candidates.ids]),
        shownCandidateIds: candidates.ids,
        blockedHeadings: blocked,
      });
      if (!promoted.ok)
        return early({
          kind: promoted.kind === "read-only" ? "unreadable" : "ops-rejected",
        });
      const promo = promoted.value;

      // 書く順は common → 他の repo → 現在の repo。途中で落ちると重複が残る側に倒れる
      const writes: LearningsFile[] = [];
      if (promo.appliedCount > 0) writes.push(promo.common);
      writes.push(...promo.changedOthers.values());
      if (
        serializeLearningsFile(promo.repoFile) !==
        serializeLearningsFile(current.value)
      )
        writes.push(promo.repoFile);
      let wroteFiles = false;
      // 追い出した学びの archive を、active より先にすべて書く。archive が失敗したら
      // active はどれも書かない（落ちる側は重複が残る側。同じ id は次の追い出しで足されない）
      for (const [key, evicted] of [
        [job.repoKey, next.evictedEntries],
        [COMMON_KEY, promo.evictedEntries],
      ] as const) {
        if (evicted.length === 0) continue;
        const archived = appendToArchive(store, key, evicted);
        if (!archived.ok) {
          commit([], wroteFiles);
          return { kind: "unreadable" };
        }
        wroteFiles = true;
      }
      // 確定する repo の本文変更を、書く前に journal へ対応付ける。
      // 上限で追い出した entry は evict であって remove（withdraw）ではない。
      const removedOps = new Set(
        parsed.ops.flatMap((op) => (op.op === "remove" ? [op.id] : [])),
      );
      const excluded = new Set([
        ...next.evictedEntries.map((entry) => entry.id),
        ...promo.evictedEntries.map((entry) => entry.id),
      ]);
      const repoMutations: ShareEntryMutation[] = [
        ...diffEntryMutations(current.value.entries, promo.repoFile.entries, {
          excluded,
        }).map((mutation) =>
          mutation.operation === "remove" && !removedOps.has(mutation.entry.id)
            ? {
                entry: mutation.entry,
                operation: "promote" as const,
                move: { fromRepoKey: job.repoKey, toRepoKey: COMMON_KEY },
              }
            : mutation,
        ),
        // 上限で archive へ追い出した entry は remove ではなく evict として残す。
        ...next.evictedEntries.map((entry) => ({
          entry,
          operation: "evict" as const,
          move: { fromRepoKey: job.repoKey, toRepoKey: "archive" },
        })),
      ];
      const captured = captureRepoLearningsChange({
        runGit: deps.runGit,
        store,
        home: deps.home,
        repoKey: job.repoKey,
        mutations: repoMutations,
      });
      if (!captured.ok) {
        commit([], wroteFiles);
        return { kind: "ops-rejected", reason: "journal failed" };
      }
      // repo の本文を書けていないうちは、その journal を commit しない。
      let repoBodyWritten = !writes.some((file) => file.key === job.repoKey);
      for (const file of writes) {
        if (!writeLearnings(store, file).ok) {
          // 書けたファイルの journal は残し、書けなかった本文の journal だけを取り消す。
          if (!repoBodyWritten)
            discardJournalTransactions(
              store,
              captured.transactionIds,
              deps.runGit,
            );
          commit([], wroteFiles);
          return { kind: "unreadable" };
        }
        if (file.key === job.repoKey) repoBodyWritten = true;
        wroteFiles = true;
      }
      // 既存の学びが同じ session でまた抽出された（seen が増えた）ことを残す。
      // 指標なので、記録の失敗は適用の結果を変えない
      if (writes.some((file) => file.key === job.repoKey)) {
        const at = deps.now().toISOString();
        appendRepeats(
          store,
          detectRepeats(current.value.entries, promo.repoFile.entries).map(
            ({ id, op }) => ({
              v: 1 as const,
              at,
              sessionId: job.sessionId,
              repoKey: job.repoKey,
              id,
              op,
            }),
          ),
        );
      }
      const voteLines: string[] = [];
      let votesDropped = 0;
      let votesApplied = 0;
      for (const op of [...parsed.votes, ...parsed.revises]) {
        const target = op.target.startsWith("P-")
          ? shownCommon.targets.get(op.target)
          : op.target;
        const rev =
          target === undefined ? undefined : shownCommon.revisions.get(target);
        const prepared = prepareVotingInput(
          {
            operation: op.op === "vote" ? "vote" : "propose",
            target: op.target,
            session: job.sessionId,
            fact: op.evidence,
            ...(op.op === "revise" ? { title: op.title, body: op.body } : {}),
          },
          deps.extraRedact,
        );
        if (rev === undefined || !prepared.ok) {
          votesDropped++;
          continue;
        }
        const { fact, title, body } = prepared.value;
        const base = {
          v: 1 as const,
          rev,
          fact,
          session: job.sessionId,
          reader: "worker" as const,
          repoKey: job.repoKey,
          at: deps.now().toISOString(),
        };
        const record: Extract<LedgerRecord, { kind: "vote" | "propose" }> =
          op.op === "vote"
            ? { ...base, kind: "vote", target: op.target }
            : {
                ...base,
                kind: "propose",
                id: `P-${randomBytes(6).toString("hex")}`,
                target: op.target,
                title: title ?? "",
                body: body ?? "",
              };
        if (!submitVote({ store, record, now: base.at }).ok) {
          votesDropped++;
          continue;
        }
        votesApplied++;
        voteLines.push(
          record.kind === "vote"
            ? `vote ${record.target}`
            : `propose ${record.id} ${record.target}`,
          `  fact (${job.sessionId}): ${fact}`,
        );
      }
      if (votesApplied > 0) reconcile();
      commit(
        [
          ...next.evidence,
          ...promo.commitLines,
          ...(next.evictedIds.length > 0
            ? [`evicted: ${next.evictedIds.join(", ")}`]
            : []),
          ...voteLines,
        ],
        writes.length > 0,
      );
      if (jsonl !== undefined)
        writeProcessed(
          store,
          job.sessionId,
          {
            byteOffset: jsonl.endOffset,
            firstLineHash: jsonl.firstLineHash,
          },
          deps.now(),
        );
      completeJob(store, job.sessionId);
      return {
        kind: "applied",
        applied:
          parsed.ops.length -
          next.droppedCount +
          promo.appliedCount +
          votesApplied,
        dropped: next.droppedCount + promo.droppedCount,
        promoteBlocked: promo.promoteBlocked,
        votesDropped,
      };
    },
  );

  if (!locked.ok) {
    if (fromRecall) return stop("recall apply lock busy");
    // store lock が取れない・作れない: ジョブ自体に問題は無いので attempts を使わずに戻す
    releaseJob(store, job);
    logRun(run, job, "skipped", "lock busy");
    return "skipped";
  }
  const outcome = locked.value;
  if (outcome.kind === "unreadable") {
    failJobNow(store, job);
    logRun(run, job, "failed", "learnings file unreadable");
    return "failed";
  }
  if (outcome.kind === "ops-rejected")
    return fromRecall
      ? stop(outcome.reason ?? "ops rejected")
      : retry("rejected", outcome.reason ?? "ops rejected");

  logRun(run, job, "applied", undefined, {
    applied: outcome.applied,
    dropped: outcome.dropped,
    promoteBlocked: outcome.promoteBlocked,
    votesDropped: outcome.votesDropped,
  });
  // 処理中に session が続いた分は、改めて enqueue して次の起動で拾う。
  // endOffset とは比べない（書きかけの行が末尾にあると常に大きくなるため）
  const now = checkTranscript(job.transcriptPath, projectsDir);
  if (sizeBefore !== undefined && now.ok && now.value.size > sizeBefore) {
    enqueueJob(
      store,
      {
        sessionId: job.sessionId,
        transcriptPath: job.transcriptPath,
        cwd: job.cwd,
        repoKey: job.repoKey,
        reason: job.reason,
      },
      deps.now(),
    );
  }
  return "applied";
}

const ZERO_COUNTS: VerdictCounts = { ok: 0, fix: 0, doubt: 0, dup: 0 };

// 定期の見直し（K4）。通常の job の完了・再試行には影響しない（failJob も積み直しも呼ばない）。
// 失敗は review.json の試した時刻と失敗の回数に残すだけで、例外は外へ出さない
async function runReview(run: Run, job: QueueJob): Promise<void> {
  const { deps } = run;
  const { store } = deps;
  const reviewQuery = deps.reviewQueryFn;
  if (reviewQuery === undefined) return;
  const projectsDir = join(deps.home, ".claude/projects");
  const repoKey = job.repoKey;
  const lockWaitMs = deps.lockWaitMs ?? STORE_LOCK_WAIT_MS;
  const stat = {
    candidates: 0,
    excluded: 0,
    groupsSkipped: 0,
    verdicts: { ...ZERO_COUNTS },
    dropped: 0,
    costUsd: undefined as number | undefined,
  };
  const log = (result: ReviewRunLine["result"], reason?: string): void => {
    appendReviewRun(store, {
      schemaVersion: 1,
      at: deps.now().toISOString(),
      repo: repoKey,
      result,
      candidates: stat.candidates,
      excluded: stat.excluded,
      groupsSkipped: stat.groupsSkipped,
      verdicts: stat.verdicts,
      dropped: stat.dropped,
      ...(reason === undefined ? {} : { reason }),
      ...(stat.costUsd === undefined ? {} : { costUsd: stat.costUsd }),
    });
  };
  // review.json の更新は lock の中で読み直して行う（他の repo の記録を巻き戻さない）
  const updateState = async (
    change: (state: ReviewState) => ReviewState,
  ): Promise<void> => {
    await withStoreLock(storePaths(store).state, { waitMs: lockWaitMs }, () =>
      writeReviewState(store, change(readReviewState(store))),
    );
  };
  const fail = async (reason: string): Promise<void> => {
    log("failed", reason);
    await updateState((state) => markReviewFailed(state, repoKey, deps.now()));
  };

  try {
    touchLock(storePaths(store).state, WORKER_LOCK);
    const file = readLearnings(store, repoKey);
    if (!file.ok || file.value.readOnly)
      return fail("learnings file unreadable");
    // 期限切れの学びは見直しの候補にも、判定の根拠として渡す「ほかの entry」にも入れない
    const activeFile = activeEntries(file.value, deps.now());
    const report = reportFor(activeFile, (session) =>
      locateTranscript(projectsDir, session),
    );
    stat.candidates = report.candidates.length;
    stat.excluded = report.excludedTotal;

    // 区間を再現できないまとまりは飛ばして、次のまとまりを選ぶ（モデルは呼ばないので費用はかからない）
    const skip = new Set<string>();
    let group = selectGroup(report.candidates, undefined, skip);
    let reduced: ReturnType<typeof reduceForReview> | undefined;
    while (group.length > 0) {
      const head = group[0]!;
      reduced = reduceForReview({
        transcriptPath: head.transcriptPath,
        projectsDir,
        start: head.start,
        end: head.end,
        extraRedact: deps.extraRedact,
      });
      if (reduced.ok) break;
      skip.add(head.groupKey);
      stat.groupsSkipped += 1;
      group = selectGroup(report.candidates, undefined, skip);
    }
    if (group.length === 0 || reduced === undefined || !reduced.ok) {
      log("no-candidates");
      await updateState((state) =>
        markReviewFinished(state, repoKey, deps.now()),
      );
      return;
    }

    const head = group[0]!;
    const candidateIds = group.map((c) => c.entry.id);
    const candidateSet = new Set(candidateIds);
    const fileIds = new Set(activeFile.entries.map((e) => e.id));
    // 判定の根拠として渡した姿。候補と、同じファイルのほかの entry（dup の相手）
    const shown = new Map<string, ShownEntry>(
      activeFile.entries.map((e) => [e.id, snapshotOf(e)]),
    );
    const answer = await runDistill({
      queryFn: reviewQuery,
      userPrompt: buildReviewUserPrompt({
        today: deps.now().toISOString().slice(0, 10),
        transcript: reduced.text,
        candidates: group.map((c) => c.entry),
        others: activeFile.entries.filter((e) => !candidateSet.has(e.id)),
      }),
      systemPrompt: buildReviewSystemPrompt(),
      cwd: storePaths(store).workerCwd,
      claudePath: deps.claudePath,
      parentEnv: run.env,
      ...(deps.llmTimeoutMs === undefined
        ? {}
        : { timeoutMs: deps.llmTimeoutMs }),
    });
    touchLock(storePaths(store).state, WORKER_LOCK);
    if (answer.ok) stat.costUsd = answer.costUsd;
    if (!answer.ok) return fail(`llm ${answer.reason}`);
    const verdicts = parseVerdicts(answer.raw, candidateIds, fileIds);
    if (!verdicts.ok) return fail("response rejected");

    type Written = { kind: "written" } | { kind: "failed"; reason: string };
    const stamp = timestampOf(deps.now());
    const locked = await withStoreLock(
      storePaths(store).state,
      { waitMs: lockWaitMs },
      (): Written => {
        const current = readLearnings(store, repoKey);
        if (!current.ok || current.value.readOnly)
          return { kind: "failed", reason: "learnings file unreadable" };
        const plan = planReviewOps({
          verdicts: verdicts.verdicts,
          shown,
          current: current.value,
          now: stamp,
          src:
            makeSrc(head.session, { start: head.start, end: head.end }) ?? "",
        });
        stat.verdicts = plan.counts;
        stat.dropped = plan.dropped;
        if (plan.ops.length > 0) {
          const applied = applyOps(current.value, plan.ops, {
            today: stamp,
            repoKey,
            newId: () => `L-${randomBytes(6).toString("hex")}`,
            rules: { allowUrl: false },
            extraRedact: deps.extraRedact,
          });
          if (!applied.ok) return { kind: "failed", reason: "ops rejected" };
          // checked/doubt だけを変える review は本文の新 revision を作らない。
          const reviewMutations: ShareEntryMutation[] = plan.ops.flatMap(
            (op) => {
              if (op.op !== "review-fix") return [];
              const entry = applied.value.file.entries.find(
                (value) => value.id === op.id,
              );
              return entry === undefined
                ? []
                : [{ entry, operation: "review-fix" as const }];
            },
          );
          const captured = captureRepoLearningsChange({
            runGit: deps.runGit,
            store,
            home: deps.home,
            repoKey,
            mutations: reviewMutations,
          });
          if (!captured.ok) return { kind: "failed", reason: "journal failed" };
          if (!writeLearnings(store, applied.value.file).ok) {
            discardJournalTransactions(
              store,
              captured.transactionIds,
              deps.runGit,
            );
            return { kind: "failed", reason: "learnings file unreadable" };
          }
          commitStore(
            store,
            `learnings: review ${repoKey}\n\n${applied.value.evidence.join("\n")}`,
            deps.runGit,
          );
        }
        writeReviewState(
          store,
          markReviewFinished(readReviewState(store), repoKey, deps.now()),
        );
        return { kind: "written" };
      },
    );
    if (!locked.ok) return fail("lock busy");
    if (locked.value.kind === "failed") return fail(locked.value.reason);
    log("reviewed");
  } catch {
    // 見直しの例外は通常の処理に持ち込まない
    await fail("unexpected error").catch(() => undefined);
  } finally {
    try {
      touchLock(storePaths(store).state, WORKER_LOCK);
    } catch {
      // lock の更新に失敗しても見直しの結果は変わらない
    }
  }
}

export async function runWorker(deps: WorkerDeps): Promise<WorkerResult> {
  const env = deps.env ?? process.env;
  if (isWorkerSession(env)) return { status: "worker-session", processed: 0 };
  if (!existsSync(join(deps.store, ".git")))
    return { status: "skipped", processed: 0 };
  ensureStateDirs(deps.store);
  const state = storePaths(deps.store).state;

  const locked = await withStoreLock(
    state,
    { waitMs: 0, ...WORKER_LOCK },
    async (): Promise<WorkerResult> => {
      const run: Run = {
        deps,
        env,
        tried: new Set(),
        resetLogged: false,
      };
      recoverOrphans(deps.store, deps.now());
      let processed = 0;
      while (processed < MAX_JOBS_PER_RUN) {
        const job = claimJob(deps.store, {
          tried: run.tried,
          now: deps.now(),
        });
        if (job === null) break;
        run.tried.add(job.sessionId);
        touchLock(state, WORKER_LOCK);
        processed += 1;
        const outcome = await processJob(run, job);
        if (
          shouldRunReview({
            trigger: triggerOfJob(job.reason),
            repoKey: isValidRepoKey(job.repoKey) ? job.repoKey : null,
            outcome,
            state: readReviewState(deps.store),
            now: deps.now(),
          })
        )
          await runReview(run, job);
      }
      await withStoreLock(
        state,
        { waitMs: deps.lockWaitMs ?? STORE_LOCK_WAIT_MS },
        () => {
          rotateLogs(deps.store);
          rotateReviewRunsLog(deps.store);
        },
      );
      return { status: "done", processed };
    },
  );
  return locked.ok ? locked.value : { status: "skipped", processed: 0 };
}

function whichClaude(): string | undefined {
  try {
    return (
      execFileSync("which", ["claude"], { encoding: "utf8" }).trim() ||
      undefined
    );
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  // 本物の SDK はここでだけ読む（import しただけでは何も起きないように）
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const home = getHomeDir();
  await runWorker({
    home,
    store: defaultStoreDir(home),
    now: () => new Date(),
    queryFn: query as unknown as DistillQueryFn,
    reviewQueryFn: query as unknown as DistillQueryFn,
    runGit: realRunGit,
    claudePath: whichClaude(),
    extraRedact: loadRedactList(
      join(home, ".claude/insight-distill-redact.txt"),
    ),
  });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`[learnings-worker] fatal: ${error}`);
    process.exitCode = 1;
  });
}
