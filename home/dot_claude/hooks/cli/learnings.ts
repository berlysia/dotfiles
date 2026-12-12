#!/usr/bin/env -S bun run --silent

/**
 * `agent-learnings`: the CLI Claude and Codex both call to read, record and
 * remove per-repository learnings. The store logic lives in
 * `lib/agent-learnings/core/`; this file is the argument parsing, the
 * human-only gate and the choice between writing directly and leaving a
 * request in the sandbox inbox.
 *
 * `runLearningsCli` is a pure function of `argv` and `deps`: no `process.exit`
 * and no ambient `process.cwd()` reads, so `node --test` calls it directly.
 */

import { randomBytes } from "node:crypto";
import {
  detectAgent,
  hasAgentEnv,
  humanCallerFailures,
  isHumanCaller,
} from "../lib/agent-caller.ts";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  writeSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  inboxDirsSafe,
  applyInboxLocked,
  writeInboxRequest,
} from "../lib/agent-learnings/core/inbox.ts";
import { runGit, type RunGit } from "../lib/run-git.ts";
import {
  REVIEW_FAILURE_ALERT,
  readReviewState,
  reportFor,
} from "../lib/agent-learnings/core/review.ts";
import { locateTranscript } from "../lib/agent-learnings/claude/transcript.ts";
import {
  activeEntries,
  COMMON_KEY,
  expiredEntries,
  getExtra,
  parseLearningsFile,
  makeSrc,
  serializeLearningsFile,
  timestampOf,
  untilStateOf,
  type LearningEntry,
  type LearningsFile,
} from "../lib/agent-learnings/core/learnings-file.ts";
import {
  checkUntilChange,
  checkUntilDate,
} from "../lib/agent-learnings/core/until.ts";
import { withStoreLock } from "../lib/agent-learnings/core/lock.ts";
import {
  abandonPendingApplies,
  applyChange,
  previewChange,
  prepareVotingInput,
  reconcileLedger,
  submitVote as submitVoteRecord,
  type AppliedChange,
  type ApplySnapshot,
  type ReconcileResult,
} from "../lib/agent-learnings/core/apply.ts";
import { readNoPromote } from "../lib/agent-learnings/core/no-promote.ts";
import { ledgerPath } from "../lib/agent-learnings/core/votes.ts";
import {
  applyOps,
  type LearningOp,
  type OpsSource,
} from "../lib/agent-learnings/core/ops.ts";
import { promoteManually } from "../lib/agent-learnings/core/promote.ts";
import {
  blockedHeadings,
  ledgerStatus,
  openVotes,
  recentApplies,
  skippedThresholdCount,
  type RejectionReason,
} from "../lib/agent-learnings/core/voting.ts";
import {
  applyRetag,
  countRetagLines,
  parseRetagFile,
  planRetag,
  type PlannedRetag,
  type RetagExpect,
  type RetagOp,
} from "../lib/agent-learnings/core/retag.ts";
import {
  filterByTrigger,
  formatTriggers,
  parseTriggers,
  type Trigger,
  type ValidatedTriggers,
} from "../lib/agent-learnings/core/triggers.ts";
import { countJobs, summarizeRuns } from "../lib/agent-learnings/core/queue.ts";
import {
  detectFeedbackReader,
  findAcceptingInjection,
  formatReviewLine,
  isRecordKind,
  isRecordedId,
  WINDOW_MS,
  type FeedbackReader,
  type RecordKind,
  type Verdict,
} from "../lib/agent-learnings/core/metrics.ts";
import {
  fullLogs,
  loadInjections,
  loadMetrics,
  recordFeedback,
} from "../lib/agent-learnings/core/metrics-log.ts";
import {
  formatRepeatStatusLines,
  loadRepeats,
  summarizeRepeats,
} from "../lib/agent-learnings/core/repeats.ts";
import {
  EXPIRED_HEADING,
  expiredCountLine,
  renderExpiredMarks,
  renderLearningsDetailed,
  SECTION_BUDGET_BYTES,
} from "../lib/agent-learnings/core/render.ts";
import {
  LEDGER_MAX_BYTES,
  ledgerSize,
  readLedger,
  revisionOf,
  type LedgerRecord,
} from "../lib/agent-learnings/core/votes.ts";
import {
  validateBody,
  validateTitle,
} from "../lib/agent-learnings/core/entry-text.ts";
import { isValidRepoKey, resolveRepoKey } from "../lib/repo-key.ts";
import {
  appendReadLog,
  commitStore,
  commonFilePath,
  defaultStoreDir,
  feedbackLogPathFor,
  initStore,
  injectionLogPaths,
  readLearnings,
  readLogTail,
  readLogTailInfo,
  repoFilePath,
  storeGitArgs,
  storePaths,
  writeFileSyncAtomic,
  archiveFilePath,
  readArchive,
  writeLearnings,
  writeLearningsWithArchive,
} from "../lib/agent-learnings/core/store.ts";
import {
  captureRepoLearningsChange,
  discardJournalTransactions,
  type ShareEntryMutation,
} from "../lib/agent-learnings/core/store.ts";
import { loadRedactList } from "../lib/redact-secrets.ts";
import { getHomeDir } from "../lib/path-utils.ts";
import {
  formatEntryReference,
  parseEntryReference,
  type EntryReference,
} from "../lib/agent-collection/entry-reference.ts";
import { resolveCatalogAlias } from "../lib/agent-collection/catalog-format.ts";
import { loadCollectionConfig } from "../lib/agent-collection/config.ts";
import { nodeConfigIo } from "../lib/agent-collection/journal.ts";
import { recordInjections } from "../lib/agent-learnings/core/metrics-log.ts";
import {
  memoryJson,
  memoryResult,
  learningReadFailure,
  sharedReadReason,
  type MemoryReason,
  type MemoryResult,
} from "../lib/memory-result.ts";

import {
  createShareExecution,
  readStoredMachineId,
  runShareCli,
  runSharedMutation,
  type ShareCliDeps,
} from "./learnings-share.ts";
import {
  loadEffectiveLearnings,
  readCachedGeneration,
  type EffectiveView,
  type EffectiveLocalEntry,
  type EffectiveViewEntry,
} from "../lib/agent-collection/effective-view.ts";

export interface RunLearningsCliDeps {
  cwd: string;
  home: string;
  now: Date;
  readerEnv: string | undefined;
  isTty: boolean; // stdin と stdout の両方が TTY
  agentEnv: boolean; // エージェントの実行環境を示す環境変数がある
  stdinTty?: boolean;
  stdoutTty?: boolean;
  // feedback の reader。入口で detectFeedbackReader(Object.keys(process.env)) から決める
  feedbackReader: FeedbackReader;
  sessionId?: string | null;
  voteReader?: "claude" | "codex" | null;
  workerEnv?: boolean;
  submitVoteFn?: typeof submitVoteRecord;
  lockWaitMs: number;
  runGit: RunGit;
  // 昇格と人の tag の確認。message を見せて、利用者が y と答えたときだけ true を返す
  confirm: (message: string) => Promise<boolean>;
  // 共有（agent-collection）の認証源。未指定は token が無いものとして扱う
  env?: Readonly<Record<string, string | undefined>>;
}
export interface RunLearningsCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

type Actor = "human" | "agent";
const actorOf = (
  deps: Pick<RunLearningsCliDeps, "isTty" | "agentEnv">,
): Actor => (isHumanCaller(deps) ? "human" : "agent");

const REPO_KEY_SHAPE = "host/owner/repo（例: github.com/berlysia/awai）";

export function detectVotingIdentity(
  env: Readonly<Record<string, string | undefined>>,
): { sessionId: string | null; voteReader: "claude" | "codex" | null } {
  const names = Object.keys(env);
  const agent = detectAgent(names);
  const codexSandbox = names.some((name) => name.startsWith("CODEX_SANDBOX"));
  const voteReader =
    codexSandbox ||
    (agent !== "claude" &&
      agent !== "opencode" &&
      env["CODEX_THREAD_ID"] !== undefined)
      ? "codex"
      : agent === "claude"
        ? "claude"
        : null;
  return {
    sessionId:
      voteReader === "claude"
        ? (env["CLAUDE_CODE_SESSION_ID"] ?? null)
        : voteReader === "codex"
          ? (env["CODEX_THREAD_ID"] ?? null)
          : null,
    voteReader,
  };
}

const USAGE = [
  "usage: agent-learnings <command>",
  "  show [--cwd DIR] [--reader NAME] [--grep=WORD]... [--id L-…]... [--archived] [--expired] [--with-status]",
  "       --with-status は本文と取得結果を JSON で返す（--retired と併用不可）",
  "                   --expired は期限切れの学びの id と期限だけを出す（見出しと本文は出さない。他の絞り込みとは同時に使えない）",
  "                   --destination=ID は共有の学びを宛先つきの ID（ID:L-…）で出す（--on とは併用しない）",
  "                   --archived は上限を超えて追い出した学び（archive）を本文つきで出す（--retired とは同時に使えない）",
  "                   --on=TRIGGER は on がその trigger に等しい項目だけ（session は on のない項目も含む）",
  "                   --grep は見出し・本文・id の部分一致（大文字小文字を区別しない、複数で AND）。--id は複数で OR",
  "  path [--common]",
  "  add --title=T --body=B [--common] [--on=TRIGGER]... [--why=EVIDENCE] [--until=YYYY-MM-DD]",
  "                   --on は最大 4 個。session / cmd:<語> <語> / path:<部分>/<部分>/ / path:*.<a>.<b>",
  "                   --until は今日以降の日付。その日の翌日から注入と show から外れる（--common は人だけ）。同じ見出しの学びがあるときは失敗する（until <id> を使う）",
  "  until <L-id> <YYYY-MM-DD|->  期限を付け替える（- は外す）。エージェントは repo の学びに付ける・今より早い日付に縮めるだけ。外す・延ばす・common は人だけ",
  "  remove <id>    (common の学びはエージェントから消せない。vote を使う)",
  "  vote <L-id|P-id> --fact=FACT",
  "  propose <L-id> --title=T --body=B --fact=FACT",
  "  retire <L-id>  (human only)",
  "  adopt <P-id>   (human only)",
  "  restore <L-id> (human only)",
  "  abandon        (human only)",
  "  feedback <id> <helpful|mistimed|wrong> --at=<session|pre|fail|path>",
  "                   注入された学びが場面に合っていたかを返す（直近 14 日に出た組だけ受け付ける）",
  "  status",
  "  tag <id> --on=TRIGGER... | tag <id> --on= | tag --from-file PATH",
  "                   on を付け替える（--on= は外す）。--from-file は 1 行 `<id>\\t<on を , でつないだ値>`（最大 200 行、64KB）",
  "                   repo の学びにも common の学びにも付けられる（common には path:<部分>/ は付けられない）。人は /dev/tty の確認つき、エージェントは確認なし",
  "  promote <id>    (human only)",
  "  init            (human only)",
  "  share <command>",
  "                  共有の明示操作（status / route / conflicts / receive / collect / send / process /",
  "                  migrate / merge / withdraw / restore / propose）。agent-learnings share で一覧を出す",
  "  rekey <old> <new>  (human only)",
  `                     キーは ${REPO_KEY_SHAPE}。path が出すファイル名ではない`,
  "",
].join("\n");

const ID_PATTERN = /^L-[0-9a-f]{12}$/;
const REQUEST_NAME = /^\d+-R-[0-9a-f]{12}\.json$/;
const READS_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const READS_TAIL_BYTES = 1024 * 1024;
const HUMAN_ONLY_MESSAGE =
  "この操作は人が端末から実行する（--common、URL を含む本文、promote、rekey、init、retire、adopt、restore、abandon）。エージェントからは実行できない\n";

const done = (
  exitCode: number,
  stdout = "",
  stderr = "",
): RunLearningsCliResult => ({ exitCode, stdout, stderr });
const fail = (message: string, exitCode = 1): RunLearningsCliResult =>
  done(exitCode, "", `${message}\n`);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readerOf(deps: RunLearningsCliDeps, flag: string | undefined): string {
  return flag ?? deps.readerEnv ?? "unknown";
}

function storeExists(store: string): boolean {
  return existsSync(join(store, ".git"));
}

const MAX_FILTER_FLAGS = 8;
const MAX_GREP_LENGTH = 100;
const FILTERED_OMITTED_HINT = "語を足して絞り込める";

interface ShowArgs {
  cwd: string | undefined;
  destination: string | undefined;
  reader: string | undefined;
  greps: readonly string[]; // 小文字化済み
  ids: readonly string[];
  on: Trigger | undefined;
  retired: boolean;
  archived: boolean;
  expired: boolean;
  withStatus: boolean;
}

// 不正な値はエージェントの入力そのもの。parseArgs の例外文にも値が入りうるので、
// 診断は固定の文言に落とし、渡された値を stderr に返さない。
function parseShowArgs(
  args: readonly string[],
): { ok: true; value: ShowArgs } | { ok: false; message: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        cwd: { type: "string" },
        reader: { type: "string" },
        grep: { type: "string", multiple: true },
        id: { type: "string", multiple: true },
        on: { type: "string", multiple: true },
        retired: { type: "boolean" },
        archived: { type: "boolean" },
        destination: { type: "string" },
        expired: { type: "boolean" },
        "with-status": { type: "boolean" },
      },
      strict: true,
    }));
  } catch {
    return { ok: false, message: "show の引数が不正" };
  }
  let on: Trigger | undefined;
  if (values.on !== undefined) {
    const parsedOn = parseTriggers(values.on);
    if (!parsedOn.ok)
      return { ok: false, message: `--on が不正（${parsedOn.error}）` };
    const only = parsedOn.value[0];
    // 重複をまとめた後に 1 個でなければ複数指定。show は trigger 1 個で絞る
    if (only === undefined || parsedOn.value.length !== 1)
      return { ok: false, message: "--on は trigger を 1 個だけ渡す" };
    on = only;
  }
  const greps = values.grep ?? [];
  const ids = values.id ?? [];
  const retired = values.retired ?? false;
  const archived = values.archived ?? false;
  const expired = values.expired ?? false;
  if (retired && values["with-status"])
    return { ok: false, message: "--with-status は --retired と併用しない" };
  if (retired && archived)
    return { ok: false, message: "--archived と --retired は同時に使えない" };
  if (
    expired &&
    (retired ||
      archived ||
      greps.length > 0 ||
      ids.length > 0 ||
      values.on !== undefined ||
      values.destination !== undefined)
  )
    return {
      ok: false,
      message: "--expired は --cwd と --reader 以外と同時に使えない",
    };
  if (
    greps.length > MAX_FILTER_FLAGS ||
    greps.some((word) => word.length === 0 || word.length > MAX_GREP_LENGTH)
  )
    return {
      ok: false,
      message: `--grep は ${MAX_FILTER_FLAGS} 個まで、1 語は 1〜${MAX_GREP_LENGTH} 字。\`-\` で始まる語は --grep=WORD の形で渡す`,
    };
  if (
    ids.length > MAX_FILTER_FLAGS ||
    ids.some((id) => !ID_PATTERN.test(id) && parseEntryReference(id) === null)
  )
    return {
      ok: false,
      message: `--id は ${MAX_FILTER_FLAGS} 個まで、L- と 12 桁の 16 進数`,
    };
  if (retired && (ids.length > 0 || on !== undefined))
    return {
      ok: false,
      message: "--retired は --grep とだけ組み合わせられる",
    };
  const destination = values.destination;
  if (destination !== undefined && (retired || archived))
    return {
      ok: false,
      message: "--destination は --retired・--archived と併用しない",
    };
  if (destination !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(destination))
    return { ok: false, message: "--destination の宛先 ID が不正" };
  return {
    ok: true,
    value: {
      cwd: values.cwd,
      destination,
      reader: values.reader,
      greps: greps.map((word) => word.toLowerCase()),
      ids,
      on,
      retired,
      archived,
      expired,
      withStatus: values["with-status"] ?? false,
    },
  };
}

