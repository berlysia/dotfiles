import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { RunGit } from "../../run-git.ts";
import {
  EMPTY_PAYLOAD_HASH,
  captureJournalChanges,
  discardJournalEntry,
  ensureMachineId,
  journalFilePath,
  payloadHashOf,
  readCommittedJournalTransactions,
  resolveRouteForRepoKey,
  resolveWriteRoute,
  scanJournal,
} from "../../agent-collection/journal.ts";
import { PROPOSAL_DIR } from "../../agent-collection/migrate.ts";
import type {
  Channel,
  RouteDecision,
  SharedEntryPayload,
} from "../../agent-collection/types.ts";
import {
  COMMON_KEY,
  RETIRED_KEY,
  parseLearningsFile,
  serializeLearningsFile,
  type LearningEntry,
  type LearningsFile,
  type Parsed,
} from "./learnings-file.ts";
import { keyToFileName } from "../../repo-key.ts";
import type { JournalOperation } from "../../agent-collection/types.ts";
import type { FeedbackReader } from "./metrics.ts";

export type StorePaths = {
  store: string;
  state: string;
  repos: string;
  common: string;
  codex: string;
  inbox: string;
  rejected: string;
  readsLog: string;
  codexReadsLog: string;
  injectionsLog: string;
  feedbackLog: string;
  codexFeedbackLog: string;
  queue: string;
  processing: string;
  failed: string;
  processed: string;
  runsLog: string;
  repeatsLog: string;
  orphanJournals: string;
  orphanJournalsLog: string;
  workerLock: string;
  workerCwd: string;
};

export function storePaths(store: string): StorePaths {
  const state = join(store, ".state");
  const codex = join(state, "codex");
  return {
    store,
    state,
    repos: join(store, "repos"),
    common: join(store, "common.md"),
    codex,
    inbox: join(codex, "inbox"),
    // Codex の writable_roots の外に置く。Codex が拒否の記録を書き換えられないように
    rejected: join(state, "rejected"),
    readsLog: join(state, "reads.log"),
    codexReadsLog: join(codex, "reads.log"),
    injectionsLog: join(state, "injections.log"),
    feedbackLog: join(state, "feedback.log"),
    // Codex の sandbox が書ける側。Claude 側の feedback.log を Codex が書き換えられないように分ける
    codexFeedbackLog: join(codex, "feedback.log"),
    queue: join(state, "queue"),
    processing: join(state, "processing"),
    failed: join(state, "failed"),
    processed: join(state, "processed.json"),
    runsLog: join(state, "runs.log"),
    repeatsLog: join(state, "repeats.log"),
    orphanJournals: join(state, "orphan-journals"),
    orphanJournalsLog: join(state, "orphan-journals.log"),
    workerLock: join(state, "worker.lock"),
    workerCwd: join(state, "worker-cwd"),
  };
}

