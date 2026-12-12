import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadRedactList } from "../../redact-secrets.ts";
import { drainInbox } from "../core/inbox.ts";
import type { RunGit } from "../../run-git.ts";
import {
  memoryResult,
  type MemoryRead,
  type MemoryReason,
} from "../../memory-result.ts";
import {
  activeEntries,
  COMMON_KEY,
  CURRENT_FORMAT,
  timestampOf,
  type LearningsFile,
} from "../core/learnings-file.ts";
import { countJobs, enqueueJob } from "../core/queue.ts";
import { reconcileLedger, type AppliedChange } from "../core/apply.ts";
import { withStoreLock } from "../core/lock.ts";
import { ledgerStatus, openVotes, reachedThresholds } from "../core/voting.ts";
import { readLedger } from "../core/votes.ts";
import { renderLearningsDetailed } from "../core/render.ts";
import { resolveRepoKey } from "../../repo-key.ts";
import { filterByTrigger, type Trigger } from "../core/triggers.ts";
import {
  appendReadLog,
  commonFilePath,
  commitStore,
  defaultStoreDir,
  ensureStateDirs,
  readLearnings,
  repoFilePath,
  storePaths,
} from "../core/store.ts";
import {
  loadEffectiveInjection,
  injectionResults,
  sessionInjectionReferences,
} from "../core/scene-inject.ts";
import { recordClaudeInjections } from "./inject-log.ts";
import { buildWorkerEnv } from "./worker-env.ts";
import { isWorkerSession } from "./worker-guard.ts";

const SESSION: Trigger = { kind: "session" };

function applyCommitLines(applied: readonly AppliedChange[]): string[] {
  return applied.flatMap((change) => [
    `apply ${change.id} ${change.action} ${change.target} by ${change.by}`,
    ...change.evidence.map((item) => `  fact (${item.session}): ${item.fact}`),
  ]);
}

export function reconcileAtSessionStart(
  store: string,
  now: Date,
  runGit: RunGit,
  withLock: typeof withStoreLock = withStoreLock,
): Promise<void> {
  const ledger = readLedger(store);
  const common = readLearnings(store, COMMON_KEY);
  const retired = readLearnings(store, "retired");
  if (!ledger.ok || !common.ok || !retired.ok) return Promise.resolve();
  const status = ledgerStatus(ledger.records);
  if (status.inconsistent) return Promise.resolve();
  const pending = status.pending.length === 1;
  const commonIds = new Set(common.value.entries.map((entry) => entry.id));
  const reached = reachedThresholds({
    records: ledger.records,
    common: common.value.entries,
    now: now.toISOString(),
  }).some((target) => commonIds.has(target.target));
  if (!pending && !reached) return Promise.resolve();

  return withLock(storePaths(store).state, { waitMs: 0 }, () => {
    const result = reconcileLedger({
      store,
      today: timestampOf(now),
      now: now.toISOString(),
      newApplyId: () => `A-${randomBytes(6).toString("hex")}`,
    });
    const changed =
      result.applied.length > 0 ||
      result.abandonedCount > 0 ||
      (!result.ok && result.reason === "write-failed");
    if (!changed) return;
    const lines = applyCommitLines(result.applied);
    const message =
      lines.length === 0
        ? "learnings: reconcile votes"
        : `learnings: reconcile votes\n\n${lines.join("\n")}`;
    const committed = commitStore(store, message, runGit);
    if (!committed.ok)
      console.error(
        "[agent-learnings] 台帳の照合結果を commit できなかった。対処: agent-learnings status",
      );
  }).then((locked) => {
    if (!locked.ok && locked.reason === "unwritable")
      console.error(
        "[agent-learnings] 台帳の照合用 lock を取れなかった。対処: agent-learnings status",
      );
  });
}

// SessionStart で Claude の文脈へ渡す学び。store が無い・repo の外なら null。
// Codex が inbox に置いた依頼はここで取り込む（lock が取れなければ飛ばす）。
export async function buildSessionLearningsContext(
  input: Parameters<typeof buildSessionLearningsContextDetailed>[0],
): Promise<string | null> {
  return (await buildSessionLearningsContextDetailed(input)).text;
}