function showMemory(
  show: ShowArgs,
  scope: "repo" | "common" | "shared",
  reason: MemoryReason,
  partial = false,
): MemoryResult {
  return memoryResult({
    source: "learnings",
    scope,
    phase:
      show.on?.kind === "session"
        ? "session"
        : show.on?.kind === "cmd"
          ? "pre"
          : show.on === undefined
            ? "manual"
            : "path",
    method: "cli",
    reason,
    external: scope === "shared" ? true : null,
    partial,
  });
}

function showOutput(
  show: ShowArgs,
  result: RunLearningsCliResult,
  results: readonly MemoryResult[],
): RunLearningsCliResult {
  return show.withStatus && result.exitCode === 0
    ? { ...result, stdout: memoryJson(result.stdout, results), stderr: "" }
    : result;
}

function localShowMemory(
  show: ShowArgs,
  scope: "repo" | "common",
  read: ReturnType<typeof readLearnings>,
  selected: LearningsFile | null,
  shown: number,
  policy = false,
): MemoryResult {
  if (!read.ok) {
    return showMemory(show, scope, learningReadFailure(read.reason));
  }
  if (read.value.readOnly)
    return showMemory(show, scope, "invalid-data", shown > 0);
  const entries = selected?.entries ?? [];
  const valid = entries.filter(
    (entry) =>
      validateTitle(entry.title, { allowUrl: true }).ok &&
      validateBody(entry.body, { allowUrl: true }).ok,
  );
  if (valid.length !== entries.length)
    return showMemory(show, scope, "invalid-data", shown > 0);
  if (valid.length > shown) return showMemory(show, scope, "limit", shown > 0);
  return showMemory(
    show,
    scope,
    shown > 0 ? "ok" : policy ? "policy" : "no-match",
  );
}

function sharedShowMemory(
  show: ShowArgs,
  view: EffectiveView,
  matched: number,
  shown: number,
): MemoryResult[] {
  if (view.route.kind !== "routed") return [];
  const state = sharedReadReason(view.shared);
  const reason =
    state !== "ok"
      ? state
      : matched > shown
        ? "limit"
        : shown > 0
          ? "ok"
          : "no-match";
  return [showMemory(show, "shared", reason, reason === "limit" && shown > 0)];
}

// 語は見出し・本文・id をつないだ 1 つの文字列に対して照合する。語ごとに別の
// フィールドに当たってよい（AND）。正規表現にしないのは、エージェントの入力を
// そのまま RegExp に渡さないため
function filterEntries(file: LearningsFile, show: ShowArgs): LearningsFile {
  return {
    ...file,
    entries: file.entries.filter((entry) => {
      if (show.ids.length > 0 && !show.ids.includes(entry.id)) return false;
      const haystack = `${entry.title} ${entry.body} ${entry.id}`.toLowerCase();
      return show.greps.every((word) => haystack.includes(word));
    }),
  };
}

// grep・id の絞り込みの後に trigger の絞り込みを重ねる（AND）
function filterShow(file: LearningsFile, show: ShowArgs): LearningsFile {
  const byText = filterEntries(file, show);
  return show.on === undefined
    ? byText
    : {
        ...byText,
        entries: filterByTrigger(byText.entries, file.key, show.on),
      };
}

function renderRetired(file: LearningsFile, path: string): string {
  const entries = file.entries.filter(
    (entry) =>
      validateTitle(entry.title, { allowUrl: true }).ok &&
      validateBody(entry.body, { allowUrl: true }).ok,
  );
  const invalid = file.entries.length - entries.length;
  const lines = [`## 引退済み 全文: ${path}`];
  let bytes = 0;
  let omitted = 0;
  for (const [position, entry] of entries.entries()) {
    const retiredAt =
      entry.extra.find(([key]) => key === "retired")?.[1] ?? "不明";
    const by = entry.extra.find(([key]) => key === "by")?.[1] ?? "不明";
    const line = `- [${controlFree(entry.id)}] ${controlFree(entry.title)}: ${controlFree(entry.body)}（引退: ${controlFree(retiredAt)}、by: ${controlFree(by)}）`;
    const lineBytes = Buffer.byteLength(line) + 1;
    if (bytes + lineBytes > SECTION_BUDGET_BYTES) {
      omitted = entries.length - position;
      break;
    }
    bytes += lineBytes;
    lines.push(line);
  }
  if (omitted > 0)
    lines.push(
      `…（${omitted} 件省略。agent-learnings show --grep=<語> で探せる）`,
    );
  if (invalid > 0)
    lines.push(`（検査に通らない ${invalid} 件を表示しなかった）`);
  return lines.length === 1 ? "" : lines.join("\n");
}

// 上限を超えて追い出した学び。読み込みの口（store の readArchive）を通し、本文つきで出す。
// 場面の絞り込み以外の注入の仕組み（開始時の件数・修正案の行）には載らず、reads にも数えない
function runShowArchived(
  store: string,
  repoKey: string,
  show: ShowArgs,
  now: Date,
): RunLearningsCliResult {
  const repoRead = readArchive(store, repoKey);
  const commonRead = readArchive(store, COMMON_KEY);
  const repoPath = archiveFilePath(store, repoKey);
  const commonPath = archiveFilePath(store, COMMON_KEY);
  const unreadable = [
    ...(repoRead.ok ? [] : [repoPath]),
    ...(commonRead.ok ? [] : [commonPath]),
  ];
  if (unreadable.length > 0)
    return showOutput(
      show,
      done(0, "", `archive を読めなかった（${unreadable.join(" / ")}）\n`),
      [
        localShowMemory(show, "repo", repoRead, null, 0),
        localShowMemory(show, "common", commonRead, null, 0),
      ],
    );
  const total =
    (repoRead.ok ? repoRead.value.entries.length : 0) +
    (commonRead.ok ? commonRead.value.entries.length : 0);
  if (total === 0)
    return showOutput(show, done(0, "", "archive はまだない\n"), [
      localShowMemory(show, "repo", repoRead, null, 0),
      localShowMemory(show, "common", commonRead, null, 0),
    ]);
  const repoAll = repoRead.ok ? repoRead.value : emptyFile(repoKey);
  const commonAll = commonRead.ok ? commonRead.value : emptyFile(COMMON_KEY);
  const repo = filterShow(activeEntries(repoAll, now), show);
  const common = filterShow(activeEntries(commonAll, now), show);
  const rendered = renderLearningsDetailed({
    now,
    repo,
    common,
    repoPath,
    commonPath,
    archived: true,
    omittedHint: FILTERED_OMITTED_HINT,
  });
  const marks = expiredMarksFor(
    [...expiredEntries(repoAll, now), ...expiredEntries(commonAll, now)],
    show,
  );
  const parts = [
    rendered !== null && rendered.shown.length > 0 ? rendered.text : "",
    ...(marks.length > 0
      ? [[EXPIRED_HEADING, ...renderExpiredMarks(marks)].join("\n")]
      : []),
  ].filter((part) => part !== "");
  const results = [
    localShowMemory(
      show,
      "repo",
      repoRead,
      repo,
      rendered?.shown.filter((item) => item.fileKey === repoKey).length ?? 0,
    ),
    localShowMemory(
      show,
      "common",
      commonRead,
      common,
      rendered?.shown.filter((item) => item.fileKey === COMMON_KEY).length ?? 0,
    ),
  ];
  return showOutput(
    show,
    parts.length === 0
      ? done(0, "", "一致する学びがない（show --archived）\n")
      : done(0, `${parts.join("\n")}\n`),
    results,
  );
}

// 期限切れの学びは見出しも本文も照合に使わない。--id で名指しされたもの、または絞り込みの無い
// 一覧のときだけ、id・期限の印を出す
function expiredMarksFor(
  expired: readonly LearningEntry[],
  show: ShowArgs,
): LearningEntry[] {
  if (show.ids.length > 0)
    return expired.filter((entry) => show.ids.includes(entry.id));
  return show.greps.length === 0 && show.on === undefined ? [...expired] : [];
}

const effectiveLocal = (entry: LearningEntry): EffectiveLocalEntry => ({
  id: entry.id,
  title: entry.title,
  body: entry.body,
  seen: entry.seen,
  updated: entry.updated,
  repos: entry.repos,
  on: getExtra(entry, "on") ?? null,
  src: getExtra(entry, "src") ?? null,
  why: getExtra(entry, "why") ?? null,
});

const sharedLearning = (item: EffectiveViewEntry): LearningEntry => ({
  id: item.entry.id,
  title: item.entry.title,
  body: item.entry.body,
  seen: item.entry.seen,
  updated: item.entry.updated,
  repos: [...item.entry.repos],
  extra: (["on", "src", "why"] as const).flatMap((key) => {
    const value = item.entry[key];
    return value === null ? [] : [[key, value] as [string, string]];
  }),
});

function showView(
  deps: RunLearningsCliDeps,
  show: ShowArgs,
  repoKey: string,
  reads?: {
    repo: ReturnType<typeof readLearnings>;
    common: ReturnType<typeof readLearnings>;
  },
): EffectiveView {
  const store = defaultStoreDir(deps.home);
  const read = (key: string): readonly EffectiveLocalEntry[] | null => {
    const file =
      reads === undefined
        ? readLearnings(store, key)
        : key === COMMON_KEY
          ? reads.common
          : reads.repo;
    return file.ok ? file.value.entries.map(effectiveLocal) : null;
  };
  const view = loadEffectiveLearnings({
    home: deps.home,
    cwd: show.cwd ?? deps.cwd,
    repoKey,
    machineId: readStoredMachineId(store),
    runGit: deps.runGit,
    readLocalRepo: () => read(repoKey),
    readLocalCommon: () => read(COMMON_KEY),
  });
  if (!view.sharedApplied || view.route.kind !== "routed") return view;
  const cache = readCachedGeneration({
    home: deps.home,
    destinationId: view.route.destination.id,
    policyHash: view.route.destination.policyHash,
  });
  if (!cache.ok) return view;
  const refs = new Map(view.refs);
  for (const alias of cache.generation.catalog.state.aliases) {
    const canonical = resolveCatalogAlias(
      cache.generation.catalog.state.aliases,
      alias.aliasId,
    );
    const ref = canonical === null ? undefined : refs.get(canonical);
    if (ref !== undefined) refs.set(alias.aliasId, ref);
  }
  return { ...view, refs };
}

function sharedMatches(
  item: EffectiveViewEntry,
  show: ShowArgs,
  view: EffectiveView,
  repoKey: string,
): boolean {
  if (
    show.ids.length > 0 &&
    !show.ids.some((id) => {
      const ref = parseEntryReference(id);
      if (ref === null) return id === item.entry.id;
      const resolved = view.refs.get(ref.id);
      return (
        ref.destinationId === item.reference?.destinationId &&
        (resolved?.id ?? ref.id) === item.entry.id
      );
    })
  )
    return false;
  const haystack =
    `${item.entry.title} ${item.entry.body} ${item.entry.id}`.toLowerCase();
  if (!show.greps.every((word) => haystack.includes(word))) return false;
  return (
    show.on === undefined ||
    filterByTrigger([sharedLearning(item)], repoKey, show.on).length > 0
  );
}

function renderSharedEntries(entries: readonly EffectiveViewEntry[]): {
  text: string;
  shown: readonly EffectiveViewEntry[];
} {
  const lines: string[] = [];
  const shown: EffectiveViewEntry[] = [];
  let bytes = 0;
  for (const item of entries) {
    const reference =
      item.reference === null
        ? item.entry.id
        : formatEntryReference(item.reference);
    const block = `- [${reference}] ${item.source === "shared-pending" ? "提案中" : `rev ${item.revision ?? "?"}`}: ${controlFree(item.entry.title)}\n${item.entry.body
      .split("\n")
      .filter(Boolean)
      .map((line) => `  ${controlFree(line)}`)
      .join("\n")}`;
    const size = Buffer.byteLength(block) + 1;
    if (bytes + size > SECTION_BUDGET_BYTES) {
      lines.push(
        `…（${entries.length - shown.length} 件省略。show --grep=<語> で探せる）`,
      );
      break;
    }
    bytes += size;
    lines.push(block);
    shown.push(item);
  }
  return { text: lines.join("\n"), shown };
}

function runShowShared(
  deps: RunLearningsCliDeps,
  show: ShowArgs,
): RunLearningsCliResult {
  const configured = loadCollectionConfig({
    home: deps.home,
    io: nodeConfigIo(),
  });
  if (
    !configured.ok ||
    !configured.config.destinations.some(
      (destination) =>
        destination.id === show.destination &&
        destination.learningsRepo !== null,
    )
  )
    return fail("宛先が設定にない");
  let gitFailed = false;
  const repoKey = resolveRepoKey(show.cwd ?? deps.cwd, (args, cwd) => {
    const r = deps.runGit(args, cwd);
    if (!r.ok) gitFailed = true;
    return r;
  });
  if (repoKey === null)
    return showOutput(
      show,
      done(0, "", "repo を解決できないので共有を表示しない\n"),
      [showMemory(show, "repo", gitFailed ? "git-failed" : "unknown-scope")],
    );
  const view = showView(deps, show, repoKey);
  if (
    view.route.kind !== "routed" ||
    view.route.destination.id !== show.destination
  )
    return showOutput(
      show,
      done(
        0,
        "",
        "現在の source から許可された宛先ではないので共有を表示しない\n",
      ),
      [],
    );
  const entries = [...view.repo, ...view.common].filter(
    (item) =>
      item.reference !== null && sharedMatches(item, show, view, repoKey),
  );
  const rendered = renderSharedEntries(entries);
  return showOutput(
    show,
    rendered.text === ""
      ? done(0, "", `一致する共有の学びがない（共有 ${view.shared}）\n`)
      : done(
          0,
          `## 共有の学び（宛先 ${show.destination}）\n${rendered.text}\n`,
        ),
    sharedShowMemory(show, view, entries.length, rendered.shown.length),
  );
}

const emptyFile = (key: string): LearningsFile => ({
  format: 1,
  key,
  readOnly: false,
  entries: [],
});