// plan-1 で作った store には無い、queue 系のディレクトリを足す（enqueue と worker の開始時に呼ぶ）
export function ensureStateDirs(store: string): void {
  const paths = storePaths(store);
  for (const dir of [
    paths.state,
    paths.queue,
    paths.processing,
    paths.failed,
    paths.workerCwd,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function defaultStoreDir(home: string): string {
  return join(home, ".local/share/agent-learnings");
}

export function repoFilePath(store: string, key: string): string {
  return join(store, "repos", keyToFileName(key));
}

export function commonFilePath(store: string): string {
  return join(store, "common.md");
}

export function writeFileSyncAtomic(
  path: string,
  content: string,
  mode: number,
): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, path);
}

export const storeGitArgs = (
  store: string,
  args: readonly string[],
): string[] => [
  "--git-dir",
  join(store, ".git"),
  "--work-tree",
  store,
  ...args,
];

const AUTHOR = [
  "-c",
  "user.name=agent-learnings",
  "-c",
  "user.email=agent-learnings@localhost",
];

export type OrphanJournalReason =
  | "payload-missing"
  | "payload-hash-mismatch"
  | "entry-still-present";

export type OrphanJournalMove = {
  transactionId: string;
  reason: OrphanJournalReason;
};

/** 未確定の journal が提案 snapshot を持つか（work tree と HEAD の両方を見る）。 */
function hasProposalSnapshot(
  store: string,
  transactionId: string,
  runGit: RunGit,
): boolean {
  const relative = `${PROPOSAL_DIR}/${transactionId}.json`;
  if (existsSync(join(store, relative))) return true;
  const listed = runGit(
    storeGitArgs(store, [
      "ls-tree",
      "-r",
      "--name-only",
      "HEAD",
      "--",
      relative,
    ]),
    store,
  );
  return (
    listed.ok &&
    listed.stdout.split("\n").some((line) => line.trim() === relative)
  );
}

/**
 * journal の指す本文が work tree に無い（または hash が違う）理由を返す。
 * 一致していれば null。collect-local の readPayload と同じ照合を work tree の
 * ファイルへ適用する（entry が無い・until 付きは payload 無し、hash 不一致は別）。
 */
function orphanJournalReason(
  entry: {
    localId: string;
    payloadHash: string;
  },
  entries: readonly LearningEntry[],
): OrphanJournalReason | null {
  const bodyEntry = entries.find((value) => value.id === entry.localId);
  if (entry.payloadHash === EMPTY_PAYLOAD_HASH)
    return bodyEntry === undefined ? null : "entry-still-present";
  if (bodyEntry === undefined || hasUntil(bodyEntry)) return "payload-missing";
  return payloadHashOf(sharedPayloadOf(bodyEntry)) === entry.payloadHash
    ? null
    : "payload-hash-mismatch";
}

/**
 * body の変更が work tree に無い未確定 journal を `.state/orphan-journals/` へ
 * 移す（削除しない）。確定済み・unrouted・提案 snapshot 付きは動かさない。
 * journal・HEAD・body を読めない場合は、その journal だけを対象から外して続ける。
 */
export function sweepOrphanJournals(
  store: string,
  runGit: RunGit,
): readonly OrphanJournalMove[] {
  const journal = scanJournal(store);
  if (!journal.ok) return [];
  const committed = readCommittedJournalTransactions(store, runGit);
  if (!committed.ok) return [];
  const paths = storePaths(store);
  const moved: OrphanJournalMove[] = [];
  for (const entry of journal.entries) {
    if (entry.route.kind !== "routed") continue;
    if (committed.transactions.has(entry.transactionId)) continue;
    if (hasProposalSnapshot(store, entry.transactionId, runGit)) continue;
    const body = readLearnings(store, entry.repoKey);
    if (!body.ok) continue;
    const reason = orphanJournalReason(entry, body.value.entries);
    if (reason === null) continue;
    const source = journalFilePath(store, entry.transactionId);
    if (source === null) continue;
    try {
      mkdirSync(paths.orphanJournals, { recursive: true, mode: 0o700 });
      renameSync(
        source,
        join(paths.orphanJournals, `${entry.transactionId}.json`),
      );
    } catch {
      continue;
    }
    appendLogLines(
      paths.orphanJournalsLog,
      JSON.stringify({ transactionId: entry.transactionId, reason }),
    );
    moved.push({ transactionId: entry.transactionId, reason });
  }
  return moved;
}

export function commitStore(
  store: string,
  message: string,
  runGit: RunGit,
  options: { skipOrphanSweep?: boolean } = {},
): { ok: true; committed: boolean } | { ok: false; reason: string } {
  if (!existsSync(join(store, ".git")))
    return { ok: false, reason: "no git repository" };
  if (options.skipOrphanSweep !== true) sweepOrphanJournals(store, runGit);
  if (!runGit(storeGitArgs(store, ["add", "-A", "--", "."]), store).ok)
    return { ok: false, reason: "commit failed" };
  const status = runGit(storeGitArgs(store, ["status", "--porcelain"]), store);
  if (!status.ok) return { ok: false, reason: "commit failed" };
  if (status.stdout === "") return { ok: true, committed: false };
  const commit = runGit(
    storeGitArgs(store, [...AUTHOR, "commit", "-q", "-m", message]),
    store,
  );
  return commit.ok
    ? { ok: true, committed: true }
    : { ok: false, reason: "commit failed" };
}

// push していない commit のうち最も古いものの時刻。upstream が無ければ null
export function oldestUnpushedCommitTime(
  store: string,
  runGit: RunGit,
): Date | null {
  const upstream = runGit(
    storeGitArgs(store, ["rev-parse", "--abbrev-ref", "@{u}"]),
    store,
  );
  if (!upstream.ok) return null;
  const log = runGit(
    storeGitArgs(store, ["log", "@{u}..HEAD", "--format=%ct"]),
    store,
  );
  if (!log.ok || log.stdout === "") return null;
  const times = log.stdout
    .split("\n")
    .map(Number)
    .filter((n) => Number.isFinite(n));
  return times.length === 0 ? null : new Date(Math.min(...times) * 1000);
}

export function initStore(
  store: string,
  runGit: RunGit,
): { ok: true; created: boolean } | { ok: false; reason: string } {
  const paths = storePaths(store);
  try {
    for (const dir of [
      store,
      paths.repos,
      paths.state,
      paths.inbox,
      paths.rejected,
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    ensureStateDirs(store);
    chmodSync(store, 0o700);
    let created = false;
    if (!existsSync(join(store, ".git"))) {
      if (!runGit(["init", "-q"], store).ok)
        return { ok: false, reason: "git init failed" };
      created = true;
    }
    for (const [name, content] of [
      ["no-promote", "local/*\n"],
      [".gitignore", ".state/\n"],
    ] as const) {
      const path = join(store, name);
      if (!existsSync(path)) {
        writeFileSync(path, content, { mode: 0o600 });
        created = true;
      }
    }
    if (created) {
      const committed = commitStore(
        store,
        "chore: initialize agent-learnings store",
        runGit,
        { skipOrphanSweep: true },
      );
      if (!committed.ok) return committed;
    }
    return { ok: true, created };
  } catch (error) {
    return { ok: false, reason: `init failed: ${(error as Error).message}` };
  }
}

// repos/ が symlink、または store の外を指していれば拒否する（store の外への読み書きを防ぐ）
function checkReposDir(store: string): string | null {
  return checkStoreSubdir(store, "repos");
}

// archive/ も repos/ と同じ検査をかける
function checkArchiveDir(store: string): string | null {
  return checkStoreSubdir(store, "archive");
}

function checkStoreSubdir(store: string, name: string): string | null {
  const repos = join(store, name);
  let stat;
  try {
    stat = lstatSync(repos);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return `${name} unreadable`;
  }
  if (stat.isSymbolicLink()) return `${name} is a symlink`;
  try {
    if (realpathSync(repos) !== `${realpathSync(store)}/${name}`)
      return `${name} escapes the store`;
  } catch {
    return `${name} unreadable`;
  }
  return null;
}

function filePathFor(store: string, key: string): string {
  if (key === COMMON_KEY) return commonFilePath(store);
  if (key === RETIRED_KEY) return join(store, "retired.md");
  return repoFilePath(store, key);
}

export function readLearnings(store: string, key: string): Parsed {
  if (key !== COMMON_KEY && key !== RETIRED_KEY) {
    const problem = checkReposDir(store);
    if (problem !== null) return { ok: false, reason: problem };
  }
  return readLearningsAt(filePathFor(store, key), key);
}

function readLearningsAt(path: string, key: string): Parsed {
  let text: string;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile())
        return { ok: false, reason: "not a regular file" };
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      return {
        ok: true,
        value: { format: 2, key, readOnly: false, entries: [] },
      };
    if (code === "ELOOP")
      return { ok: false, reason: "symlinked learnings file" };
    return {
      ok: false,
      reason: `cannot read learnings file: ${code ?? "unknown"}`,
    };
  }
  const parsed = parseLearningsFile(text);
  if (!parsed.ok) return parsed;
  if (parsed.value.format !== 0 && parsed.value.key !== key)
    return { ok: false, reason: "header key mismatch" };
  return parsed;
}

export function writeLearnings(
  store: string,
  file: LearningsFile,
): { ok: true } | { ok: false; reason: string } {
  if (file.readOnly) return { ok: false, reason: "read-only file" };
  if (file.key !== COMMON_KEY && file.key !== RETIRED_KEY) {
    const problem = checkReposDir(store);
    if (problem !== null) return { ok: false, reason: problem };
  }
  try {
    writeFileSyncAtomic(
      filePathFor(store, file.key),
      serializeLearningsFile(file),
      0o600,
    );
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `write failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`,
    };
  }
}