export async function buildSessionLearningsContextDetailed(input: {
  cwd: string;
  home: string;
  runGit: RunGit;
  now: Date;
  env?: Readonly<Record<string, string | undefined>>; // 既定は process.env
}): Promise<MemoryRead<string | null>> {
  const stopped = (reason: MemoryReason): MemoryRead<string | null> => ({
    text: null,
    results: [
      memoryResult({
        source: "learnings",
        scope: "repo",
        phase: "session",
        method: "hook",
        reason,
        external: null,
      }),
    ],
  });
  // worker が起動した Claude のセッションには学びを渡さず、reads.log も書かない
  if (isWorkerSession(input.env ?? process.env)) return stopped("policy");
  const store = defaultStoreDir(input.home);
  if (!existsSync(join(store, ".git"))) return stopped("no-clone");
  let gitFailed = false;
  const repoKey = resolveRepoKey(input.cwd, (args, cwd) => {
    const result = input.runGit(args, cwd);
    if (!result.ok) gitFailed = true;
    return result;
  });
  if (repoKey === null)
    return stopped(gitFailed ? "git-failed" : "unknown-scope");

  await drainInbox(store, {
    waitMs: 0,
    today: timestampOf(input.now),
    runGit: input.runGit,
    extraRedact: loadRedactList(
      join(input.home, ".claude/insight-distill-redact.txt"),
    ),
  });

  try {
    await reconcileAtSessionStart(store, input.now, input.runGit);
  } catch (error) {
    console.error(
      `[agent-learnings] SessionStart の台帳照合に失敗した: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 開始時は `on` が無い学びと `session` の学びだけ（show --on=session と同じ関数）。
  // 外れた分は場面だけを持つ学び（無効な `on` は絞りに残る）で、件数だけを知らせる
  // 期限切れは索引にも「他に N 件」の件数にも数えない（activeEntries を先に通す）
  const sessionOnly = (source: LearningsFile | null) => {
    if (source === null) return { file: null, dropped: 0 };
    const file = activeEntries(source, input.now);
    const entries = filterByTrigger(file.entries, file.key, SESSION);
    return {
      file: { ...file, entries },
      dropped: file.entries.length - entries.length,
    };
  };
  // 場面の注入と同じ有効ビュー。会社の共有分は現在の route のときだけ混ざる
  // （ここで通信はしない。読むのは設定・origin・ローカル cache・outbox だけ）。
  const injection = loadEffectiveInjection({
    home: input.home,
    store,
    cwd: input.cwd,
    repoKey,
    runGit: input.runGit,
  });
  const localRepoEntries = injection.repo
    .filter((item) => !injection.ambiguous.has(item.entry.id))
    .map((item) => item.entry);
  const localCommonEntries = injection.common
    .filter((item) => !injection.ambiguous.has(item.entry.id))
    .map((item) => item.entry);
  const repoFile: LearningsFile | null =
    injection.localRepoReadable || localRepoEntries.length > 0
      ? {
          format: CURRENT_FORMAT,
          key: repoKey,
          readOnly: false,
          entries: localRepoEntries,
        }
      : null;
  const commonFile: LearningsFile | null =
    injection.localCommonReadable || localCommonEntries.length > 0
      ? {
          format: CURRENT_FORMAT,
          key: COMMON_KEY,
          readOnly: false,
          entries: localCommonEntries,
        }
      : null;
  const commonProposalCounts = new Map<string, number>();
  if (commonFile !== null) {
    const ledger = readLedger(store);
    if (ledger.ok) {
      for (const proposal of openVotes({
        records: ledger.records,
        common: commonFile.entries,
        now: input.now.toISOString(),
      }).proposals)
        commonProposalCounts.set(
          proposal.target,
          (commonProposalCounts.get(proposal.target) ?? 0) + 1,
        );
    }
  }
  const repo = sessionOnly(repoFile);
  const common = sessionOnly(commonFile);
  const rendered = renderLearningsDetailed({
    now: input.now,
    repo: repo.file,
    common: common.file,
    sceneOnlyCount: repo.dropped + common.dropped,
    repoPath: repoFilePath(store, repoKey),
    commonPath: commonFilePath(store),
    ...(commonProposalCounts.size > 0 ? { commonProposalCounts } : {}),
    // 評価の案内（hint）は付けない。開始時は 20 件を超える索引が並び、評価の手間を場面の注入に集めるため
    index: true,
  });
  const matching = [...injection.repo, ...injection.common].filter(
    (item) =>
      !injection.ambiguous.has(item.entry.id) &&
      (item.fileKey === COMMON_KEY ? common.file : repo.file)?.entries.includes(
        item.entry,
      ),
  );
  const results = injectionResults(injection, {
    phase: "session",
    matching,
    shown: matching.filter((item) =>
      rendered?.shown.some(
        (shown) => shown.id === item.entry.id && shown.fileKey === item.fileKey,
      ),
    ),
    allowUrl: true,
  });
  if (rendered === null) return { text: null, results };
  appendReadLog(storePaths(store).readsLog, {
    at: input.now,
    reader: "claude",
    repoKey,
  });
  // 記録は指標で安全の仕組みではない。書けなくても文は返す
  const references = new Map(
    sessionInjectionReferences(injection).map((item) => [item.id, item.ref]),
  );
  recordClaudeInjections(store, {
    at: input.now,
    repoKey,
    kind: "session",
    items: rendered.shown.map((item) => {
      const ref = references.get(item.id);
      return ref === undefined ? item : { ...item, ref };
    }),
  });
  return { text: rendered.text, results };
}

export type WorkerSpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  detached: true;
  stdio: "ignore";
};

// hook が起動する worker のプロセスの組み立て。shell を使わず、引数は固定のパス 1 つだけ。
// 環境は許可リストだけで、worker の印は付けない（worker 自身は worker のセッションではない）
export function buildWorkerSpawnSpec(
  home: string,
  parentEnv: Readonly<Record<string, string | undefined>>,
  execPath: string = process.execPath,
): WorkerSpawnSpec {
  return {
    command: execPath,
    args: [join(home, ".claude/scripts/learnings-worker.ts")],
    cwd: storePaths(defaultStoreDir(home)).workerCwd,
    env: buildWorkerEnv(parentEnv, { markWorker: false }),
    detached: true,
    stdio: "ignore",
  };
}

// worker を待たずに起動する（detached・unref）
export function spawnWorker(home: string): void {
  ensureStateDirs(defaultStoreDir(home));
  const spec = buildWorkerSpawnSpec(home, process.env);
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    detached: spec.detached,
    stdio: spec.stdio,
  });
  child.on("error", () => {
    // 起動できなくても queue に残る。次の SessionStart が拾う
  });
  child.unref();
}

export type SessionJobInput = {
  session_id: string;
  transcript_path: string;
  cwd: string;
  reason: string;
};

// PreCompact の入力には reason が無いので固定の文言にする。見直しは reason が compact かどうかで
// 契機を読み分ける（core/review.ts の PRECOMPACT_REASON と同じ値。PreCompact の job だけがこれを付ける）
export const COMPACT_REASON = "compact";

// hook の入力（SessionEnd か PreCompact）からジョブの入力を作る。
// 型の根拠: claude-agent-sdk の PreCompactHookInput = BaseHookInput & { trigger, custom_instructions }
export function jobInputFromHook(
  input:
    | {
        hook_event_name: "SessionEnd";
        session_id: string;
        transcript_path: string;
        cwd: string;
        reason: string;
      }
    | {
        hook_event_name: "PreCompact";
        session_id: string;
        transcript_path: string;
        cwd: string;
      },
): SessionJobInput {
  return {
    session_id: input.session_id,
    transcript_path: input.transcript_path,
    cwd: input.cwd,
    reason:
      input.hook_event_name === "PreCompact" ? COMPACT_REASON : input.reason,
  };
}

// SessionEnd と PreCompact でジョブを queue に入れ、入れられたら worker を 1 回起動する
export function enqueueSessionJob(
  input: SessionJobInput,
  deps: {
    home: string;
    runGit: RunGit;
    env: Readonly<Record<string, string | undefined>>;
    spawn: (home: string) => void;
    now?: Date;
  },
):
  | "enqueued"
  | "worker-session"
  | "no-store"
  | "no-repo"
  | "already-queued"
  | "processing"
  | "invalid"
  | "no-transcript" {
  if (isWorkerSession(deps.env)) return "worker-session";
  const store = defaultStoreDir(deps.home);
  if (!existsSync(join(store, ".git"))) return "no-store";
  const repoKey = resolveRepoKey(input.cwd, deps.runGit);
  if (repoKey === null) return "no-repo";
  // SessionEnd の時点で transcript が無いセッションがある（原因は未確認）。積むと worker が
  // 3 回「transcript unreadable」で失敗し、status の failed が実害と区別できなくなる。
  // 読めるかどうか（配下か・通常ファイルか）の判定は worker の checkTranscript に任せる
  if (!existsSync(input.transcript_path)) return "no-transcript";
  const result = enqueueJob(
    store,
    {
      sessionId: input.session_id,
      transcriptPath: input.transcript_path,
      cwd: input.cwd,
      repoKey,
      reason: input.reason,
    },
    deps.now ?? new Date(),
  );
  if (result.status !== "enqueued") return result.status;
  deps.spawn(deps.home);
  return "enqueued";
}

// 取りこぼし（SessionEnd / PreCompact の worker 起動が失敗した・worker が落ちた）を拾う。
// queue か processing にジョブがあるときだけ worker を起動する（lock で 1 つだけが進む）
export function kickWorkerIfQueued(
  home: string,
  deps: { spawn: (home: string) => void },
): boolean {
  const store = defaultStoreDir(home);
  if (!existsSync(join(store, ".git"))) return false;
  const jobs = countJobs(store);
  if (jobs.queue + jobs.processing === 0) return false;
  deps.spawn(home);
  return true;
}