function runShow(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): RunLearningsCliResult {
  // 引数の誤りは try の外で exit 1 にする。中に置くと catch が exit 0 にして、
  // --grep を知らない古い CLI の「空の出力」と見分けがつかなくなる
  const parsed = parseShowArgs(args);
  if (!parsed.ok) return fail(`${parsed.message}\n${USAGE}`);
  const show = parsed.value;
  // 共有は有効ビュー（cache）から読み、ローカル store へは書かない（読取ログも足さない）
  if (show.destination !== undefined) return runShowShared(deps, show);
  const filtered =
    show.greps.length > 0 || show.ids.length > 0 || show.on !== undefined;
  // reads は「開始時に show したか」の指標。開始時と同じ全件（または session の絞り込み）だけ数える
  const countsAsRead =
    !show.retired &&
    !show.archived &&
    !show.expired &&
    show.greps.length === 0 &&
    show.ids.length === 0 &&
    (show.on === undefined || show.on.kind === "session");
  let resolved = false;
  try {
    const store = defaultStoreDir(deps.home);
    if (!storeExists(store) && show.retired) return done(0);
    if (show.retired) {
      const retiredPath = join(store, "retired.md");
      const retiredRead = readLearnings(store, "retired");
      if (!retiredRead.ok)
        return done(0, "", `学びファイルを読めなかった（${retiredPath}）\n`);
      // 期限切れの引退済みも本文を出さない。絞り込みの無い一覧のときだけ id・期限を出す
      const retiredLive = activeEntries(retiredRead.value, deps.now);
      const retired =
        show.greps.length > 0 ? filterEntries(retiredLive, show) : retiredLive;
      const retiredMarks = expiredMarksFor(
        expiredEntries(retiredRead.value, deps.now),
        show,
      );
      const rendered = [
        renderRetired(retired, retiredPath),
        ...(retiredMarks.length > 0
          ? [[EXPIRED_HEADING, ...renderExpiredMarks(retiredMarks)].join("\n")]
          : []),
      ]
        .filter((part) => part !== "")
        .join("\n");
      return rendered === ""
        ? done(
            0,
            "",
            retiredRead.value.entries.length > 0
              ? "一致する学びがない（show --retired の項目）\n"
              : "",
          )
        : done(0, `${rendered}\n`);
    }
    let gitFailed = false;
    const repoKey = resolveRepoKey(show.cwd ?? deps.cwd, (args, cwd) => {
      const r = deps.runGit(args, cwd);
      if (!r.ok) gitFailed = true;
      return r;
    });
    if (repoKey === null)
      return showOutput(show, done(0), [
        showMemory(
          show,
          "repo",
          !gitFailed
            ? "unknown-scope"
            : show.withStatus && !storeExists(store)
              ? "no-clone"
              : "git-failed",
        ),
      ]);
    resolved = true;

    if (show.archived) {
      if (!storeExists(store))
        return showOutput(show, done(0), [
          showMemory(show, "repo", "no-clone"),
          showMemory(show, "common", "no-clone"),
        ]);
      return runShowArchived(store, repoKey, show, deps.now);
    }

    const repoRead = readLearnings(store, repoKey);
    const commonRead = readLearnings(store, COMMON_KEY);
    const repoPath = repoFilePath(store, repoKey);
    const commonPath = commonFilePath(store);
    const view = showView(deps, show, repoKey, {
      repo: repoRead,
      common: commonRead,
    });
    for (const id of show.ids) {
      const reference = parseEntryReference(id);
      if (reference === null && view.ambiguousIds.includes(id))
        return fail("同じ ID が複数あるので宛先つきの ID を指定する");
      if (
        reference !== null &&
        (view.route.kind !== "routed" ||
          reference.destinationId !== view.route.destination.id)
      )
        return fail("現在の source の宛先と ID の宛先が違う");
    }
    const automatic = countsAsRead;
    const visible = (
      items: readonly EffectiveViewEntry[],
    ): readonly EffectiveViewEntry[] =>
      automatic
        ? items.filter((item) => !view.ambiguousIds.includes(item.entry.id))
        : items;
    const repoItems = visible(view.repo);
    const commonItems = visible(view.common);
    const sharedItems = [...repoItems, ...commonItems].filter(
      (item) => item.reference !== null,
    );
    const sharedShown = sharedItems.filter((item) =>
      sharedMatches(item, show, view, repoKey),
    );
    const renderedShared = renderSharedEntries(sharedShown);
    const localFile = (
      file: LearningsFile,
      items: readonly EffectiveViewEntry[],
    ): LearningsFile => ({
      ...file,
      entries: file.entries.filter((entry) =>
        items.some(
          (item) => item.source === "local" && item.entry.id === entry.id,
        ),
      ),
    });
    const effectiveRepo = repoRead.ok
      ? activeEntries(localFile(repoRead.value, repoItems), deps.now)
      : null;
    const effectiveCommon = commonRead.ok
      ? activeEntries(localFile(commonRead.value, commonItems), deps.now)
      : null;
    const expiredAll = [
      ...(repoRead.ok
        ? expiredEntries(localFile(repoRead.value, repoItems), deps.now)
        : []),
      ...(commonRead.ok
        ? expiredEntries(localFile(commonRead.value, commonItems), deps.now)
        : []),
    ];
    if (show.expired) {
      return showOutput(
        show,
        expiredAll.length === 0
          ? done(0, "", "期限切れの学びはない\n")
          : done(
              0,
              `${[EXPIRED_HEADING, ...renderExpiredMarks(expiredAll)].join("\n")}\n`,
            ),
        [
          repoRead.ok &&
          expiredEntries(localFile(repoRead.value, repoItems), deps.now)
            .length > 0
            ? showMemory(show, "repo", "ok")
            : localShowMemory(show, "repo", repoRead, null, 0),
          commonRead.ok &&
          expiredEntries(localFile(commonRead.value, commonItems), deps.now)
            .length > 0
            ? showMemory(show, "common", "ok")
            : localShowMemory(show, "common", commonRead, null, 0),
        ],
      );
    }
    const idMarks =
      show.ids.length > 0 ? expiredMarksFor(expiredAll, show) : [];
    const countLine =
      show.ids.length === 0 && expiredAll.length > 0
        ? expiredCountLine(expiredAll.length)
        : null;
    const repo =
      effectiveRepo === null
        ? null
        : filtered
          ? filterShow(effectiveRepo, show)
          : effectiveRepo;
    const common =
      effectiveCommon === null
        ? null
        : filtered
          ? filterShow(effectiveCommon, show)
          : effectiveCommon;
    const noStore = show.withStatus && !storeExists(store);
    const localResults = (
      rendered: ReturnType<typeof renderLearningsDetailed>,
    ): MemoryResult[] => [
      noStore && repoRead.ok && !repoRead.value.entries.length
        ? showMemory(show, "repo", "no-clone")
        : localShowMemory(
            show,
            "repo",
            repoRead,
            repo,
            rendered?.shown.filter((item) => item.fileKey === repoKey).length ??
              0,
            repoRead.ok &&
              filterShow(activeEntries(repoRead.value, deps.now), show).entries
                .length > (repo?.entries.length ?? 0),
          ),
      noStore && commonRead.ok && !commonRead.value.entries.length
        ? showMemory(show, "common", "no-clone")
        : localShowMemory(
            show,
            "common",
            commonRead,
            common,
            rendered?.shown.filter((item) => item.fileKey === COMMON_KEY)
              .length ?? 0,
            commonRead.ok &&
              filterShow(activeEntries(commonRead.value, deps.now), show)
                .entries.length > (common?.entries.length ?? 0),
          ),
      ...sharedShowMemory(
        show,
        view,
        sharedShown.length,
        renderedShared.shown.length,
      ),
    ];
    let proposalRecords: ReturnType<typeof openVotes>["proposals"] = [];
    const commonProposalCounts = new Map<string, number>();
    if (
      commonRead.ok &&
      (show.on === undefined || show.on.kind === "session")
    ) {
      const ledger = readLedger(store);
      if (ledger.ok) {
        proposalRecords = openVotes({
          records: ledger.records,
          common: commonRead.value.entries,
          now: deps.now.toISOString(),
        }).proposals;
        for (const proposal of proposalRecords)
          commonProposalCounts.set(
            proposal.target,
            (commonProposalCounts.get(proposal.target) ?? 0) + 1,
          );
      }
    }
    // 開始時の絞り（--on=session だけ）で外れた、場面だけを持つ学びの件数。
    // 開始時の注入（claude/session-context.ts）と同じく、件数だけを 1 行で知らせる
    const sessionOnly =
      show.on?.kind === "session" &&
      show.greps.length === 0 &&
      show.ids.length === 0;
    const sceneOnlyCount = sessionOnly
      ? (repoRead.ok && repo !== null
          ? (effectiveRepo?.entries.length ?? 0) - repo.entries.length
          : 0) +
        (commonRead.ok && common !== null
          ? (effectiveCommon?.entries.length ?? 0) - common.entries.length
          : 0)
      : 0;

    const recordRead = (): void => {
      if (!countsAsRead) return;
      const paths = storePaths(store);
      const reader = readerOf(deps, show.reader);
      // 記録は学びの件数にかかわらず行う。Codex は .state/codex の中にしか書けない
      appendReadLog(reader === "codex" ? paths.codexReadsLog : paths.readsLog, {
        at: deps.now,
        reader,
        repoKey,
      });
    };

    if (filtered) {
      const matched =
        (repo?.entries.length ?? 0) +
        (common?.entries.length ?? 0) +
        sharedShown.length;
      if (
        matched === 0 &&
        sceneOnlyCount === 0 &&
        idMarks.length === 0 &&
        countLine === null
      ) {
        recordRead();
        const unreadable = [
          ...(repoRead.ok ? [] : [repoPath]),
          ...(commonRead.ok ? [] : [commonPath]),
        ];
        return showOutput(
          show,
          done(
            0,
            "",
            unreadable.length > 0
              ? `学びファイルを読めなかった（${unreadable.join(" / ")}）\n`
              : `一致する学びがない（全文: ${repoPath} / ${commonPath}）\n`,
          ),
          localResults(null),
        );
      }
    }
    const rendered = renderLearningsDetailed({
      now: deps.now,
      repo,
      common,
      repoPath,
      commonPath,
      ...(commonProposalCounts.size > 0 ? { commonProposalCounts } : {}),
      ...(filtered ? { omittedHint: FILTERED_OMITTED_HINT } : {}),
      ...(sceneOnlyCount > 0 ? { sceneOnlyCount } : {}),
    });

    const proposalDetails =
      show.ids.length > 0 && rendered !== null
        ? proposalRecords.filter((proposal) =>
            rendered.shown.some(
              (item) =>
                item.fileKey === COMMON_KEY && item.id === proposal.target,
            ),
          )
        : [];
    const details = proposalDetails.flatMap((proposal) => [
      `- [${proposal.id}] ${controlFree(proposal.title)}: ${controlFree(proposal.body)}`,
      `  事実: ${controlFree(proposal.fact)}`,
      `  開いた票: ${proposal.votes}/2`,
    ]);

    // --grep・--id と session 以外の --on は数えない。検索の回数で増えると
    // AGENTS.md が守られているかを判断できなくなる
    recordRead();
    if (countsAsRead && readerOf(deps, show.reader) === "codex") {
      // 指標は best effort。信頼済み hook と同じログだけを使い、sandbox から
      // 注入の受理証拠を書き足せる別経路は作らない。session は feedback 対象外。
      recordInjections(store, {
        at: deps.now,
        repoKey,
        reader: "codex",
        kind: "session",
        items: renderedShared.shown.flatMap((item) =>
          item.reference === null
            ? []
            : [
                {
                  id: item.entry.id,
                  ref: formatEntryReference(item.reference),
                  trigger: "session",
                },
              ],
        ),
      });
    }
    const sharedSection =
      renderedShared.text === ""
        ? ""
        : `\n共有の学び（有効ビュー）\n${renderedShared.text}\n`;

    const text = [
      rendered === null
        ? ""
        : `${rendered.text}${details.length > 0 ? `\n\n修正案\n${details.join("\n")}` : ""}`,
      sharedSection,
      idMarks.length > 0
        ? [EXPIRED_HEADING, ...renderExpiredMarks(idMarks)].join("\n")
        : "",
      countLine ?? "",
    ].filter((part) => part !== "");
    return showOutput(
      show,
      done(0, text.length === 0 ? "" : `${text.join("\n")}\n`),
      localResults(rendered),
    );
  } catch (error) {
    return showOutput(
      show,
      done(0, "", `agent-learnings show failed: ${errorMessage(error)}\n`),
      resolved
        ? [
            showMemory(show, "repo", "store-unreadable"),
            showMemory(show, "common", "store-unreadable"),
          ]
        : [showMemory(show, "repo", "unknown-scope")],
    );
  }
}

const PROPOSAL_ID_PATTERN = /^P-[0-9a-f]{12}$/;
const REVISION_FALLBACK = "0000000000000000";

function voteRejectionHint(reason: string): string | null {
  const hints: Partial<Record<RejectionReason, string>> = {
    "human-uses-retire": "人は agent-learnings retire・adopt を使う",
    "no-session": "セッション id が分からない環境では票を出せない",
    "not-common": "repo の学びは agent-learnings remove <id> で消す",
    retired: "引退済み",
    "closed-proposal": "提案は閉じた。必要なら出し直す",
    expired: "提案は閉じた。必要なら出し直す",
    "stale-rev":
      "対象の本文が変わった。agent-learnings show --id <id> で見て出し直す",
    "duplicate-session": "このセッションは既に票を出した",
    "one-proposal-per-session": "このセッションは既に提案を出した",
    "proposal-cap": "開ける提案は 3 件まで",
  };
  if (
    reason === "ledger-full" ||
    reason === "ledger-inconsistent" ||
    reason === "read-failed"
  )
    return "人に agent-learnings status を確認してもらう";
  return hints[reason as RejectionReason] ?? null;
}

function voteRejection(reason: string): RunLearningsCliResult {
  const hint = voteRejectionHint(reason);
  return fail(
    hint === null ? `受け付けられなかった: ${reason}` : `${reason}: ${hint}`,
  );
}

function runVotingCommand(
  operation: "vote" | "propose",
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        fact: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    return Promise.resolve(fail(`${operation} の引数が不正`));
  }
  const { values, positionals } = parsed;
  const target = positionals[0];
  const targetIsValid =
    target !== undefined &&
    (operation === "vote"
      ? ID_PATTERN.test(target) || PROPOSAL_ID_PATTERN.test(target)
      : ID_PATTERN.test(target));
  if (
    positionals.length !== 1 ||
    !targetIsValid ||
    values.fact === undefined ||
    (operation === "propose" &&
      (values.title === undefined || values.body === undefined)) ||
    (operation === "vote" &&
      (values.title !== undefined || values.body !== undefined))
  )
    return Promise.resolve(
      fail(
        operation === "vote"
          ? "vote <L-id|P-id> --fact=<事実>"
          : "propose <L-id> --title=<見出し> --body=<本文> --fact=<事実>",
      ),
    );

  if (isHumanCaller(deps))
    return Promise.resolve(voteRejection("human-uses-retire"));
  if (deps.workerEnv === true)
    return Promise.resolve(
      fail("worker session から vote・propose はできない"),
    );
  const reader = deps.voteReader;
  if (reader !== "claude" && reader !== "codex")
    return Promise.resolve(voteRejection("no-session"));

  const store = defaultStoreDir(deps.home);
  const extraRedact = loadRedactList(
    join(deps.home, ".claude/insight-distill-redact.txt"),
  );
  const prepared = prepareVotingInput(
    {
      operation,
      target,
      session: deps.sessionId,
      fact: values.fact,
      title: values.title,
      body: values.body,
    },
    extraRedact,
  );
  if (!prepared.ok && prepared.reason === "no-session")
    return Promise.resolve(voteRejection(prepared.reason));
  if (!storeExists(store)) return Promise.resolve(fail("store が未初期化"));
  if (!prepared.ok) return Promise.resolve(fail(prepared.reason));
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  const { fact, title, body, session } = prepared.value;

  return withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation, reconcileAgain, applied, commit }) => {
      if (!reconciliation.ok && reconciliation.reason === "read-failed")
        return voteRejection("read-failed");
      const ledger = readLedger(store);
      if (!ledger.ok) return voteRejection("read-failed");
      const common = readLearnings(store, COMMON_KEY);
      const retired = readLearnings(store, "retired");
      if (!common.ok || !retired.ok) return voteRejection("read-failed");
      const proposal =
        operation === "vote" && PROPOSAL_ID_PATTERN.test(target)
          ? ledger.records.find(
              (record): record is Extract<LedgerRecord, { kind: "propose" }> =>
                record.kind === "propose" && record.id === target,
            )
          : undefined;
      const learningId = proposal?.target ?? target;
      const entry =
        common.value.entries.find((item) => item.id === learningId) ??
        retired.value.entries.find((item) => item.id === learningId);
      const rev = entry ? revisionOf(entry) : REVISION_FALLBACK;
      const record: Extract<LedgerRecord, { kind: "vote" | "propose" }> =
        operation === "vote"
          ? {
              v: 1,
              kind: "vote",
              target: target as `L-${string}` | `P-${string}`,
              rev,
              fact,
              session,
              reader,
              repoKey,
              at: deps.now.toISOString(),
            }
          : {
              v: 1,
              kind: "propose",
              id: `P-${randomBytes(6).toString("hex")}`,
              target: target as `L-${string}`,
              rev,
              title: title ?? "",
              body: body ?? "",
              fact,
              session,
              reader,
              repoKey,
              at: deps.now.toISOString(),
            };
      const submit = deps.submitVoteFn ?? submitVoteRecord;
      const submitted = submit({
        store,
        record,
        now: deps.now.toISOString(),
      });
      if (!submitted.ok) return voteRejection(submitted.reason);

      const recorded = readLedger(store);
      const currentCommon = readLearnings(store, COMMON_KEY);
      const count =
        recorded.ok && currentCommon.ok
          ? (openVotes({
              records: recorded.records,
              common: currentCommon.value.entries,
              now: deps.now.toISOString(),
            }).counts.get(
              record.kind === "propose" ? record.id : record.target,
            ) ?? 0)
          : 0;
      const targetLabel = record.kind === "propose" ? record.id : record.target;
      const reconciled = reconcileAgain();
      const subject =
        record.kind === "propose"
          ? `learnings: propose ${record.id} ${record.target} (${repoKey ?? "outside repo"})`
          : `learnings: vote ${record.target} (${repoKey ?? "outside repo"})`;
      const committed = commit(
        commitMessage(
          subject,
          [`fact (${session}): ${fact}`],
          [],
          undefined,
          applied(),
        ),
      );
      if (!committed.ok)
        return done(
          3,
          "",
          `票は記録したが commit に失敗した: ${committed.reason}（次の commit で拾われる）\n`,
        );
      const appliedLines = reconciled.applied.map(
        (change) =>
          `適用した: ${change.action === "retire" ? "引退" : "置き換え"} ${change.target}（戻すなら agent-learnings restore ${change.target}、人だけ）`,
      );
      return done(
        0,
        [
          `受け付けた: ${targetLabel}（開いた票 ${count}/2）`,
          ...appliedLines,
        ].join("\n") + "\n",
      );
    },
  ).then((locked) => {
    if (locked.ok) return locked.value;
    if (locked.reason === "timeout")
      return fail("store の lock を取れなかった", 2);
    if (reader !== "codex") return voteRejection("read-failed");
    const ledger = readLedger(store);
    const common = readLearnings(store, COMMON_KEY);
    const retired = readLearnings(store, "retired");
    if (!ledger.ok || !common.ok || !retired.ok)
      return voteRejection("read-failed");
    const learningId = target.startsWith("P-")
      ? ledger.records.find(
          (r): r is Extract<LedgerRecord, { kind: "propose" }> =>
            r.kind === "propose" && r.id === target,
        )?.target
      : target;
    const entry = common.value.entries.find((r) => r.id === learningId);
    if (!entry || retired.value.entries.some((r) => r.id === learningId))
      return voteRejection("not-common");
    const base = { repoKey, rev: revisionOf(entry), session, fact, reader };
    const requestId = writeInboxRequest(
      store,
      prepared.value.operation === "vote"
        ? { ...base, op: "vote", target: prepared.value.target }
        : {
            ...base,
            op: "propose",
            target: prepared.value.target,
            title: prepared.value.title,
            body: prepared.value.body,
          },
      deps.now,
    );
    return done(
      0,
      `${requestId}\n`,
      "依頼として受け付けた。票として数えるかは取り込むときに決まる\n",
    );
  });
}