// 上限を超えて追い出した学びの置き場。repo のファイルの分は archive/<repo のファイル名>、
// common の分は archive/common.md。通常の learnings ファイルと同じ形式で、件数の上限は無い
export function archiveFilePath(store: string, key: string): string {
  return join(
    store,
    "archive",
    key === COMMON_KEY ? "common.md" : keyToFileName(key),
  );
}

// archive を読む。無ければ空。repos と同じ検査（symlink でない、実パスが store の中）を通す
export function readArchive(store: string, key: string): Parsed {
  const problem = checkArchiveDir(store);
  if (problem !== null) return { ok: false, reason: problem };
  return readLearningsAt(archiveFilePath(store, key), key);
}

// 追い出した entry を archive の末尾に足す。同じ id がすでにあれば足さない（先に載った版を残す）。
// 足すものが無ければ何も書かず、archive も作らない
export function appendToArchive(
  store: string,
  key: string,
  evicted: readonly LearningEntry[],
): { ok: true } | { ok: false; reason: string } {
  if (evicted.length === 0) return { ok: true };
  const problem = checkArchiveDir(store);
  if (problem !== null) return { ok: false, reason: problem };
  const current = readLearningsAt(archiveFilePath(store, key), key);
  if (!current.ok) return { ok: false, reason: `archive: ${current.reason}` };
  if (current.value.readOnly)
    return { ok: false, reason: "archive: read-only file" };
  const taken = new Set(current.value.entries.map((e) => e.id));
  const added = evicted.filter((e) => {
    if (taken.has(e.id)) return false;
    taken.add(e.id);
    return true;
  });
  if (added.length === 0) return { ok: true };
  try {
    mkdirSync(join(store, "archive"), { recursive: true, mode: 0o700 });
    // mkdir の後に差し替えられても、書く前にもう一度確かめる
    const again = checkArchiveDir(store);
    if (again !== null) return { ok: false, reason: again };
    writeFileSyncAtomic(
      archiveFilePath(store, key),
      serializeLearningsFile({
        ...current.value,
        entries: [...current.value.entries, ...added],
      }),
      0o600,
    );
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `archive write failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`,
    };
  }
}

// 追い出しが起きうる書き込みの口。archive を先に書き、成功したときだけ active を書く。
// archive が失敗したら active は変えない。active が落ちても archive には先に載っていて、
// 次の追い出しで同じ id は足されない（重複が残る側に倒れる）。追い出しが 0 件なら writeLearnings と同じ
export function writeLearningsWithArchive(
  store: string,
  file: LearningsFile,
  evicted: readonly LearningEntry[],
): { ok: true } | { ok: false; reason: string } {
  if (file.readOnly) return { ok: false, reason: "read-only file" };
  const archived = appendToArchive(store, file.key, evicted);
  if (!archived.ok) return archived;
  return writeLearnings(store, file);
}

// ---- plan-2: 確定した変更の journal への対応付け --------------------------------
//
// 本文の変更と journal を同じ store commit に入れる。journal の作成に失敗したら
// 完了扱いにせず、元の学びを保持して理由を返す（呼出側は body を書く前に呼ぶ）。
// common の変更は配送用 journal に入れない（cwd から common の宛先を推定しない）。

export type ShareEntryMutation = {
  /** remove / evict / promote / rekey では変更前の entry を渡す。 */
  entry: LearningEntry;
  operation: JournalOperation;
  move?: { fromRepoKey: string; toRepoKey: string };
};

export type ShareCaptureResult =
  | { ok: true; transactionIds: readonly string[] }
  | { ok: false; reason: string };

export type ShareCaptureInput = {
  store: string;
  home: string;
  repoKey: string;
  mutations: readonly ShareEntryMutation[];
  channel?: Channel;
  /** origin から厳密に route を決めるとき（CLI）。無ければ repoKey から決める。 */
  cwd?: string;
  /** 確定済み journal の判別に使う（retry の再利用と削除の安全のため必須）。 */
  runGit: RunGit;
  targetSharedId?: string | null;
  expectedRevision?: number | null;
};

// until を持つ学びは配送しない（期限つきの学びは受信側に期限を伝える手段がなく、
// 受信側で期限なしの学びとして残ってしまうため）。add・update・remove のどれも対象外
const hasUntil = (entry: LearningEntry): boolean =>
  entry.extra.some(([key]) => key === "until");

/** 共有 event の payload は本文の title/body/on/src/why/updated だけを持つ。 */
export function sharedPayloadOf(entry: LearningEntry): SharedEntryPayload {
  const extra = new Map(entry.extra);
  return {
    title: entry.title,
    body: entry.body,
    on: extra.get("on") ?? null,
    src: extra.get("src") ?? null,
    why: extra.get("why") ?? null,
    updated: entry.updated,
  };
}