function runPath(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): RunLearningsCliResult {
  const { values } = parseArgs({
    args: [...args],
    options: { common: { type: "boolean" } },
    strict: true,
  });
  const store = defaultStoreDir(deps.home);
  if (values.common) return done(0, `${commonFilePath(store)}\n`);
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  if (repoKey === null) return fail("git リポジトリの中で実行する");
  return done(0, `${repoFilePath(store, repoKey)}\n`);
}

function commitMessage(
  subject: string,
  evidence: readonly string[],
  evictedIds: readonly string[],
  // 付け替えと add は誰の操作かを残す（環境からの推定）。worker と inbox は題で分かる
  actor?: Actor,
  reconciled: readonly AppliedChange[] = [],
): string {
  const lines = [
    ...evidence,
    ...evictedIds.map((id) => `evict ${id}: over the entry cap`),
    ...reconciled.flatMap((change) => [
      `apply ${change.id} ${change.action} ${change.target} by ${change.by}`,
      ...change.evidence.map(
        (item) => `  fact (${item.session}): ${item.fact}`,
      ),
    ]),
    ...(actor === undefined ? [] : [`actor: ${actor}`]),
  ];
  return lines.length === 0 ? subject : `${subject}\n\n${lines.join("\n")}`;
}

// updated に書く秒までの UTC 時刻（引数名は today のまま。日付だけを意味しない）
const todayOf = (now: Date): string => timestampOf(now);

type ReconciledStoreContext = {
  reconciliation: ReconcileResult;
  reconcileAgain: () => ReconcileResult;
  applied: () => readonly AppliedChange[];
  commit: (message: string) => ReturnType<typeof commitStore>;
};

function reconciliationChanged(result: ReconcileResult): boolean {
  return (
    result.applied.length > 0 ||
    result.abandonedCount > 0 ||
    (!result.ok && result.reason === "write-failed")
  );
}

function reconciliationWarning(result: ReconcileResult): string {
  if (!result.ok && result.reason === "read-failed")
    return "[agent-learnings] 台帳を読めない。対処: agent-learnings status\n";
  if (!result.ok && result.reason === "write-failed")
    return "[agent-learnings] 台帳の照合で書き込みに失敗した。対処: agent-learnings status\n";
  return "";
}

async function withReconciledStoreLock(
  store: string,
  deps: RunLearningsCliDeps,
  work: (context: ReconciledStoreContext) => RunLearningsCliResult,
) {
  const extraRedact = loadRedactList(
    join(deps.home, ".claude/insight-distill-redact.txt"),
  );
  return await withStoreLock(
    storePaths(store).state,
    { waitMs: deps.lockWaitMs },
    (): RunLearningsCliResult => {
      applyInboxLocked(store, {
        today: todayOf(deps.now),
        now: deps.now,
        runGit: deps.runGit,
        extraRedact,
        home: deps.home,
      });
      const reconciliation = reconcileLedger({
        store,
        today: todayOf(deps.now),
        now: deps.now.toISOString(),
        newApplyId: () => `A-${randomBytes(6).toString("hex")}`,
      });
      let commitAttempted = false;
      let changed = reconciliationChanged(reconciliation);
      const applied = [...reconciliation.applied];
      const warnings = new Set<string>();
      const warning = reconciliationWarning(reconciliation);
      if (warning !== "") warnings.add(warning);
      const reconcileAgain = (): ReconcileResult => {
        const next = reconcileLedger({
          store,
          today: todayOf(deps.now),
          now: deps.now.toISOString(),
          newApplyId: () => `A-${randomBytes(6).toString("hex")}`,
        });
        applied.push(...next.applied);
        changed ||= reconciliationChanged(next);
        const nextWarning = reconciliationWarning(next);
        if (nextWarning !== "") warnings.add(nextWarning);
        return next;
      };
      const context: ReconciledStoreContext = {
        reconciliation,
        reconcileAgain,
        applied: () => applied,
        commit: (message) => {
          commitAttempted = true;
          return commitStore(store, message, deps.runGit);
        },
      };
      let result: RunLearningsCliResult | undefined;
      let workError: unknown;
      let workThrew = false;
      try {
        result = work(context);
      } catch (error) {
        workThrew = true;
        workError = error;
      }
      if (changed && !commitAttempted) {
        const committed = context.commit(
          commitMessage(
            "learnings: reconcile votes",
            [],
            [],
            undefined,
            applied,
          ),
        );
        if (!committed.ok) {
          const mainError = workThrew ? `${errorMessage(workError)}\n` : "";
          return done(
            3,
            result?.stdout ?? "",
            `${mainError}${result?.stderr ?? ""}照合結果は書いたが commit に失敗した: ${committed.reason}\n`,
          );
        }
      }
      if (workThrew) {
        const warningsText = [...warnings].join("");
        if (warningsText !== "")
          throw new Error(`${warningsText}${errorMessage(workError)}`);
        throw workError;
      }
      if (result === undefined)
        throw new Error("CLI command returned no result");
      const warningsText = [...warnings].join("");
      return warningsText === ""
        ? result
        : { ...result, stderr: `${warningsText}${result.stderr}` };
    },
  );
}

function inboxReader(deps: RunLearningsCliDeps): string {
  return deps.readerEnv === "claude" || deps.readerEnv === "codex"
    ? deps.readerEnv
    : "codex";
}

// 手動 add の出典。Claude Code のセッション id があればその先頭 8 桁（区間は持たない）、--why があればその文。
// どちらも無ければ出典なし。Codex の thread id は使わない
function manualSource(
  deps: RunLearningsCliDeps,
  why: string | undefined,
): OpsSource | undefined {
  const src =
    deps.voteReader === "claude" && typeof deps.sessionId === "string"
      ? makeSrc(deps.sessionId, null)
      : undefined;
  if (src === undefined && why === undefined) return undefined;
  return {
    ...(src === undefined ? {} : { src }),
    ...(why === undefined ? {} : { why }),
  };
}

async function runAdd(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      title: { type: "string" },
      body: { type: "string" },
      common: { type: "boolean" },
      on: { type: "string", multiple: true },
      why: { type: "string" },
      until: { type: "string" },
    },
    strict: true,
  });
  if (values.title === undefined || values.body === undefined)
    return fail(`--title と --body が要る\n${USAGE}`);
  const humanOnly = isHumanCaller(deps);
  let on: ValidatedTriggers | undefined;
  if (values.on !== undefined) {
    const parsedOn = parseTriggers(values.on);
    if (!parsedOn.ok) return fail(`--on が不正（${parsedOn.error}）`);
    on = parsedOn.value;
  }
  if (values.common && !humanOnly)
    return fail(
      `${HUMAN_ONLY_MESSAGE.trimEnd()} (${humanCallerFailures(deps).join(", ")})`,
    );

  const store = defaultStoreDir(deps.home);
  if (!storeExists(store))
    return fail("store がない。人が `agent-learnings init` を実行する");
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  if (!values.common && repoKey === null)
    return fail("git リポジトリの中で実行する（共通の学びは --common）");
  const fileKey = values.common ? COMMON_KEY : (repoKey ?? COMMON_KEY);
  const title = values.title;
  const body = values.body;

  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation, commit }) => {
      if (
        values.common &&
        !reconciliation.ok &&
        reconciliation.reason === "ledger-inconsistent"
      )
        return fail(
          "台帳の適用が途中で止まっている。agent-learnings status を確認する",
        );
      const extraRedact = loadRedactList(
        join(deps.home, ".claude/insight-distill-redact.txt"),
      );
      const file = readLearnings(store, fileKey);
      if (!file.ok) return fail(file.reason);
      const ops: LearningOp[] = [
        {
          op: "add",
          title,
          body,
          evidence: "manual add",
          ...(on === undefined ? {} : { on }),
          ...(values.until === undefined ? {} : { until: values.until }),
        },
      ];
      const applied = applyOps(file.value, ops, {
        today: todayOf(deps.now),
        now: deps.now,
        source: manualSource(deps, values.why),
        repoKey,
        newId: () => `L-${randomBytes(6).toString("hex")}`,
        rules: { allowUrl: humanOnly },
        extraRedact,
      });
      if (!applied.ok) return fail(applied.reason);
      const id = applied.value.addedIds[0] ?? "";
      // 本文と同じ commit に入れるため、書く前に journal を残す。
      const addedEntry = applied.value.file.entries.find(
        (entry) => entry.id === id,
      );
      const captured =
        fileKey === COMMON_KEY
          ? { ok: true as const, transactionIds: [] as readonly string[] }
          : captureRepoLearningsChange({
              store,
              home: deps.home,
              repoKey: fileKey,
              cwd: deps.cwd,
              runGit: deps.runGit,
              mutations: [
                ...(addedEntry === undefined
                  ? []
                  : [{ entry: addedEntry, operation: "add" as const }]),
                ...evictMutations(fileKey, applied.value.evictedEntries),
              ],
            });
      if (!captured.ok)
        return fail(`学びは書いていない（journal: ${captured.reason}）`);
      const written = writeLearningsWithArchive(
        store,
        applied.value.file,
        applied.value.evictedEntries,
      );
      if (!written.ok) {
        discardJournalTransactions(store, captured.transactionIds, deps.runGit);
        return fail(written.reason);
      }
      const committed = commit(
        commitMessage(
          `learnings: add ${id} (${fileKey})`,
          applied.value.evidence,
          applied.value.evictedIds,
          actorOf(deps),
          reconciliation.applied,
        ),
      );
      if (!committed.ok) {
        return done(
          3,
          `${id}\n`,
          `学びは書いたが commit に失敗した: ${committed.reason}\n`,
        );
      }
      return done(0, `${id}\n`);
    },
  );

  if (locked.ok) return locked.value;
  if (locked.reason === "timeout")
    return fail("store の lock を取れなかった", 2);
  // lock も作れない（Codex の sandbox など）: inbox に依頼を書き、Claude 側が次に取り込む
  if (values.common || repoKey === null)
    return fail("store に書き込めない（inbox は repo の学びだけを受け付ける）");
  // 取り込みは後になるので、不正な期限と過去日はここで断ち、依頼を作らない
  if (values.until !== undefined) {
    const untilCheck = checkUntilDate(values.until, deps.now);
    if (!untilCheck.ok)
      return fail(
        untilCheck.reason === "past"
          ? "until は今日以降の日付にする"
          : "until は YYYY-MM-DD の実在する日付にする",
      );
  }
  const requestId = writeInboxRequest(
    store,
    {
      op: "add",
      repoKey,
      title,
      body,
      reader: inboxReader(deps),
      ...(values.on === undefined ? {} : { on: values.on }),
      ...(values.until === undefined ? {} : { until: values.until }),
    },
    deps.now,
  );
  return done(
    0,
    `${requestId}\n`,
    "依頼として受け付けた。次の Claude のセッション開始時に反映される。出力は依頼 id（R-）で、学びの id（L-）ではない\n",
  );
}

type StoreFileSnapshot = { path: string; text: string | null };

type SnapshotResult =
  | { ok: true; files: StoreFileSnapshot[] }
  | { ok: false; reason: string };

/**
 * 変更前に控える。存在しなかったファイル（ENOENT）だけを null として扱い、
 * それ以外の読み取り失敗は「無かった」と見なさずに失敗する（fail closed）。
 */
function snapshotStoreFiles(paths: readonly string[]): SnapshotResult {
  const files: StoreFileSnapshot[] = [];
  for (const path of paths) {
    try {
      files.push({ path, text: readFileSync(path, "utf8") });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        files.push({ path, text: null });
        continue;
      }
      return { ok: false, reason: `${path}: ${code ?? "unreadable"}` };
    }
  }
  return { ok: true, files };
}

/** 控えた内容へ戻す。1 つでも戻せなければ失敗を返す（成功を偽らない）。 */
function restoreStoreFiles(
  snapshots: readonly StoreFileSnapshot[],
): { ok: true } | { ok: false; reason: string } {
  for (const snapshot of snapshots) {
    try {
      if (snapshot.text === null) {
        if (existsSync(snapshot.path)) unlinkSync(snapshot.path);
        continue;
      }
      writeFileSyncAtomic(snapshot.path, snapshot.text, 0o600);
    } catch (error) {
      return {
        ok: false,
        reason: `${snapshot.path}: ${(error as NodeJS.ErrnoException).code ?? "write-failed"}`,
      };
    }
  }
  return { ok: true };
}

type HumanChangeOperation = "retire" | "adopt" | "restore";
type HumanChangePreview = {
  target: `L-${string}`;
  proposal?: `P-${string}`;
  snapshot: ApplySnapshot;
};

function buildHumanChangePreview(
  operation: HumanChangeOperation,
  id: string,
  store: string,
  now: Date,
): { ok: true; value: HumanChangePreview } | { ok: false; reason: string } {
  const ledger = readLedger(store);
  const common = readLearnings(store, COMMON_KEY);
  const retired = readLearnings(store, "retired");
  if (!ledger.ok) return { ok: false, reason: "read-failed" };
  if (!common.ok || !retired.ok) return { ok: false, reason: "read-failed" };
  let target = id as `L-${string}`;
  let proposal: `P-${string}` | undefined;
  if (operation === "adopt") {
    const open = openVotes({
      records: ledger.records,
      common: common.value.entries,
      now: now.toISOString(),
    }).proposals.find((record) => record.id === id);
    if (!open) return { ok: false, reason: "proposal-not-open" };
    target = open.target;
    proposal = open.id;
  }
  const preview = previewChange({
    store,
    target,
    action: operation === "adopt" ? "replace" : operation,
    by: "human",
    today: todayOf(now),
    now: now.toISOString(),
    ...(proposal ? { proposal } : {}),
  });
  return preview.ok
    ? {
        ok: true,
        value: {
          target,
          ...(proposal ? { proposal } : {}),
          snapshot: preview.snapshot,
        },
      }
    : { ok: false, reason: preview.reason };
}

function humanChangeFailure(reason: string): string {
  if (reason === "read-failed")
    return "台帳を読めない。agent-learnings status を確認する";
  if (reason === "ledger-inconsistent")
    return "台帳の適用が途中で止まっている。agent-learnings status を確認する";
  if (reason === "proposal-not-open")
    return "proposal-not-open: 提案は閉じたか失効した";
  return reason;
}

/**
 * 上限で archive へ追い出した entry は remove（withdraw）ではなく evict として残す。
 * common の変更は配送用 journal に入れない（cwd から宛先を推定しない）。
 */
function evictMutations(
  repoKey: string,
  entries: readonly LearningEntry[],
): ShareEntryMutation[] {
  if (repoKey === COMMON_KEY || entries.length === 0) return [];
  return entries.map((entry) => ({
    entry,
    operation: "evict" as const,
    move: { fromRepoKey: repoKey, toRepoKey: "archive" },
  }));
}

function controlFree(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

function humanChangeFingerprint(preview: HumanChangePreview): string {
  const { snapshot } = preview;
  return JSON.stringify([
    preview.target,
    preview.proposal ?? null,
    snapshot.before?.title ?? null,
    snapshot.before?.body ?? null,
    snapshot.after?.title ?? null,
    snapshot.after?.body ?? null,
  ]);
}

function humanChangePrompt(
  operation: HumanChangeOperation,
  preview: HumanChangePreview,
): string {
  const before = preview.snapshot.before;
  const after = preview.snapshot.after;
  const lines =
    operation === "retire"
      ? [
          "次の common の学びを引退する:",
          `  ${controlFree(before?.title ?? "")}`,
          `  ${controlFree(before?.body ?? "")}`,
        ]
      : operation === "adopt"
        ? [
            "次の修正案を採用する:",
            `  現在: ${controlFree(before?.title ?? "")}`,
            `  ${controlFree(before?.body ?? "")}`,
            `  採用: ${controlFree(after?.title ?? "")}`,
            `  ${controlFree(after?.body ?? "")}`,
          ]
        : [
            "次の学びを戻す:",
            `  ${controlFree(after?.title ?? "")}`,
            `  ${controlFree(after?.body ?? "")}`,
          ];
  lines.push("実行する場合は y を入力する [y/N]: ");
  return lines.join("\n");
}

async function runHumanChange(
  operation: HumanChangeOperation,
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  const validId =
    id !== undefined &&
    (operation === "adopt"
      ? PROPOSAL_ID_PATTERN.test(id)
      : ID_PATTERN.test(id));
  if (positionals.length !== 1 || !validId)
    return fail(operation === "adopt" ? "adopt <P-id>" : `${operation} <L-id>`);
  if (!isHumanCaller(deps))
    return fail(
      `この操作は人が端末から実行する。エージェントからは実行できない (${humanCallerFailures(deps).join(", ")})`,
    );

  const store = defaultStoreDir(deps.home);
  if (!storeExists(store)) return fail("store が未初期化");
  const previewValue: { value: HumanChangePreview | null } = { value: null };
  const previewLock = await withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation }) => {
      if (!reconciliation.ok)
        return fail(humanChangeFailure(reconciliation.reason));
      const preview = buildHumanChangePreview(operation, id, store, deps.now);
      if (!preview.ok) return fail(humanChangeFailure(preview.reason));
      previewValue.value = preview.value;
      return done(0);
    },
  );
  if (!previewLock.ok) return fail("store の lock を取れなかった", 2);
  if (previewLock.value.exitCode !== 0) return previewLock.value;
  const confirmed = previewValue.value;
  if (!confirmed) return fail("対象を確認できなかった");
  if (!(await deps.confirm(humanChangePrompt(operation, confirmed))))
    return fail("変更しなかった");

  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation, applied, commit }) => {
      if (!reconciliation.ok)
        return fail(humanChangeFailure(reconciliation.reason));
      const current = buildHumanChangePreview(operation, id, store, deps.now);
      if (!current.ok) return fail(humanChangeFailure(current.reason));
      if (
        humanChangeFingerprint(current.value) !==
        humanChangeFingerprint(confirmed)
      )
        return fail("確認の後に変わった。やり直す");
      // 本文と台帳を変える前に journal の健全性を確かめる。人の変更は common/retired
      // だけを変え、その repo の本文は変えない（配送用の mutation は 0 件）。journal を
      // 残せない store では 1 バイトも変えない。
      const journalRepoKey = resolveRepoKey(deps.cwd, deps.runGit);
      if (journalRepoKey !== null) {
        const ready = captureRepoLearningsChange({
          store,
          home: deps.home,
          repoKey: journalRepoKey,
          cwd: deps.cwd,
          runGit: deps.runGit,
          mutations: [],
        });
        if (!ready.ok)
          return fail(`変更していない（journal: ${ready.reason}）`);
      }
      // applyChange は common.md・retired.md・台帳（votes.jsonl）を書く。途中で失敗しても
      // 完全な元の状態へ戻せるよう、この 3 つだけを控える（repo の本文は変えない）。
      const snapshot = snapshotStoreFiles([
        commonFilePath(store),
        join(store, "retired.md"),
        ledgerPath(store),
      ]);
      if (!snapshot.ok)
        return fail(`変更前の状態を控えられない: ${snapshot.reason}`);
      const result = applyChange({
        store,
        id: `A-${randomBytes(6).toString("hex")}`,
        target: current.value.target,
        action: operation === "adopt" ? "replace" : operation,
        by: "human",
        today: todayOf(deps.now),
        now: deps.now.toISOString(),
        ...(current.value.proposal ? { proposal: current.value.proposal } : {}),
      });
      if (!result.ok) {
        const restored = restoreStoreFiles(snapshot.files);
        if (!restored.ok)
          return done(
            3,
            "",
            `適用に失敗し、元の状態へ戻せなかった（${restored.reason}）。agent-learnings status を確認する\n`,
          );
        return fail(humanChangeFailure(result.reason));
      }
      const subject =
        operation === "adopt"
          ? `learnings: adopt ${current.value.proposal} ${current.value.target}`
          : `learnings: ${operation} ${current.value.target}`;
      const committed = commit(
        commitMessage(subject, [], [], actorOf(deps), applied()),
      );
      if (!committed.ok)
        return done(
          3,
          "",
          `学びは変更したが commit に失敗した: ${committed.reason}\n`,
        );
      const label =
        operation === "adopt"
          ? "置き換え"
          : operation === "retire"
            ? "引退"
            : "復元";
      return done(0, `適用した: ${label} ${current.value.target}\n`);
    },
  );
  if (locked.ok) return locked.value;
  return fail("store の lock を取れなかった", 2);
}

type AbandonPreview = {
  applies: Array<Extract<LedgerRecord, { kind: "apply" }>>;
  locations: Map<string, string>;
};

function readAbandonPreview(
  store: string,
): { ok: true; value: AbandonPreview } | { ok: false; reason: string } {
  const ledger = readLedger(store);
  const common = readLearnings(store, COMMON_KEY);
  const retired = readLearnings(store, "retired");
  if (!ledger.ok || !common.ok || !retired.ok)
    return { ok: false, reason: "read-failed" };
  const status = ledgerStatus(ledger.records);
  if (!status.inconsistent) return { ok: false, reason: "not-inconsistent" };
  const commonIds = new Set(common.value.entries.map((entry) => entry.id));
  const retiredIds = new Set(retired.value.entries.map((entry) => entry.id));
  const locations = new Map(
    status.pending.map((apply) => {
      const inCommon = commonIds.has(apply.target);
      const inRetired = retiredIds.has(apply.target);
      const location =
        inCommon && inRetired
          ? "両方にある"
          : inCommon
            ? "common にある"
            : inRetired
              ? "retired にある"
              : "どちらにもない";
      return [apply.id, location];
    }),
  );
  return { ok: true, value: { applies: status.pending, locations } };
}

async function runAbandon(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 0) return fail("abandon は引数を取らない");
  if (!isHumanCaller(deps))
    return fail(
      `この操作は人が端末から実行する。エージェントからは実行できない (${humanCallerFailures(deps).join(", ")})`,
    );
  const store = defaultStoreDir(deps.home);
  if (!storeExists(store)) return fail("store が未初期化");

  const previewValue: { value: AbandonPreview | null } = { value: null };
  const previewLock = await withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation }) => {
      if (!reconciliation.ok && reconciliation.reason === "read-failed")
        return fail("台帳を読めない。agent-learnings status を確認する");
      const preview = readAbandonPreview(store);
      if (!preview.ok)
        return preview.reason === "not-inconsistent"
          ? fail("止まっている適用はない")
          : fail("台帳を読めない。agent-learnings status を確認する");
      previewValue.value = preview.value;
      return done(0);
    },
  );
  if (!previewLock.ok) return fail("store の lock を取れなかった", 2);
  if (previewLock.value.exitCode !== 0) return previewLock.value;
  const confirmed = previewValue.value;
  if (!confirmed) return fail("止まっている適用はない");
  const prompt = [
    "次の止まっている適用をまとめて中断する:",
    ...confirmed.applies.map(
      (apply) =>
        `  ${apply.id} ${apply.action} ${apply.target}（${confirmed?.locations.get(apply.id) ?? "状態不明"}）`,
    ),
    "中断する場合は y を入力する [y/N]: ",
  ].join("\n");
  if (!(await deps.confirm(prompt))) return fail("中断しなかった");

  const expectedIds = confirmed.applies.map((apply) => apply.id);
  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation, commit }) => {
      if (!reconciliation.ok && reconciliation.reason === "read-failed")
        return fail("台帳を読めない。agent-learnings status を確認する");
      const current = readAbandonPreview(store);
      if (!current.ok)
        return current.reason === "not-inconsistent"
          ? fail("止まっている適用はない")
          : fail("台帳を読めない。agent-learnings status を確認する");
      const currentIds = current.value.applies.map((apply) => apply.id);
      if (
        currentIds.length !== expectedIds.length ||
        currentIds.some((id, index) => id !== expectedIds[index])
      )
        return fail("確認の後に変わった。やり直す");
      const result = abandonPendingApplies({
        store,
        now: deps.now.toISOString(),
        expectedIds,
      });
      if (!result.ok) return fail(humanChangeFailure(result.reason));
      const committed = commit(
        commitMessage(
          `learnings: abandon ${expectedIds.join(",")}`,
          expectedIds.map((id) => `abandon ${id}: manual`),
          [],
          actorOf(deps),
        ),
      );
      if (!committed.ok)
        return done(
          3,
          "",
          `適用は中断したが commit に失敗した: ${committed.reason}\n`,
        );
      const both = result.applies
        .filter(
          (apply) => current.value.locations.get(apply.id) === "両方にある",
        )
        .map(
          (apply) =>
            `両方に残っている。agent-learnings retire ${apply.target} で retired の側にまとめる`,
        );
      return done(
        0,
        [`中断した: ${result.applies.length} 件`, ...both].join("\n") + "\n",
      );
    },
  );
  if (locked.ok) return locked.value;
  return fail("store の lock を取れなかった", 2);
}

async function runRemove(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (positionals.length !== 1 || id === undefined || !ID_PATTERN.test(id)) {
    return fail(
      `remove には学びの id（L-…）を 1 つ渡す。依頼 id（R-…）は使えない\n${USAGE}`,
    );
  }
  const store = defaultStoreDir(deps.home);
  if (!storeExists(store)) return fail("store がない");
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  if (isHumanCaller(deps)) {
    const repo = repoKey === null ? null : readLearnings(store, repoKey);
    if (repo !== null && !repo.ok) return fail(repo.reason);
    const repoContains =
      repo?.ok && repo.value.entries.some((entry) => entry.id === id);
    if (!repoContains) {
      const common = readLearnings(store, COMMON_KEY);
      if (common.ok && common.value.entries.some((entry) => entry.id === id))
        return await runHumanChange("retire", [id], deps);
    }
  }
  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ commit, applied }) => {
      const extraRedact = loadRedactList(
        join(deps.home, ".claude/insight-distill-redact.txt"),
      );
      const keys = repoKey === null ? [COMMON_KEY] : [repoKey, COMMON_KEY];
      for (const key of keys) {
        const file = readLearnings(store, key);
        if (!file.ok) return fail(file.reason);
        if (!file.value.entries.some((entry) => entry.id === id)) continue;
        if (key === COMMON_KEY)
          return isHumanCaller(deps)
            ? fail("確認の前に変わった。やり直す")
            : fail(
                "common の学びは消せない。誤りなら agent-learnings vote <id> --fact=… で票を出す",
              );
        if (file.value.readOnly) {
          return fail(
            `${key} のファイルは読み取り専用（未対応の format）。手で直す`,
          );
        }
        const removed = applyOps(
          file.value,
          [{ op: "remove", id, reason: "manual remove" }],
          {
            today: todayOf(deps.now),
            repoKey,
            newId: () => `L-${randomBytes(6).toString("hex")}`,
            rules: { allowUrl: true },
            extraRedact,
          },
        );
        if (!removed.ok) return fail(removed.reason);
        const removedEntry = file.value.entries.find(
          (entry) => entry.id === id,
        );
        const captured =
          key === COMMON_KEY
            ? { ok: true as const, transactionIds: [] as readonly string[] }
            : captureRepoLearningsChange({
                store,
                home: deps.home,
                repoKey: key,
                cwd: deps.cwd,
                runGit: deps.runGit,
                mutations: [
                  ...(removedEntry === undefined
                    ? []
                    : [{ entry: removedEntry, operation: "remove" as const }]),
                  ...evictMutations(key, removed.value.evictedEntries),
                ],
              });
        if (!captured.ok)
          return fail(`学びは残した（journal: ${captured.reason}）`);
        const written = writeLearningsWithArchive(
          store,
          removed.value.file,
          removed.value.evictedEntries,
        );
        if (!written.ok) {
          discardJournalTransactions(
            store,
            captured.transactionIds,
            deps.runGit,
          );
          return fail(written.reason);
        }
        const committed = commit(
          commitMessage(
            `learnings: remove ${id} (${key})`,
            removed.value.evidence,
            [],
            actorOf(deps),
            applied(),
          ),
        );
        if (!committed.ok)
          return done(
            3,
            "",
            `学びは消したが commit に失敗した: ${committed.reason}\n`,
          );
        return done(0);
      }
      return fail(`${id} は見つからない`);
    },
  );

  if (locked.ok) return locked.value;
  if (locked.reason === "timeout")
    return fail("store の lock を取れなかった", 2);
  if (repoKey === null)
    return fail(
      "store に書き込めない（inbox の依頼には git リポジトリが要る）",
    );
  const requestId = writeInboxRequest(
    store,
    { op: "remove", repoKey, id, reader: inboxReader(deps) },
    deps.now,
  );
  return done(
    0,
    `${requestId}\n`,
    "依頼として受け付けた。次の Claude のセッション開始時に反映される。common.md の項目はこの経路では消せない\n",
  );
}

const UNTIL_HUMAN_ONLY_MESSAGE =
  "期限を外す・延ばす操作、common の学びの期限、形が不正な期限の付け直しは人が端末から実行する。エージェントは repo の学びに期限を付けるか、今より早い日付に縮められる";