/** 確定 commit の blob から 1 entry の payload を読む（collect-local へ注入する）。 */
export function committedEntryPayload(input: {
  repoKey: string;
  localId: string;
  bytes: Uint8Array;
}): SharedEntryPayload | null {
  const parsed = parseLearningsFile(Buffer.from(input.bytes).toString("utf8"));
  if (!parsed.ok) return null;
  if (parsed.value.format !== 0 && parsed.value.key !== input.repoKey)
    return null;
  const entry = parsed.value.entries.find(
    (value) => value.id === input.localId,
  );
  return entry === undefined || hasUntil(entry) ? null : sharedPayloadOf(entry);
}

// seen・評価ログは共有しない。本文に関わる差だけを mutation にする。
function sameSharedPayload(left: LearningEntry, right: LearningEntry): boolean {
  const a = sharedPayloadOf(left);
  const b = sharedPayloadOf(right);
  return (
    a.title === b.title &&
    a.body === b.body &&
    a.on === b.on &&
    a.src === b.src &&
    a.why === b.why &&
    a.updated === b.updated
  );
}

/**
 * 書き込み前後の entry 集合から mutation を求める。evict された ID は
 * remove と区別できないので excluded で除く（呼出側が evictedEntries を渡す）。
 */
export function diffEntryMutations(
  before: readonly LearningEntry[],
  after: readonly LearningEntry[],
  options: { excluded?: ReadonlySet<string> } = {},
): ShareEntryMutation[] {
  const excluded = options.excluded ?? new Set<string>();
  const next = new Map(after.map((entry) => [entry.id, entry]));
  const previous = new Map(before.map((entry) => [entry.id, entry]));
  const mutations: ShareEntryMutation[] = [];
  for (const entry of before) {
    if (excluded.has(entry.id)) continue;
    const kept = next.get(entry.id);
    if (kept === undefined) {
      mutations.push({ entry, operation: "remove" });
      continue;
    }
    if (!sameSharedPayload(entry, kept))
      mutations.push({ entry: kept, operation: "update" });
  }
  for (const entry of after) {
    if (previous.has(entry.id) || excluded.has(entry.id)) continue;
    mutations.push({ entry, operation: "add" });
  }
  return mutations;
}

/** journal の route を決める。route が決まらない変更は unrouted として残す。 */
function decisionForCapture(
  input: ShareCaptureInput,
  channel: Channel,
): RouteDecision {
  return input.cwd !== undefined && input.runGit !== undefined
    ? resolveWriteRoute({
        home: input.home,
        channel,
        cwd: input.cwd,
        runGit: input.runGit,
      })
    : resolveRouteForRepoKey({
        home: input.home,
        channel,
        repoKey: input.repoKey,
      });
}

/**
 * 確定する repo の学び変更を journal に書く。common と空の変更は対象外。
 * 戻り値の transactionIds は body の書き込みに失敗したときに取り消す。
 */
export function captureRepoLearningsChange(
  input: ShareCaptureInput,
): ShareCaptureResult {
  // common は配送対象外。mutation が 0 件でも journal の健全性は確かめる
  // （journal を残せない store では本文を変えない。fail closed）。
  if (input.repoKey === COMMON_KEY) return { ok: true, transactionIds: [] };
  const channel: Channel = input.channel ?? "learnings";
  const machine = ensureMachineId(input.store);
  if (!machine.ok) return { ok: false, reason: machine.reason };
  sweepOrphanJournals(input.store, input.runGit);
  const committed = readCommittedJournalTransactions(input.store, input.runGit);
  if (!committed.ok) return { ok: false, reason: committed.reason };
  const decision = decisionForCapture(input, channel);
  const captured = captureJournalChanges(
    {
      store: input.store,
      machineId: machine.machineId,
      repoKey: input.repoKey,
      channel,
      decision,
      committedTransactions: committed.transactions,
      targetSharedId: input.targetSharedId ?? null,
      expectedRevision: input.expectedRevision ?? null,
    },
    input.mutations
      .filter((mutation) => !hasUntil(mutation.entry))
      .map((mutation) => ({
        localId: mutation.entry.id,
        operation: mutation.operation,
        payload:
          mutation.operation === "remove"
            ? null
            : sharedPayloadOf(mutation.entry),
        move: mutation.move ?? null,
      })),
  );
  return captured.ok
    ? {
        ok: true,
        transactionIds: captured.transactions.map((t) => t.entry.transactionId),
      }
    : { ok: false, reason: captured.reason };
}