async function runUntil(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  let positionals: string[];
  try {
    ({ positionals } = parseArgs({
      args: [...args],
      options: {},
      allowPositionals: true,
      strict: true,
    }));
  } catch {
    // parseArgs の例外文には渡された値が入りうる
    return fail(`until の引数が不正\n${USAGE}`);
  }
  const [id, value] = positionals;
  if (
    positionals.length !== 2 ||
    id === undefined ||
    value === undefined ||
    !ID_PATTERN.test(id)
  )
    return fail(`until <L-id> <YYYY-MM-DD|-> の形で渡す（- は外す）\n${USAGE}`);
  const next = value === "-" ? null : value;
  const store = defaultStoreDir(deps.home);
  if (!storeExists(store)) return fail("store がない");
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ commit, applied }) => {
      const keys = repoKey === null ? [COMMON_KEY] : [repoKey, COMMON_KEY];
      for (const key of keys) {
        const file = readLearnings(store, key);
        if (!file.ok) return fail(file.reason);
        const entry = file.value.entries.find((item) => item.id === id);
        if (entry === undefined) continue;
        if (file.value.readOnly)
          return fail(
            `${key} のファイルは読み取り専用（未対応の format）。手で直す`,
          );
        const decision = checkUntilChange({
          actor: actorOf(deps),
          fileKey: key,
          current: untilStateOf(entry),
          next,
          now: deps.now,
        });
        if (!decision.ok)
          return fail(
            decision.reason === "human-only"
              ? UNTIL_HUMAN_ONLY_MESSAGE
              : decision.reason === "past"
                ? "過去の日付は付けられない（今日以降の YYYY-MM-DD）"
                : "日付は存在する YYYY-MM-DD で渡す",
          );
        const changed = applyOps(
          file.value,
          [{ op: "set-until", id, until: next }],
          {
            today: todayOf(deps.now),
            now: deps.now,
            repoKey,
            newId: () => `L-${randomBytes(6).toString("hex")}`,
            rules: { allowUrl: true },
            extraRedact: [],
          },
        );
        if (!changed.ok) return fail(changed.reason);
        // 期限は共有 payload に入らないので、journal には何も残さない
        const written = writeLearnings(store, changed.value.file);
        if (!written.ok) return fail(written.reason);
        const committed = commit(
          commitMessage(
            `learnings: until ${id} (${key})`,
            changed.value.evidence,
            [],
            actorOf(deps),
            applied(),
          ),
        );
        if (!committed.ok)
          return done(
            3,
            "",
            `期限は書いたが commit に失敗した: ${committed.reason}\n`,
          );
        return done(0);
      }
      return fail(`${id} は見つからない`);
    },
  );
  if (locked.ok) return locked.value;
  if (locked.reason === "timeout")
    return fail("store の lock を取れなかった", 2);
  return fail("store に書き込めない（期限の付け替えは依頼として受け付けない）");
}

const FROM_FILE_MAX_BYTES = 64 * 1024;
const FROM_FILE_UNREADABLE =
  "--from-file を読めない（通常ファイルで 64KB 以下、symlink・FIFO は不可）";
const RETAG_CHANGED = "確認の後に変わった。やり直す";

// O_NOFOLLOW は最後の要素の symlink だけを防ぐ（途中のディレクトリの symlink は辿る）。
// 人とエージェントが指定したパスを読むだけなので受け入れる。FIFO は O_NONBLOCK で開いて
// fstat で弾く。上限の 1 バイト先までで読み止め、全体を読み込まない
function readBoundedFile(
  path: string,
): { ok: true; text: string } | { ok: false } {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    return { ok: false };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > FROM_FILE_MAX_BYTES) return { ok: false };
    const buffer = Buffer.alloc(FROM_FILE_MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > FROM_FILE_MAX_BYTES) return { ok: false };
    return { ok: true, text: buffer.subarray(0, total).toString("utf8") };
  } catch {
    return { ok: false };
  } finally {
    closeSync(fd);
  }
}

function applyFailureMessage(reason: string): string {
  switch (reason) {
    case "changed":
      return RETAG_CHANGED;
    case "read-only":
      return "読み取り専用のファイルには付けられない（未対応の format）";
    case "path-prefix-in-common":
      return "common の学びに path: の接頭辞は付けられない";
    default:
      return reason;
  }
}

type RetagGroup = {
  file: LearningsFile;
  ops: RetagOp[];
  expects: RetagExpect[];
};

// 書く順は common → 現在の repo（promote と同じ。途中で落ちても重複側に倒れる）
function groupRetag(
  files: { repo: LearningsFile; common: LearningsFile },
  planned: readonly PlannedRetag[],
  ops: readonly RetagOp[],
): RetagGroup[] {
  const groups: RetagGroup[] = [];
  for (const file of [files.common, files.repo]) {
    const mine = planned.filter((p) => p.fileKey === file.key);
    if (mine.length === 0) continue;
    const ids = new Set(mine.map((p) => p.id));
    groups.push({
      file,
      ops: ops.filter((op) => ids.has(op.id)),
      expects: mine.map((p) => p.expect),
    });
  }
  return groups;
}

const describeCurrent = (value: string): string =>
  value === "" ? "なし" : value === "invalid" ? "（不正な値）" : value;

function writeRetagged(
  store: string,
  files: readonly LearningsFile[],
  lines: readonly string[],
  ops: readonly RetagOp[],
  deps: RunLearningsCliDeps,
  commit: (message: string) => ReturnType<typeof commitStore>,
  reconciled: readonly AppliedChange[],
): RunLearningsCliResult {
  // files は common → repo の順（groupRetag）。1 つの lock の中で両方を書く。
  // on が変わる repo の entry は put として journal に残す（common は対象外）。
  const touched = new Set(ops.map((op) => op.id));
  // ファイルごとに journal を対応付ける。書けなかったファイルの journal だけを取り消し、
  // 本文を書けたファイルの journal は残す（本文の無い journal を commit しない）。
  const pendingWrites: { file: LearningsFile; transactionIds: string[] }[] = [];
  for (const file of files) {
    const captured = captureRepoLearningsChange({
      store,
      home: deps.home,
      repoKey: file.key,
      cwd: deps.cwd,
      runGit: deps.runGit,
      mutations: file.entries
        .filter((entry) => touched.has(entry.id))
        .map((entry) => ({ entry, operation: "retag" as const })),
    });
    if (!captured.ok)
      return fail(`on は変えていない（journal: ${captured.reason}）`);
    pendingWrites.push({ file, transactionIds: [...captured.transactionIds] });
  }
  for (const [index, entry] of pendingWrites.entries()) {
    const written = writeLearnings(store, entry.file);
    if (!written.ok) {
      discardJournalTransactions(
        store,
        pendingWrites.slice(index).flatMap((value) => value.transactionIds),
        deps.runGit,
      );
      return fail(written.reason);
    }
  }
  const subject =
    ops.length === 1
      ? `learnings: retag ${ops[0]?.id ?? ""}`
      : `learnings: retag ${ops.length} entries`;
  const committed = commit(
    commitMessage(subject, lines, [], actorOf(deps), reconciled),
  );
  const stdout = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  if (!committed.ok)
    return done(
      3,
      stdout,
      `on は付け替えたが commit に失敗した: ${committed.reason}\n`,
    );
  return done(0, stdout);
}

async function runTag(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        on: { type: "string", multiple: true },
        "from-file": { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    // parseArgs の例外文には渡された値が入りうる
    return fail(`tag の引数が不正\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  const human = isHumanCaller(deps);

  let ops: RetagOp[];
  if (values["from-file"] !== undefined) {
    if (positionals.length > 0 || values.on !== undefined)
      return fail(`--from-file は id・--on と同時に使えない\n${USAGE}`);
    const read = readBoundedFile(values["from-file"]);
    if (!read.ok) return fail(FROM_FILE_UNREADABLE);
    const fileOps = parseRetagFile(read.text);
    if (!fileOps.ok)
      return fail(
        "line" in fileOps
          ? `--from-file の ${fileOps.line} 行目が不正（${fileOps.error}）`
          : `--from-file が長すぎる（${fileOps.error}）`,
      );
    ops = fileOps.ops;
    if (ops.length === 0) return fail("--from-file に付け替える行がない");
  } else {
    const id = positionals[0];
    if (positionals.length !== 1 || id === undefined || !ID_PATTERN.test(id))
      return fail(`tag には学びの id（L-…）を 1 つ渡す\n${USAGE}`);
    if (values.on === undefined)
      return fail(`--on が要る（外すときは --on=）\n${USAGE}`);
    const onValues =
      values.on.length === 1 && values.on[0] === "" ? [] : values.on;
    const parsedOn = parseTriggers(onValues);
    // id と値は出さず、固定の語だけを返す
    if (!parsedOn.ok) return fail(`--on が不正（${parsedOn.error}）`);
    ops = [{ id, on: parsedOn.value }];
  }

  const store = defaultStoreDir(deps.home);
  if (!storeExists(store)) return fail("store がない");
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  if (repoKey === null) return fail("git リポジトリの中で実行する");
  const extraRedact = loadRedactList(
    join(deps.home, ".claude/insight-distill-redact.txt"),
  );
  const readBoth = ():
    | { ok: true; repo: LearningsFile; common: LearningsFile }
    | { ok: false; reason: string } => {
    const repo = readLearnings(store, repoKey);
    if (!repo.ok) return { ok: false, reason: repo.reason };
    const common = readLearnings(store, COMMON_KEY);
    if (!common.ok) return { ok: false, reason: common.reason };
    return { ok: true, repo: repo.value, common: common.value };
  };
  const lockFailed = (): RunLearningsCliResult =>
    fail("store の lock を取れなかった", 2);

  // 人もエージェントも同じ流れ。違いは確認だけ: 人は lock の外で /dev/tty の確認を取り、
  // 確認の前に作った expect で適用時の食い違いを検知する。エージェントは確認の待ち時間が
  // 無く、計画から適用までを 1 つの lock の中で行うので expect は要らない
  let confirmed: { planned: readonly PlannedRetag[] } | null = null;
  if (human) {
    const preview = readBoth();
    if (!preview.ok) return fail(preview.reason);
    const plan = planRetag(preview, ops);
    if (!plan.ok) return fail(`${plan.error}（${plan.count} 件）`);
    for (const group of groupRetag(preview, plan.planned, ops)) {
      const dry = applyRetag(group.file, group.ops, group.expects);
      if (!dry.ok) return fail(applyFailureMessage(dry.reason));
    }
    const approved = await deps.confirm(
      [
        "次の学びの on を付け替える:",
        ...plan.planned.map(
          (p) =>
            `  ${p.id}  ${p.title === "invalid" ? "（不正な見出し）" : p.title}  ${describeCurrent(p.currentOn)} -> ${p.nextOn.length === 0 ? "なし（外す）" : formatTriggers(p.nextOn)}${p.fileKey === COMMON_KEY ? "  [common]" : ""}`,
        ),
        "付け替える場合は y を入力する [y/N]: ",
      ].join("\n"),
    );
    if (!approved) return fail("付け替えなかった");
    confirmed = { planned: plan.planned };
  }

  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ commit, reconciliation }) => {
      const files = readBoth();
      if (!files.ok) return fail(files.reason);
      const again = planRetag(files, ops);
      if (confirmed === null) {
        if (!again.ok) return fail(`${again.error}（${again.count} 件）`);
      } else {
        const before = confirmed.planned;
        // 対象が消えた・別のファイルへ移った場合も確認の後の変更として扱う
        if (
          !again.ok ||
          again.planned.some(
            (p) => before.find((q) => q.id === p.id)?.fileKey !== p.fileKey,
          )
        )
          return fail(RETAG_CHANGED);
      }
      const planned = confirmed?.planned ?? (again.ok ? again.planned : []);
      // 全ファイルの applyRetag が通ったときだけ書く（片方の失敗で何も書かない）
      const written: LearningsFile[] = [];
      const lines: string[] = [];
      for (const group of groupRetag(files, planned, ops)) {
        const applied = applyRetag(
          group.file,
          group.ops,
          confirmed === null ? undefined : group.expects,
        );
        if (!applied.ok) return fail(applyFailureMessage(applied.reason));
        written.push(applied.file);
        lines.push(...applied.lines);
      }
      return writeRetagged(
        store,
        written,
        lines,
        ops,
        deps,
        commit,
        reconciliation.applied,
      );
    },
  );
  return locked.ok ? locked.value : lockFailed();
}

async function runPromote(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (positionals.length !== 1 || id === undefined || !ID_PATTERN.test(id)) {
    return fail(
      `promote には現在の repo の学びの id（L-…）を 1 つ渡す\n${USAGE}`,
    );
  }
  const store = defaultStoreDir(deps.home);
  if (!storeExists(store)) return fail("store がない");
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  if (repoKey === null) return fail("git リポジトリの中で実行する");
  const newId = (): string => `L-${randomBytes(6).toString("hex")}`;
  const paths = storePaths(store);
  const previewLocked = await withStoreLock(
    paths.state,
    { waitMs: deps.lockWaitMs },
    () => {
      const repo = readLearnings(store, repoKey);
      const common = readLearnings(store, COMMON_KEY);
      const retired = readLearnings(store, "retired");
      const ledger = readLedger(store);
      if (!repo.ok) return { ok: false as const, reason: repo.reason };
      if (!common.ok) return { ok: false as const, reason: common.reason };
      if (!retired.ok) return { ok: false as const, reason: retired.reason };
      if (!ledger.ok) return { ok: false as const, reason: ledger.reason };
      const shown = repo.value.entries.find((entry) => entry.id === id);
      if (shown === undefined)
        return {
          ok: false as const,
          reason: `${id} は現在の repo のファイルにない（common.md の項目は移せない）`,
        };
      const preview = promoteManually({
        now: deps.now,
        repoKey,
        today: todayOf(deps.now),
        repoFile: repo.value,
        common: common.value,
        noPromote: readNoPromote(store),
        id,
        newId,
        blockedHeadings: blockedHeadings({
          records: ledger.records,
          retired: retired.value.entries,
        }),
      });
      return preview.ok
        ? { ok: true as const, shown, preview }
        : {
            ok: false as const,
            reason:
              preview.reason === "retired/replaced heading"
                ? "引退済み・置き換え済みと同じ見出し"
                : preview.reason,
          };
    },
  );
  if (!previewLocked.ok) return fail("store の lock を取れなかった", 2);
  if (!previewLocked.value.ok) return fail(previewLocked.value.reason);
  const { shown, preview } = previewLocked.value;
  const approved = await deps.confirm(
    [
      "次の学びを共通の学び（全リポジトリで読まれる）へ移す:",
      `  ${shown.title}`,
      `  ${shown.body}`,
      ...preview.value.warnings.map((warning) => `警告: ${warning}`),
      "移す場合は y を入力する [y/N]: ",
    ].join("\n"),
  );
  if (!approved) return fail("移さなかった");

  const extraRedact = loadRedactList(
    join(deps.home, ".claude/insight-distill-redact.txt"),
  );
  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation, commit }) => {
      if (!reconciliation.ok && reconciliation.reason === "ledger-inconsistent")
        return fail(
          "台帳の適用が途中で止まっている。agent-learnings status を確認する",
        );
      const repo = readLearnings(store, repoKey);
      const common = readLearnings(store, COMMON_KEY);
      const retired = readLearnings(store, "retired");
      const ledger = readLedger(store);
      if (!repo.ok) return fail(repo.reason);
      if (!common.ok) return fail(common.reason);
      if (!retired.ok) return fail(retired.reason);
      if (!ledger.ok) return fail(ledger.reason);
      const current = repo.value.entries.find((entry) => entry.id === id);
      if (
        current === undefined ||
        current.title !== shown.title ||
        current.body !== shown.body
      )
        return fail(`${id} が確認の後に変わった。やり直す`);
      const moved = promoteManually({
        now: deps.now,
        repoKey,
        today: todayOf(deps.now),
        repoFile: repo.value,
        common: common.value,
        noPromote: readNoPromote(store),
        id,
        newId,
        blockedHeadings: blockedHeadings({
          records: ledger.records,
          retired: retired.value.entries,
        }),
      });
      if (!moved.ok)
        return fail(
          moved.reason === "retired/replaced heading"
            ? "引退済み・置き換え済みと同じ見出し"
            : moved.reason,
        );
      // common への昇格は共有の withdraw にしない（journal にも配送 stream を割り当てない）。
      const captured = captureRepoLearningsChange({
        store,
        home: deps.home,
        repoKey,
        cwd: deps.cwd,
        runGit: deps.runGit,
        mutations: [
          {
            entry: current,
            operation: "promote",
            move: { fromRepoKey: repoKey, toRepoKey: COMMON_KEY },
          },
        ],
      });
      if (!captured.ok)
        return fail(`移していない（journal: ${captured.reason}）`);
      // 書く順は common → 現在の repo。途中で落ちると重複が残る側に倒れる
      const wroteCommon = writeLearningsWithArchive(
        store,
        moved.value.common,
        moved.value.evictedEntries,
      );
      if (!wroteCommon.ok) {
        discardJournalTransactions(store, captured.transactionIds, deps.runGit);
        return fail(wroteCommon.reason);
      }
      const wroteRepo = writeLearnings(store, moved.value.repoFile);
      if (!wroteRepo.ok) {
        discardJournalTransactions(store, captured.transactionIds, deps.runGit);
        return fail(wroteRepo.reason);
      }
      const commonId = moved.value.commonId;
      const committed = commit(
        commitMessage(
          `learnings: promote ${id} -> ${commonId} (${repoKey})`,
          moved.value.commitLines,
          [],
          actorOf(deps),
          reconciliation.applied,
        ),
      );
      if (!committed.ok)
        return done(
          3,
          `${commonId}\n`,
          `学びは移したが commit に失敗した: ${committed.reason}\n`,
        );
      return done(0, `${commonId}\n`);
    },
  );
  if (locked.ok) return locked.value;
  return fail("store の lock を取れなかった", 2);
}

// `path` prints the file name, not the key, so the file name is the value people
// most often pass back. Its slug cannot be reversed ("-" may have been "/"), so
// read the key from the header of the file the name points at.
function describeBadRepoKey(
  label: string,
  value: string,
  store: string,
): string {
  const lines = [`${label} が ${REPO_KEY_SHAPE} の形ではない: ${value}`];
  if (value.endsWith(".md")) {
    const key = value.includes("/")
      ? null
      : readRepoKeyFromFile(join(store, "repos", value));
    lines.push(
      key === null
        ? "ファイル名ではなく、ファイルの 1 行目の key: に書かれたキーを渡す"
        : `ファイル名ではなくキーを渡す: ${key}`,
    );
  }
  return lines.join("\n");
}

function readRepoKeyFromFile(path: string): string | null {
  try {
    const header = readFileSync(path, "utf8").split("\n", 1)[0] ?? "";
    const key = /;\s*key:\s*(\S+)\s*-->/.exec(header)?.[1];
    return key !== undefined && isValidRepoKey(key) ? key : null;
  } catch {
    return null;
  }
}

async function runRekey(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
    strict: true,
  });
  const [oldKey, newKey] = positionals;
  if (
    positionals.length !== 2 ||
    oldKey === undefined ||
    newKey === undefined
  ) {
    return fail(`rekey <old> <new>\n${USAGE}`);
  }
  const store = defaultStoreDir(deps.home);
  for (const [label, key] of [
    ["<old>", oldKey],
    ["<new>", newKey],
  ] as const) {
    if (!isValidRepoKey(key))
      return fail(describeBadRepoKey(label, key, store));
  }
  if (oldKey === newKey) return fail(`<old> と <new> が同じ: ${oldKey}`);
  if (!storeExists(store)) return fail("store がない");
  const oldPath = repoFilePath(store, oldKey);
  const newPath = repoFilePath(store, newKey);
  const present = (path: string): boolean => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  };
  if (!present(oldPath)) return fail(`${oldKey} のファイルがない`);
  if (present(newPath)) return fail(`${newKey} のファイルが既にある`);

  const locked = await withReconciledStoreLock(
    store,
    deps,
    ({ reconciliation, commit }) => {
      const old = readLearnings(store, oldKey);
      if (!old.ok) return fail(old.reason);
      if (old.value.readOnly) return fail("読み取り専用のファイルは移せない");

      const replaceKey = (repos: readonly string[]): string[] => [
        ...new Set(repos.map((key) => (key === oldKey ? newKey : key))),
      ];
      // 所属の移動は自動で配送しない。rekey 保留として journal に残す。
      const captured = captureRepoLearningsChange({
        store,
        home: deps.home,
        repoKey: oldKey,
        cwd: deps.cwd,
        runGit: deps.runGit,
        mutations: old.value.entries.map((entry) => ({
          entry,
          operation: "rekey" as const,
          move: { fromRepoKey: oldKey, toRepoKey: newKey },
        })),
      });
      if (!captured.ok)
        return fail(`移していない（journal: ${captured.reason}）`);
      const moved = runGit_mv(store, oldPath, newPath, deps.runGit);
      if (!moved) {
        discardJournalTransactions(store, captured.transactionIds, deps.runGit);
        return fail("ファイルを移せなかった");
      }
      const rewritten: LearningsFile = {
        ...old.value,
        key: newKey,
        entries: old.value.entries.map((entry) => ({
          ...entry,
          repos: replaceKey(entry.repos),
        })),
      };
      const written = writeLearnings(store, rewritten);
      if (!written.ok) {
        discardJournalTransactions(store, captured.transactionIds, deps.runGit);
        // 本文を書けなかったので、rename だけ進んだ状態を元のパスへ戻す。
        const returned = runGit_mv(store, newPath, oldPath, deps.runGit);
        return fail(
          returned
            ? written.reason
            : `${written.reason}（元のファイルを戻せなかった。agent-learnings status を確認する）`,
        );
      }

      // store 全体（common.md と、ほかの repo ファイル）の repos に残る旧キーを置き換える
      const others = [commonFilePath(store)];
      for (const name of readdirSync(storePaths(store).repos)) {
        const path = join(storePaths(store).repos, name);
        if (name.endsWith(".md") && path !== newPath) others.push(path);
      }
      for (const path of others) {
        let text: string;
        try {
          if (!lstatSync(path).isFile()) continue;
          text = readFileSync(path, "utf8");
        } catch {
          continue;
        }
        const parsed = parseLearningsFile(text);
        if (!parsed.ok || parsed.value.readOnly) continue;
        const entries = parsed.value.entries.map((entry) => ({
          ...entry,
          repos: replaceKey(entry.repos),
        }));
        const next = serializeLearningsFile({ ...parsed.value, entries });
        if (next !== text) writeFileSyncAtomic(path, next, 0o600);
      }

      const committed = commit(
        commitMessage(
          `learnings: rekey ${oldKey} -> ${newKey}`,
          [],
          [],
          actorOf(deps),
          reconciliation.applied,
        ),
      );
      if (!committed.ok)
        return done(
          3,
          `${newPath}\n`,
          `移したが commit に失敗した: ${committed.reason}\n`,
        );
      return done(0, `${newPath}\n`);
    },
  );
  if (locked.ok) return locked.value;
  return fail("store の lock を取れなかった", 2);
}

// 追跡されているファイルは git mv、そうでなければ rename
function runGit_mv(
  store: string,
  from: string,
  to: string,
  git: RunGit,
): boolean {
  const rel = (path: string): string => path.slice(store.length + 1);
  if (git(storeGitArgs(store, ["mv", rel(from), rel(to)]), store).ok)
    return true;
  try {
    renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

function countReads(
  paths: readonly string[],
  now: Date,
): Record<"claude" | "codex" | "unknown" | "unreadable", number> {
  const counts = { claude: 0, codex: 0, unknown: 0, unreadable: 0 };
  for (const path of paths) {
    const tail = readLogTailInfo(path, READS_TAIL_BYTES);
    if (tail === null) continue;
    const rows = tail.text.split("\n");
    for (const [index, line] of rows.entries()) {
      const countUnreadable = !tail.truncated || index !== 0;
      if (line === "") continue;
      try {
        const record = JSON.parse(line) as {
          at?: unknown;
          reader?: unknown;
        } | null;
        if (
          record === null ||
          typeof record !== "object" ||
          Array.isArray(record)
        ) {
          counts.unreadable += Number(countUnreadable);
          continue;
        }
        const at =
          typeof record.at === "string" ? Date.parse(record.at) : Number.NaN;
        if (Number.isNaN(at)) {
          counts.unreadable += Number(countUnreadable);
          continue;
        }
        if (now.getTime() - at > READS_WINDOW_MS) continue;
        if (record.reader === "claude") counts.claude += 1;
        else if (record.reader === "codex") counts.codex += 1;
        else counts.unknown += 1;
      } catch {
        counts.unreadable += Number(countUnreadable);
      }
    }
  }
  return counts;
}

function countUnknownVersions(inbox: string, names: readonly string[]): number {
  let unknown = 0;
  for (const name of names.slice(0, 200)) {
    const text = readLogTail(join(inbox, name), READS_TAIL_BYTES);
    if (text === null) continue;
    try {
      const parsed = JSON.parse(text) as { schemaVersion?: unknown };
      if (parsed.schemaVersion !== 1) unknown += 1;
    } catch {
      // 壊れた依頼は次の取り込みで拒否される
    }
  }
  return unknown;
}

function listNames(dir: string, pattern: RegExp): string[] {
  try {
    return readdirSync(dir).filter((name) => pattern.test(name));
  } catch {
    return [];
  }
}

const VERDICTS: readonly Verdict[] = ["helpful", "mistimed", "wrong"];
const isVerdict = (value: string): value is Verdict =>
  (VERDICTS as readonly string[]).includes(value);

// 引数は評価する側（エージェント）の入力そのもの。parseArgs の例外文にも値が入りうるので、
// 診断は固定の文言に落とし、渡された値を stdout にも stderr にも返さない
function parseFeedbackArgs(args: readonly string[]):
  | {
      ok: true;
      value: { id: string; verdict: Verdict; kind: RecordKind; ref?: string };
    }
  | { ok: false } {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: { at: { type: "string", multiple: true } },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    return { ok: false };
  }
  const { values, positionals } = parsed;
  const [id, verdict] = positionals;
  const at = values.at;
  if (
    positionals.length !== 2 ||
    id === undefined ||
    verdict === undefined ||
    at === undefined ||
    at.length !== 1
  )
    return { ok: false };
  const kind = at[0];
  // 共有由来の学びは「宛先:ID」で評価する（裸の ID で共有の行に当てない）。
  const reference = parseEntryReference(id);
  const recordedId = reference === null ? id : reference.id;
  if (
    !isRecordedId(recordedId) ||
    !isVerdict(verdict) ||
    kind === undefined ||
    !isRecordKind(kind)
  )
    return { ok: false };
  return {
    ok: true,
    value: {
      id: recordedId,
      verdict,
      kind,
      ...(reference === null ? {} : { ref: formatEntryReference(reference) }),
    },
  };
}

// 注入の記録がある (repoKey, id, kind) だけを受け付ける。学びは読まず、lock も取らない
function runFeedback(
  args: readonly string[],
  deps: RunLearningsCliDeps,
): RunLearningsCliResult {
  const parsed = parseFeedbackArgs(args);
  if (!parsed.ok)
    return fail(
      "feedback の引数が不正（feedback <id> <helpful|mistimed|wrong> --at=<session|pre|fail|path>）",
    );
  const { id, verdict, kind, ref } = parsed.value;
  // Codex の開始時・失敗直後は評価の対象外。指標の記録とは別に拒否する。
  if (
    deps.feedbackReader === "codex" &&
    (kind === "session" || kind === "fail")
  )
    return fail("Codex の開始時と失敗の直後は評価の対象外");
  const store = defaultStoreDir(deps.home);
  if (!storeExists(store)) return fail("store が未初期化");
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  if (repoKey === null) return fail("repo を解決できない");

  const accepted = findAcceptingInjection(loadInjections(store).lines, {
    repoKey,
    id,
    kind,
    now: deps.now,
    reader: deps.feedbackReader,
    ...(ref === undefined ? {} : { ref }),
  });
  if (accepted === null) {
    const rotated = injectionLogPaths(store).some((path) =>
      existsSync(`${path}.1`),
    );
    return fail(
      `注入の記録がない（直近 14 日にこの repo でこの場面に出た学びだけを評価できる）${
        rotated ? "\n直近の回転で記録が .1 に移った可能性がある" : ""
      }`,
    );
  }
  const line = {
    v: 1 as const,
    at: deps.now.toISOString(),
    reader: deps.feedbackReader,
    repoKey,
    id,
    verdict,
    kind,
    trigger: accepted.trigger,
    ...(ref === undefined ? {} : { ref }),
  };
  if (!recordFeedback(store, line)) {
    const target = feedbackLogPathFor(store, deps.feedbackReader);
    const full = fullLogs(store).some(
      (name) => join(storePaths(store).state, name) === target,
    );
    return fail(
      full
        ? "記録のログが上限に達している（agent-learnings status で確認する）"
        : "記録できなかった",
    );
  }
  return done(0, `記録した: ${ref ?? id} ${verdict} --at=${kind}\n`);
}

const DAY_MS = 24 * 60 * 60 * 1000;

// 付け替えの数。store の git ログの本文から数える（付随の行なので失敗は ? に畳む）
function retagStatusLine(store: string, deps: RunLearningsCliDeps): string {
  const since = new Date(deps.now.getTime() - WINDOW_MS).toISOString();
  const log = deps.runGit(
    storeGitArgs(store, ["log", `--since=${since}`, "--format=%B"]),
    store,
  );
  if (!log.ok) return "retag (14d): ?";
  const counts = countRetagLines(log.stdout);
  return `retag (14d): ${counts.retag} untag (14d): ${counts.untag}`;
}

function metricsStatusLines(
  store: string,
  deps: RunLearningsCliDeps,
  metrics: ReturnType<typeof loadMetrics>,
): string[] {
  const lines: string[] = [];
  const { injections, feedback } = metrics;
  let injectionLine = `injections (14d): session ${injections.session} pre ${injections.pre} fail ${injections.fail} path ${injections.path}`;
  if (metrics.injectionsUnknown > 0)
    injectionLine += ` unknown ${metrics.injectionsUnknown}`;
  // 末尾 1MB で切って読み、かつ最古が窓より新しいときだけ、窓が短くなっていると知らせる
  if (metrics.injectionsTruncated && metrics.oldestInjectionAt !== null) {
    const span = deps.now.getTime() - Date.parse(metrics.oldestInjectionAt);
    if (span >= 0 && span < WINDOW_MS)
      injectionLine += ` (covers ${Math.floor(span / DAY_MS)}d)`;
  }
  lines.push(injectionLine);
  let feedbackLine = `feedback (14d): helpful ${feedback.helpful} mistimed ${feedback.mistimed} wrong ${feedback.wrong}`;
  if (metrics.feedbackUnknown > 0)
    feedbackLine += ` unknown ${metrics.feedbackUnknown}`;
  lines.push(feedbackLine);
  for (const item of metrics.review) {
    const reviewLine = formatReviewLine(item);
    if (reviewLine !== null) lines.push(reviewLine);
  }
  if (metrics.reviewCount > metrics.review.length)
    lines.push(`review: 他 ${metrics.reviewCount - metrics.review.length} 件`);
  lines.push(...repeatStatusLines(store, deps.now, metrics));
  lines.push(retagStatusLine(store, deps));
  // 回転されず書けなくなったログ。手で退避する手順を grep できる形で運ぶ
  const state = storePaths(store).state;
  for (const name of fullLogs(store)) {
    const path = join(state, name);
    lines.push(`log full: ${name} fix=mv ${path} ${path}.1`);
  }
  return lines;
}

// 注入した後にまた抽出された学び（二度言われた学び）の数と、場面で注入済みのものの内訳
function repeatStatusLines(
  store: string,
  now: Date,
  metrics: ReturnType<typeof loadMetrics>,
): string[] {
  const repeats = loadRepeats(store);
  const injections = loadInjections(store);
  let coverDays: number | null = null;
  if (metrics.injectionsTruncated && metrics.oldestInjectionAt !== null) {
    const span = now.getTime() - Date.parse(metrics.oldestInjectionAt);
    if (span >= 0 && span < WINDOW_MS) coverDays = Math.floor(span / DAY_MS);
  }
  return formatRepeatStatusLines({
    summary: summarizeRepeats({
      repeats: repeats.lines,
      injections: injections.lines,
      now,
    }),
    unreadable: repeats.unreadable,
    injectionsCoverDays: coverDays,
  });
}

// 今の repo と common の archive の件数。読めなければ読めないと出す
function archiveStatusLine(store: string, deps: RunLearningsCliDeps): string {
  const count = (key: string): string => {
    const read = readArchive(store, key);
    return read.ok ? String(read.value.entries.length) : "読めない";
  };
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  return `archive: repo ${repoKey === null ? "-" : count(repoKey)} common ${count(COMMON_KEY)}`;
}

// 今の repo と common の、期限切れ（until が過ぎた）と until の形が不正な学びの id。
// 出すのは id と固定の文だけで、見出しも本文も until の値も出さない。無ければ行を出さない
function expiryStatusLines(store: string, deps: RunLearningsCliDeps): string[] {
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  const files = [
    repoKey === null ? null : readLearnings(store, repoKey),
    readLearnings(store, COMMON_KEY),
  ];
  const expired: string[] = [];
  const invalid: string[] = [];
  for (const read of files) {
    if (read === null || !read.ok) continue;
    for (const entry of expiredEntries(read.value, deps.now))
      (untilStateOf(entry).kind === "invalid" ? invalid : expired).push(
        entry.id,
      );
  }
  const lines: string[] = [];
  if (expired.length > 0)
    lines.push(
      `expired: ${expired.join(", ")}（show --expired で確認する。片付けは人が retire・remove・until で決める）`,
    );
  if (invalid.length > 0)
    lines.push(
      `invalid-until: ${invalid.join(", ")}（until の形が不正で、期限切れとして扱っている。人が agent-learnings until <id> <YYYY-MM-DD|-> で直す）`,
    );
  return lines;
}

// 定期の見直しの状況。前回の時刻、候補と対象外の数、要確認の件数、続けた失敗
function reviewStatusLines(store: string, deps: RunLearningsCliDeps): string[] {
  const repoKey = resolveRepoKey(deps.cwd, deps.runGit);
  if (repoKey === null) return ["review: -（repo を判定できない）"];
  const state = readReviewState(store).repos[repoKey];
  const read = readLearnings(store, repoKey);
  if (!read.ok) return ["review: 読めない"];
  const projects = join(deps.home, ".claude", "projects");
  const report = reportFor(read.value, (session) =>
    locateTranscript(projects, session),
  );
  const doubt = read.value.entries.filter(
    (entry) => getExtra(entry, "doubt") !== undefined,
  ).length;
  const last = state?.finishedAt === undefined ? "なし" : state.finishedAt;
  const lines = [
    `review: 前回 ${controlFree(last)} 候補 ${report.candidates.length} 対象外 ${report.excludedTotal} 要確認 ${doubt}`,
  ];
  if ((state?.failures ?? 0) >= REVIEW_FAILURE_ALERT)
    lines.push(
      `review: 続けて ${state?.failures} 回失敗（.state/review-runs.log を見る）`,
    );
  return lines;
}

function runStatus(deps: RunLearningsCliDeps): RunLearningsCliResult {
  const store = defaultStoreDir(deps.home);
  if (!storeExists(store))
    return done(
      0,
      "store: 未初期化（人が `agent-learnings init` を実行する）\n",
    );
  const paths = storePaths(store);
  const lines: string[] = [];

  if (!inboxDirsSafe(store)) {
    lines.push(`inbox: unsafe（${paths.codex} の中を確認して作り直す）`);
  } else {
    const names = listNames(paths.inbox, REQUEST_NAME);
    const unknown = countUnknownVersions(paths.inbox, names);
    lines.push(
      `inbox: ${names.length}${unknown > 0 ? `（未知の schemaVersion: ${unknown}）` : ""}`,
    );
  }
  const rejected = listNames(paths.rejected, REQUEST_NAME).length;
  lines.push(
    rejected > 0
      ? `rejected: ${rejected}（${paths.rejected}/reasons.log で理由を見て、.json を消す）`
      : "rejected: 0",
  );

  const porcelain = deps.runGit(
    storeGitArgs(store, ["status", "--porcelain"]),
    store,
  );
  const uncommitted =
    porcelain.ok && porcelain.stdout !== ""
      ? porcelain.stdout.split("\n").length
      : 0;
  lines.push(
    uncommitted > 0
      ? `uncommitted: ${uncommitted}（git -C ${store} add -A && git -C ${store} commit）`
      : "uncommitted: 0",
  );

  const remotes = deps.runGit(storeGitArgs(store, ["remote"]), store);
  const remote = remotes.ok ? (remotes.stdout.split("\n")[0] ?? "") : "";
  if (remote === "") {
    lines.push(
      `remote: なし（remote 未設定: git -C ${store} remote add origin <url>）`,
    );
  } else {
    const upstream = deps.runGit(
      storeGitArgs(store, ["rev-parse", "--abbrev-ref", "@{u}"]),
      store,
    );
    if (!upstream.ok) {
      lines.push(`remote: ${remote}（upstream 未設定）`);
    } else {
      const dates = deps.runGit(
        storeGitArgs(store, ["log", "@{u}..HEAD", "--format=%cs"]),
        store,
      );
      const unpushed =
        dates.ok && dates.stdout !== "" ? dates.stdout.split("\n") : [];
      lines.push(
        unpushed.length > 0
          ? `remote: ${remote}（未 push ${unpushed.length} 件、最古 ${unpushed[unpushed.length - 1]}）`
          : `remote: ${remote}（未 push なし）`,
      );
    }
  }

  lines.push(archiveStatusLine(store, deps));
  const archiveRepoKey = resolveRepoKey(deps.cwd, deps.runGit);
  for (const key of [archiveRepoKey, COMMON_KEY]) {
    if (key === null) continue;
    const archive = readArchive(store, key);
    if (!archive.ok) continue;
    for (const entry of activeEntries(archive.value, deps.now).entries) {
      if (untilStateOf(entry).kind === "valid")
        lines.push(`evicted-timed: ${entry.id}`);
    }
  }
  lines.push(...expiryStatusLines(store, deps));
  lines.push(...reviewStatusLines(store, deps));
  const jobs = countJobs(store);
  lines.push(
    `queue: ${jobs.queue} processing: ${jobs.processing} failed: ${jobs.failed}${jobs.unreadable > 0 ? ` (unreadable ${jobs.unreadable})` : ""}`,
  );
  const runs = summarizeRuns(store, deps.now, 14);
  lines.push(
    `worker (14d): applied ${runs.applied} skipped ${runs.skipped} rejected ${runs.rejected} failed ${runs.failed}`,
  );
  if (runs.promoteBlocked > 0)
    lines.push(`promoteBlocked (14d): ${runs.promoteBlocked}`);
  if (runs.votesDropped > 0)
    lines.push(`votesDropped (14d): ${runs.votesDropped}`);

  const ledger = readLedger(store);
  if (!ledger.ok) {
    lines.push(`votes: 読めない（${controlFree(ledger.reason)}）`);
  } else {
    const common = readLearnings(store, COMMON_KEY);
    const opened = common.ok
      ? openVotes({
          records: ledger.records,
          common: common.value.entries,
          now: deps.now.toISOString(),
        })
      : { counts: new Map<string, number>(), proposals: [] };
    const openVoteCount = [...opened.counts.values()].reduce(
      (sum, count) => sum + count,
      0,
    );
    const size = ledgerSize(store);
    lines.push(
      `votes: open ${openVoteCount} proposals ${opened.proposals.length} malformed ${ledger.malformedCount} bytes ${size ?? "unknown"}${size !== null && size >= LEDGER_MAX_BYTES ? " full" : ""}`,
    );

    const recent = recentApplies(ledger.records, deps.now.toISOString(), 7);
    for (const apply of recent) {
      lines.push(
        `applied: ${apply.id} ${apply.action} ${apply.target} by ${apply.by} ${apply.at.slice(0, 10)}`,
      );
      for (const evidence of apply.evidence)
        lines.push(
          `  fact (${controlFree(evidence.session)}): ${controlFree(evidence.fact)}`,
        );
      if (apply.abandoned) lines.push("  中断");
      else if (apply.restored) lines.push("  戻した");
      else if (apply.done)
        lines.push(`  戻す: agent-learnings restore ${apply.target}`);
      else lines.push("  適用中");
    }

    const skipped = common.ok
      ? skippedThresholdCount({
          records: ledger.records,
          common: common.value.entries,
          now: deps.now.toISOString(),
        })
      : 0;
    if (skipped > 0) lines.push(`skipped thresholds: ${skipped}`);

    const status = ledgerStatus(ledger.records);
    if (status.inconsistent) {
      lines.push(
        `pending applies: ${status.pending.map((apply) => apply.id).join(", ")}`,
      );
      lines.push(
        "直す: agent-learnings abandon（人だけ。不整合な未完了 apply をすべて閉じる）",
      );
    }
  }

  const reads = countReads([paths.readsLog, paths.codexReadsLog], deps.now);
  lines.push(
    `reads: claude: ${reads.claude} codex: ${reads.codex} unknown: ${reads.unknown}`,
  );
  const metrics = loadMetrics(store, deps.now);
  lines.push(...metricsStatusLines(store, deps, metrics));
  if (
    runs.unreadable +
      metrics.injectionsUnreadable +
      metrics.feedbackUnreadable +
      reads.unreadable >
    0
  )
    lines.push(
      `unreadable log rows (tail): runs ${runs.unreadable} injections ${metrics.injectionsUnreadable} feedback ${metrics.feedbackUnreadable} reads ${reads.unreadable}`,
    );

  const readOnly: string[] = [];
  const candidates = [
    commonFilePath(store),
    ...listNames(paths.repos, /\.md$/).map((n) => join(paths.repos, n)),
  ];
  for (const path of candidates) {
    try {
      if (!lstatSync(path).isFile()) continue;
      const parsed = parseLearningsFile(readFileSync(path, "utf8"));
      if (!parsed.ok || parsed.value.readOnly) readOnly.push(path);
    } catch {
      // common.md が無いなど
    }
  }
  const noPromote = readNoPromote(store);
  if (!noPromote.ok)
    lines.push(
      `no-promote: ${noPromote.reason}（no-promote を直すまで昇格しない）`,
    );
  lines.push(
    readOnly.length > 0
      ? `read-only: ${readOnly.join(", ")}`
      : "read-only: なし",
  );
  return done(0, `${lines.join("\n")}\n`);
}

/** 位置引数のうち、宛先つきの ID（<destination>:L-…）だけを拾う。 */
function sharedReferenceIn(args: readonly string[]): EntryReference | null {
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    const reference = parseEntryReference(arg);
    if (reference !== null) return reference;
  }
  return null;
}

/** 共有（agent-collection）の CLI 依存。通信の実体は設定から作る。 */
function shareDeps(
  deps: RunLearningsCliDeps,
  humanOnly: boolean,
): ShareCliDeps {
  const execution = createShareExecution({
    home: deps.home,
    env: deps.env ?? {},
  });
  return {
    cwd: deps.cwd,
    home: deps.home,
    store: defaultStoreDir(deps.home),
    now: deps.now,
    runGit: deps.runGit,
    human: humanOnly,
    humanFailures: humanCallerFailures(deps),
    ...(execution === undefined ? {} : { execution }),
  };
}

export async function runLearningsCli(
  argv: readonly string[],
  deps: RunLearningsCliDeps,
): Promise<RunLearningsCliResult> {
  const [command, ...rest] = argv;
  // human-only の判定より前に見る。エージェントも promote などの使い方を読めるように。
  // 見るのは argv[0] と argv[1] だけ。後ろまで探すと `--title --help` のように
  // 値の位置にある語を help と誤認して、書き込みの引数エラーを飲み込む
  if (
    command === undefined ||
    command === "help" ||
    command === "--help" ||
    command === "-h" ||
    rest[0] === "--help" ||
    rest[0] === "-h"
  )
    return done(0, USAGE);
  if (
    command !== "show" &&
    rest.some(
      (arg) => arg === "--with-status" || arg.startsWith("--with-status="),
    )
  )
    return fail("--with-status は show でだけ使える");
  const humanOnly = isHumanCaller(deps);
  try {
    switch (command) {
      case "show":
        return runShow(rest, deps);
      case "share":
        return await runShareCli(rest, shareDeps(deps, humanOnly));
      case "path":
        return runPath(rest, deps);
      case "add":
        return await runAdd(rest, deps);
      case "remove": {
        if (sharedReferenceIn(rest) !== null)
          return await runSharedMutation(
            shareDeps(deps, humanOnly),
            "remove",
            rest,
          );
        return await runRemove(rest, deps);
      }
      case "until":
        return await runUntil(rest, deps);
      case "feedback":
        return runFeedback(rest, deps);
      case "vote":
        return await runVotingCommand("vote", rest, deps);
      case "propose":
        return await runVotingCommand("propose", rest, deps);
      case "retire":
        return await runHumanChange("retire", rest, deps);
      case "adopt":
        return await runHumanChange("adopt", rest, deps);
      case "restore":
        return await runHumanChange("restore", rest, deps);
      case "abandon":
        return await runAbandon(rest, deps);
      case "status":
        return runStatus(deps);
      case "init": {
        if (!humanOnly)
          return fail(
            `${HUMAN_ONLY_MESSAGE.trimEnd()} (${humanCallerFailures(deps).join(", ")})`,
          );
        const store = defaultStoreDir(deps.home);
        const initialized = initStore(store, deps.runGit);
        return initialized.ok
          ? done(0, `${store}\n`)
          : fail(initialized.reason);
      }
      case "tag": {
        if (sharedReferenceIn(rest) !== null)
          return await runSharedMutation(
            shareDeps(deps, humanOnly),
            "tag",
            rest,
          );
        return await runTag(rest, deps);
      }
      case "promote":
        if (!humanOnly)
          return fail(
            `${HUMAN_ONLY_MESSAGE.trimEnd()} (${humanCallerFailures(deps).join(", ")})`,
          );
        return await runPromote(rest, deps);
      case "rekey":
        if (!humanOnly)
          return fail(
            `${HUMAN_ONLY_MESSAGE.trimEnd()} (${humanCallerFailures(deps).join(", ")})`,
          );
        return await runRekey(rest, deps);
      default:
        return fail(`unknown command\n${USAGE}`);
    }
  } catch (error) {
    // parseArgs の未知の引数など。使い方を添えて 1 で終わる
    return fail(`${errorMessage(error)}\n${USAGE}`);
  }
}

// 質問も答えも制御端末（/dev/tty）を通す。stdin を読むと `yes |` で通せてしまう。
// 制御端末が無い（detached の子プロセスなど）か開けなければ false
export async function confirmOnDevTty(message: string): Promise<boolean> {
  let fd: number;
  try {
    fd = openSync("/dev/tty", constants.O_RDWR);
  } catch {
    return false;
  }
  try {
    writeSync(fd, message);
    const buffer = Buffer.alloc(64);
    let answer = "";
    while (!answer.includes("\n") && answer.length < 64) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      answer += buffer.subarray(0, n).toString("utf8");
    }
    return answer.split("\n")[0]?.trim().toLowerCase() === "y";
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

if (import.meta.main) {
  const envNames = Object.keys(process.env);
  const { sessionId, voteReader } = detectVotingIdentity(process.env);
  const result = await runLearningsCli(process.argv.slice(2), {
    cwd: process.cwd(),
    home: getHomeDir(),
    now: new Date(),
    readerEnv: process.env["AGENT_LEARNINGS_READER"],
    isTty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    agentEnv: hasAgentEnv(Object.keys(process.env)),
    stdinTty: process.stdin.isTTY === true,
    stdoutTty: process.stdout.isTTY === true,
    feedbackReader: detectFeedbackReader(Object.keys(process.env)),
    sessionId,
    voteReader,
    workerEnv: process.env["AGENT_LEARNINGS_WORKER"] === "1",
    lockWaitMs: 10_000,
    runGit,
    confirm: confirmOnDevTty,
    env: process.env,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  // Not process.exit(): see docs/decisions/0002 (no-process-exit under hooks/).
  process.exitCode = result.exitCode;
}