/**
 * body の書き込みに失敗したとき、work tree に残した *未確定* journal だけを取り消す。
 * 確定済みの journal は削除しない（履歴から配送の根拠が消える）。判定できないときは
 * 何も消さない（fail closed）。
 */
export function discardJournalTransactions(
  store: string,
  transactionIds: readonly string[],
  runGit: RunGit,
): void {
  const committed = readCommittedJournalTransactions(store, runGit);
  if (!committed.ok) return;
  for (const transactionId of transactionIds) {
    if (committed.transactions.has(transactionId)) continue;
    discardJournalEntry(store, transactionId);
  }
}

export const LOG_MAX_BYTES = 1024 * 1024;
// 回転されないまま増え続けても、ここで書き込みを止めてディスクを埋めさせない
export const LOG_HARD_MAX_BYTES = 4 * 1024 * 1024;

// 書き先の決定はここ 1 か所
export function feedbackLogPathFor(
  store: string,
  reader: FeedbackReader,
): string {
  const paths = storePaths(store);
  return reader === "codex" ? paths.codexFeedbackLog : paths.feedbackLog;
}

// 読む対象の決定はここ 1 か所。Claude と Codex の注入は同じファイルに書く（行の reader で区別する）。
// Codex の sandbox は `.state/` を書けず、hook は sandbox の外で走るので、Codex のエージェントは
// このファイルに行を足せない。別ファイルにすると受理の根拠が増えるだけで守りは変わらない
export function injectionLogPaths(store: string): string[] {
  return [storePaths(store).injectionsLog];
}

// 1 回の write で複数行を書く。先頭に改行を 1 つ足すのは、前の write が行の途中で切れていても
// 次の行がその断片と融合しないため（空行は読む側が捨てる）。失敗は例外にせず false
export function appendLogLines(
  path: string,
  text: string,
  write: (fd: number, data: Buffer) => number = (fd, data) =>
    writeSync(fd, data),
): boolean {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
  } catch {
    return false;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size >= LOG_HARD_MAX_BYTES) return false;
    const data = Buffer.from(`\n${text}`, "utf8");
    return write(fd, data) === data.length;
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 閉じられなくても記録の成否には関係しない
    }
  }
}

// 末尾 maxBytes だけを読む。Codex が書き換えられるファイルなので symlink・FIFO を辿らない
export function readLogTailInfo(
  path: string,
  maxBytes: number,
): { text: string; truncated: boolean } | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const n = readSync(
        fd,
        buffer,
        offset,
        length - offset,
        stat.size - length + offset,
      );
      if (n === 0) break;
      offset += n;
    }
    return {
      text: buffer.subarray(0, offset).toString("utf8"),
      truncated: stat.size > maxBytes,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export const readLogTail = (path: string, maxBytes: number): string | null =>
  readLogTailInfo(path, maxBytes)?.text ?? null;

// `show` の呼び出し記録を 1 行足す。回転はしない（worker が lock の中で rotateLogs で行う）
export function appendReadLog(
  path: string,
  record: { at: Date; reader: string; repoKey: string },
): void {
  try {
    const reader =
      record.reader === "claude" || record.reader === "codex"
        ? record.reader
        : "unknown";
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(
        fd,
        `${JSON.stringify({ at: record.at.toISOString(), reader, repoKey: record.repoKey })}\n`,
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    // 記録できなくても show は成功させる
  }
}

// 1MB を超えた runs.log・reads.log・codex/reads.log を `.1` に回す。store lock の中から呼ぶ
export function rotateLogs(store: string): void {
  const paths = storePaths(store);
  for (const path of [
    paths.runsLog,
    paths.readsLog,
    paths.codexReadsLog,
    paths.injectionsLog,
    paths.feedbackLog,
    paths.codexFeedbackLog,
    paths.orphanJournalsLog,
    paths.repeatsLog,
  ]) {
    try {
      // FIFO を開いて worker が lock を握ったまま止まらないよう O_NONBLOCK と通常ファイルの確認を付ける
      const fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let size: number;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) continue;
        size = stat.size;
      } finally {
        closeSync(fd);
      }
      if (size > LOG_MAX_BYTES) renameSync(path, `${path}.1`);
    } catch {
      // 無いログは回さない
    }
  }
}
