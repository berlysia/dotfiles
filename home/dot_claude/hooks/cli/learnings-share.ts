/**
 * `agent-learnings share`: 共有（learnings の collection）を明示的に操作する名前空間。
 *
 * - 通信するのは collect / send / receive / process / merge --apply だけで、
 *   status・route・conflicts・migrate（既定の dry-run）は通信しない。
 * - 状態を読むだけで machine ID を作らない。作るのは書く操作（send・collect・
 *   migrate --apply）だけ。
 * - 共有 entry への in-place な変更（withdraw / restore / propose）は、宛先と
 *   revision を固定した提案 event を残す保存先が base に無いため、書かずに保留を返す
 *   （ローカル ID への update/remove に読み替えない）。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  resolveAuthToken,
  verifyDestination,
  type AuthDeps,
  type AuthGhCall,
  type AuthGhOutcome,
} from "../lib/agent-collection/auth.ts";
import { runGhtkn } from "../lib/agent-collection/ghtkn.ts";
import { readCachedGeneration } from "../lib/agent-collection/effective-view.ts";
import {
  formatEntryReference,
  parseEntryReference,
} from "../lib/agent-collection/entry-reference.ts";
import {
  resolveCatalogAlias,
  type CatalogEntry,
} from "../lib/agent-collection/catalog-format.ts";
import {
  buildCatalogTreeRecords,
  collectDestination,
} from "../lib/agent-collection/collector.ts";
import {
  collectLocal,
  type ProposalSnapshotRead,
} from "../lib/agent-collection/collect-local.ts";
import { collectionEventHash } from "../lib/agent-collection/events.ts";
import {
  createGitTransport,
  MAX_LISTED_INBOXES,
  type TransportRunGit,
} from "../lib/agent-collection/git-transport.ts";
import { loadCollectionConfig } from "../lib/agent-collection/config.ts";
import {
  checkPathContainment,
  EMPTY_PAYLOAD_HASH,
  ensureMachineId,
  machineIdPath,
  nodeConfigIo,
  payloadHashOf,
  readCommittedJournalTransactions,
  readStreamPosition,
  resolveRouteForRepoKey,
  resolveWriteRoute,
  scanJournal,
  writeJournalEntry,
} from "../lib/agent-collection/journal.ts";
import { planCatalogMerge } from "../lib/agent-collection/merge.ts";
import {
  applyMigration,
  buildPutEvent,
  commitPaths,
  readWorkTreeSnapshot,
  headCommitOf,
  planMigration,
  PROPOSAL_DIR,
  readCommittedSnapshot,
  snapshotCommit,
  writeSnapshot,
  type MigrationEntry,
  type MigrationPlan,
} from "../lib/agent-collection/migrate.ts";
import {
  acquireDestinationLock,
  listPendingEventIds,
  movePendingToRejected,
  movePendingToSent,
  outboxPaths,
  readPendingEvent,
  readSentRecord,
  readRejectedRecord,
  recoverDestinationLock,
  releaseDestinationLock,
  writeOutboxEvent,
  type OutboxPaths,
} from "../lib/agent-collection/outbox.ts";
import { receiveCatalog } from "../lib/agent-collection/receive.ts";
import {
  sendPending,
  type SendEventOutcome,
} from "../lib/agent-collection/send.ts";
import {
  buildCollectionStatus,
  credentialsNextLine,
  readDestinationStatus,
  renderCollectionStatus,
} from "../lib/agent-collection/status.ts";
import {
  LEARNINGS_CATALOG_BRANCH,
  MAX_EVENTS_PER_RUN,
  UUID_PATTERN,
  type CollectionEvent,
  type CollectionGitTransport,
  type CollectionJournalEntry,
  type SharedEntryPayload,
  type SourceEntry,
  type DestinationRef,
  type RouteDecision,
  type TokenAuthProfile,
} from "../lib/agent-collection/types.ts";
import {
  committedEntryPayload,
  readLearnings,
  storeGitArgs,
  storePaths,
  sweepOrphanJournals,
} from "../lib/agent-learnings/core/store.ts";
import { withStoreLock } from "../lib/agent-learnings/core/lock.ts";
import {
  validateBody,
  validateTitle,
} from "../lib/agent-learnings/core/entry-text.ts";
import {
  isValidRepoKey,
  keyToFileName,
  resolveRepoKey,
} from "../lib/repo-key.ts";
import { parseLearningsFile } from "../lib/agent-learnings/core/learnings-file.ts";
import {
  formatTriggers,
  parseTriggers,
} from "../lib/agent-learnings/core/triggers.ts";
import { heaviestExit, syncDestination } from "../lib/agent-collection/sync.ts";
import type { RunGit } from "../lib/run-git.ts";

export type ShareCliResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

/** 通信を伴う操作の境界。テストは偽の transport と authorize を渡す。 */
export type ShareExecution = {
  transport: CollectionGitTransport;
  authorize: (
    destination: DestinationRef,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
};

export type ShareCliDeps = {
  cwd: string;
  home: string;
  store: string;
  now: Date;
  runGit: RunGit;
  /** 人が端末から実行しているか（process・migrate --apply・merge --apply に要る）。 */
  human: boolean;
  humanFailures?: readonly string[];
  /** 未指定は通信できない（ネットワーク操作は exit 2 で未完了）。 */
  execution?: ShareExecution;
};

const done = (exitCode: number, stdout = "", stderr = ""): ShareCliResult => ({
  exitCode,
  stdout,
  stderr,
});

const fail = (message: string, exitCode = 1): ShareCliResult =>
  done(exitCode, "", `${message}\n`);

/**
 * 宛先の検証に失敗したときの結果。未完了（2）で止め、理由は資格情報の理由コード
 * だけで示す。ghtkn の失敗には、その場で打てる次の一手（固定の 1 行）を添える。
 */
const unauthorized = (reason: string): ShareCliResult => {
  const next = credentialsNextLine(reason);
  return done(
    2,
    "",
    `宛先を検証できない（${reason}）\n${next === null ? "" : `${next}\n`}`,
  );
};

const USAGE = [
  "usage: agent-learnings share <command>",
  "  status [--cwd DIR]      route・宛先・pending・sent・採用・保留（読むだけ）",
  "  route [--cwd DIR]       この repo の宛先判定（通信しない）",
  "  conflicts               採用の conflict・rejected・deferred（読むだけ）",
  "  receive                 宛先の catalog を取得して cache を入れ替える",
  "  collect                 journal を outbox へ（明示実行。cron ではない）",
  "  send                    outbox の pending を inbox へ送る",
  "  process                 collect → receive を順に行う",
  "  sync                    通信が有効な宛先ごとに collect → send → process → receive（hook から detached で呼ぶ）",
  "  migrate [--apply] [--archive] [--destination=ID]",
  "                          既存 store の学びを共有へ移行（既定は active のみ dry-run）",
  "  merge --source=D:L-… --target=D:L-… --source-revision=N --target-revision=N [--apply]",
  "                          明示 merge（既定は計画の表示だけ）",
  "  withdraw|restore <D:L-…> --revision=N",
  "  propose <D:L-…> --revision=N [--title=T] [--body=B] [--on=TRIGGER]...",
  "                          共有 entry への提案を journal+snapshot で 1 commit に保存する（人だけ）",
].join("\n");

const DESTINATION_FLAGS = {
  cwd: { type: "string" },
  destination: { type: "string" },
  json: { type: "boolean" },
} as const;

type Parsed = {
  values: Readonly<
    Record<string, string | boolean | readonly string[] | undefined>
  >;
  positionals: readonly string[];
};

function parse(
  args: readonly string[],
  options: Record<string, { type: "string" | "boolean"; multiple?: boolean }>,
  allowPositionals: boolean,
): Parsed | null {
  try {
    const parsed = parseArgs({
      args: [...args],
      options,
      allowPositionals,
      strict: true,
    });
    return {
      values: parsed.values as Record<
        string,
        string | boolean | readonly string[] | undefined
      >,
      positionals: parsed.positionals,
    };
  } catch {
    return null;
  }
}

const stringOf = (
  values: Parsed["values"],
  key: string,
): string | undefined => {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
};

const boolOf = (values: Parsed["values"], key: string): boolean =>
  values[key] === true;

/** 複数指定の値を配列にする（boolean は混ぜない）。 */
const listOf = (values: Parsed["values"], key: string): readonly string[] => {
  const value = values[key];
  if (Array.isArray(value))
    return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
};

/** cwd か repoKey から route を決める（通信しない。machine ID も作らない）。 */
function routeOf(
  deps: ShareCliDeps,
  cwd: string | undefined,
  repoKey: string | undefined,
): RouteDecision {
  if (repoKey !== undefined)
    return resolveRouteForRepoKey({
      home: deps.home,
      channel: "learnings",
      repoKey,
      io: nodeConfigIo(),
    });
  return resolveWriteRoute({
    home: deps.home,
    channel: "learnings",
    cwd: cwd ?? deps.cwd,
    runGit: deps.runGit,
    io: nodeConfigIo(),
  });
}

function routeForDestination(
  deps: ShareCliDeps,
  destinationId: string,
): RouteDecision | null {
  const loaded = loadCollectionConfig({ home: deps.home, io: nodeConfigIo() });
  if (!loaded.ok) return null;
  const destination = loaded.config.destinations.find(
    (entry) => entry.id === destinationId,
  );
  if (destination === undefined || destination.learningsRepo === null)
    return null;
  return {
    kind: "routed",
    sourceRepo: "",
    destination: {
      id: destination.id,
      repo: destination.learningsRepo,
      authProfile: destination.authProfile,
      policyHash: destination.policyHash,
    },
  };
}

/**
 * status / conflicts の対象。--destination が今の cwd の宛先と同じなら cwd の route
 * （source が分かる）をそのまま使い、違うときだけ宛先 ID から引く。
 */
function routeForStatus(
  deps: ShareCliDeps,
  cwd: string | undefined,
  destinationId: string | undefined,
): RouteDecision | null {
  const fromCwd = routeOf(deps, cwd, undefined);
  if (destinationId === undefined) return fromCwd;
  if (fromCwd.kind === "routed" && fromCwd.destination.id === destinationId)
    return fromCwd;
  return routeForDestination(deps, destinationId);
}

/**
 * 公開の直前に、J1 の宛先検証と現在の設定（repo/authProfile/policy/learningsEnabled）を
 * 毎回やり直す transport。collector が await を挟んでいても古い判断で publish しない。
 */
function guardedTransport(
  deps: ShareCliDeps,
  execution: ShareExecution,
  destination: DestinationRef,
  sources?: readonly string[],
): CollectionGitTransport {
  const initial = routeOf(deps, undefined, undefined);
  const sourceRepos =
    sources ??
    (initial.kind === "routed" && initial.destination.id === destination.id
      ? [initial.sourceRepo]
      : []);
  return {
    readRef: (request) => execution.transport.readRef(request),
    listInboxes: (request) => execution.transport.listInboxes(request),
    readTree: (request) => execution.transport.readTree(request),
    publishTree: async (request) => {
      const verified = await execution.authorize(destination);
      if (!verified.ok) return { ok: false, error: { kind: "auth" } };
      const fresh = recheckDestination(deps, destination);
      if (!fresh.ok) return { ok: false, error: { kind: "auth" } };
      for (const sourceRepo of sourceRepos) {
        const route = resolveRouteForRepoKey({
          home: deps.home,
          channel: "learnings",
          repoKey: sourceRepo,
          io: nodeConfigIo(),
        });
        if (
          route.kind !== "routed" ||
          route.destination.id !== destination.id ||
          route.destination.policyHash !== destination.policyHash
        )
          return { ok: false, error: { kind: "auth" } };
      }
      return execution.transport.publishTree(request);
    },
  };
}

const UUID_PATTERN_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const routedOf = (
  decision: RouteDecision,
): Extract<RouteDecision, { kind: "routed" }> | null =>
  decision.kind === "routed" ? decision : null;

const routeText = (decision: RouteDecision): string => {
  switch (decision.kind) {
    case "routed":
      return `routed ${decision.sourceRepo} -> ${decision.destination.id} (${decision.destination.repo})`;
    case "local-only":
      return `local-only ${decision.reason}`;
    case "blocked":
      return `blocked ${decision.reason}`;
  }
};

/**
 * 列挙で処理した端末の行。採用があってもなくても、どの inbox を読んだかを出す。
 * --machine を付けたとき（listed が null）は出さない。
 */
function listedMachinesLine(
  listed: {
    readonly machines: readonly string[];
    readonly ignored: number;
  } | null,
): string {
  if (listed === null) return "";
  const ignored =
    listed.ignored > 0
      ? `（形の合わない inbox branch を ${listed.ignored} 本無視）`
      : "";
  return `端末: ${listed.machines.join(", ")}（リモートから列挙）${ignored}\n`;
}

/**
 * process の採用結果の行。1 回の上限で次回に回した event があれば、件数と次の一手を
 * 足す。上限で止まったことを出さないと、全件を採用したと読み違える。
 */
export function processAdoptedText(
  destinationId: string,
  collected: {
    readonly receipts: readonly unknown[];
    readonly deferred: readonly unknown[];
    readonly skipped: readonly unknown[];
  },
  listed: {
    readonly machines: readonly string[];
    readonly ignored: number;
  } | null = null,
): string {
  const adopted = `${listedMachinesLine(listed)}採用した: ${destinationId} +${collected.receipts.length + collected.deferred.length} receipts（deferred ${collected.deferred.length}）\n`;
  if (collected.skipped.length === 0) return adopted;
  return `${adopted}  残り ${collected.skipped.length} 件: 1 回の上限（${MAX_EVENTS_PER_RUN} 件）に達したので次回に回した\n  next: share process をもう一度実行する（--machine を付けたときは同じ指定で）\n`;
}

/** 保存済みの machine ID を読むだけ（作らない）。 */
export function readStoredMachineId(store: string): string | null {
  const read = nodeConfigIo().readText(machineIdPath(store));
  if (!read.ok) return null;
  const value = read.text.trim();
  return UUID_PATTERN.test(value) ? value : null;
}

function machineIdOf(
  deps: ShareCliDeps,
): { ok: true; machineId: string } | { ok: false; message: string } {
  const machine = ensureMachineId(deps.store);
  return machine.ok
    ? { ok: true, machineId: machine.machineId }
    : { ok: false, message: `machine ID を決められない（${machine.reason}）` };
}

function pendingEventsOf(
  deps: ShareCliDeps,
  destinationId: string,
):
  | { ok: true; events: readonly CollectionEvent[] }
  | { ok: false; reason: string } {
  const paths = outboxPaths(deps.home, destinationId);
  if (!paths.ok) return { ok: false, reason: paths.reason };
  const ids = listPendingEventIds(paths.paths);
  if (!ids.ok) return { ok: false, reason: "pending-unreadable" };
  const events: CollectionEvent[] = [];
  for (const id of ids.ids) {
    const read = readPendingEvent(paths.paths, id);
    // 壊れた pending を「送るものが無い」に潰さない。
    if (!read.ok) return { ok: false, reason: `pending-invalid:${id}` };
    events.push(read.event);
  }
  return { ok: true, events };
}

async function runRoute(
  deps: ShareCliDeps,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parse(
    args,
    { ...DESTINATION_FLAGS, "repo-key": { type: "string" } },
    false,
  );
  if (parsed === null) return fail(`${USAGE}`);
  const repoKey = stringOf(parsed.values, "repo-key");
  const cwd = stringOf(parsed.values, "cwd");
  const decision = routeOf(deps, cwd, repoKey);
  if (boolOf(parsed.values, "json"))
    return done(0, `${JSON.stringify(decision)}\n`);
  return done(0, `${routeText(decision)}\n`);
}

async function runStatus(
  deps: ShareCliDeps,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parse(args, DESTINATION_FLAGS, false);
  if (parsed === null) return fail(`${USAGE}`);
  const decision = routeForStatus(
    deps,
    stringOf(parsed.values, "cwd"),
    stringOf(parsed.values, "destination"),
  );
  if (decision === null) return fail("宛先が設定にない");
  const loaded = loadCollectionConfig({ home: deps.home, io: nodeConfigIo() });
  const view = await buildCollectionStatus({
    home: deps.home,
    store: deps.store,
    route: decision,
    learningsEnabled: loaded.ok && loaded.config.learningsEnabled,
    classifyRepo: (repoKey) => {
      const fresh = resolveRouteForRepoKey({
        home: deps.home,
        channel: "learnings",
        repoKey,
        io: nodeConfigIo(),
      });
      return fresh.kind === "routed"
        ? {
            destinationId: fresh.destination.id,
            policyHash: fresh.destination.policyHash,
          }
        : { destinationId: null, policyHash: null };
    },
  });
  if (boolOf(parsed.values, "json"))
    return done(0, `${JSON.stringify(view)}\n`);
  return done(0, renderCollectionStatus(view));
}

async function runConflicts(
  deps: ShareCliDeps,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parse(args, DESTINATION_FLAGS, false);
  if (parsed === null) return fail(`${USAGE}`);
  const decision = routeForStatus(
    deps,
    stringOf(parsed.values, "cwd"),
    stringOf(parsed.values, "destination"),
  );
  if (decision === null || decision.kind !== "routed")
    return done(0, "宛先が決まっていない（比較する共有がない）\n");
  const view = await readDestinationStatus({
    home: deps.home,
    destination: decision.destination,
  });
  const lines = [
    `宛先 ${view.destinationId}: conflict ${view.receipts.conflict.length} / rejected ${view.receipts.rejected.length} / deferred ${view.receipts.deferred.length}`,
  ];
  for (const conflict of view.receipts.conflict)
    lines.push(
      `conflict ${conflict.eventId}: 現在 revision ${conflict.currentRevision}`,
    );
  for (const rejected of view.receipts.rejected)
    lines.push(`rejected ${rejected.eventId}: ${rejected.reason}`);
  for (const deferred of view.receipts.deferred)
    lines.push(
      `deferred ${deferred.eventId}: 未到着 ${deferred.missingEventId}`,
    );
  return done(0, `${lines.join("\n")}\n`);
}

type NetworkCommand = "receive" | "collect" | "send" | "process";

const NETWORK_FLAGS = {
  cwd: { type: "string" },
  destination: { type: "string" },
  json: { type: "boolean" },
  machine: { type: "string", multiple: true },
  "dry-run": { type: "boolean" },
  "initial-import": { type: "boolean" },
} as const;

/**
 * 公開・取得の直前に、選択した宛先が今の設定でも同じであることを確かめる。
 * learnings が無効になった・repo/authProfile/policy が変わった場合は送らない。
 */
function recheckDestination(
  deps: ShareCliDeps,
  expected: DestinationRef,
): { ok: true } | { ok: false; reason: string } {
  const loaded = loadCollectionConfig({ home: deps.home, io: nodeConfigIo() });
  if (!loaded.ok) return { ok: false, reason: "invalid-config" };
  if (!loaded.config.learningsEnabled) return { ok: false, reason: "disabled" };
  const found = loaded.config.destinations.find(
    (entry) => entry.id === expected.id,
  );
  if (found === undefined || found.learningsRepo === null)
    return { ok: false, reason: "destination-missing" };
  if (
    found.learningsRepo !== expected.repo ||
    found.authProfile !== expected.authProfile ||
    found.policyHash !== expected.policyHash
  )
    return { ok: false, reason: "destination-changed" };
  return { ok: true };
}

async function runNetwork(
  deps: ShareCliDeps,
  command: NetworkCommand,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parse(args, NETWORK_FLAGS, false);
  if (parsed === null) return fail(USAGE);
  const decision = routeForStatus(
    deps,
    stringOf(parsed.values, "cwd"),
    stringOf(parsed.values, "destination"),
  );
  if (decision === null) return fail("宛先が設定にない");
  const routed = routedOf(decision);
  if (routed === null)
    return fail(
      `宛先が決まらないので ${command} しない（${routeText(decision)}）。ローカルの機能はそのまま使える`,
      2,
    );
  const machineOption = parsed.values["machine"];
  const machineList = Array.isArray(machineOption)
    ? machineOption.filter(
        (value): value is string => typeof value === "string",
      )
    : typeof machineOption === "string"
      ? [machineOption]
      : [];
  if (machineList.some((value) => !UUID_PATTERN_RE.test(value)))
    return fail("--machine は UUID で渡す");
  if (machineList.length > 0 && command !== "process")
    return fail("--machine は process だけで使える（inbox の端末を選ぶ）");
  const dryRun = boolOf(parsed.values, "dry-run");
  if (dryRun && command !== "collect")
    return fail("--dry-run は collect だけで使える");
  if (parsed.positionals.length > 0) return fail("余分な引数がある");
  const execute = async (paths: OutboxPaths): Promise<ShareCliResult> => {
    const { destination } = routed;

    /** 書く操作のときだけ machine ID を用意する（読むだけの receive では作らない）。 */
    const identity = ():
      | { ok: true; machineId: string }
      | { ok: false; message: string } => {
      const machine = machineIdOf(deps);
      return machine.ok
        ? { ok: true, machineId: machine.machineId }
        : { ok: false, message: machine.message };
    };

    const collectLocalOnce = (machineId: string): ShareCliResult => {
      const collected = collectLocal({
        store: deps.store,
        home: deps.home,
        machineId,
        runGit: deps.runGit,
        readCommittedPayload: committedEntryPayload,
        readProposalSnapshot,
        dryRun,
        initialImportApproved: boolOf(parsed.values, "initial-import"),
      });
      const report = collected.report;
      const lines = [
        `ローカルの変更: 走査 ${report.scannedCommits} commit / 書いた ${report.written.length} 件 / 既存 ${report.reused.length} 件 / 保留 ${report.held.length} 件${
          report.truncated ? "（上限に達したので残りは次回）" : ""
        }`,
        ...(dryRun
          ? [`  dry-run: 書くはずだった ${report.wouldWrite.length} 件`]
          : []),
        ...report.held.map(
          (held) => `  保留 ${held.transactionId}: ${held.reason}`,
        ),
        ...report.skipped.map(
          (skipped) => `  除外 ${skipped.transactionId}: ${skipped.reason}`,
        ),
      ];
      const text = `${lines.join("\n")}\n`;
      if (collected.ok) return done(0, text);
      return done(
        collected.reason === "initial-import-requires-dry-run" ? 1 : 2,
        text,
        `ローカルの変更を outbox にできなかった（${collected.reason}）\n`,
      );
    };

    const receiveOnce = async (): Promise<ShareCliResult> => {
      if (deps.execution === undefined)
        return fail(
          "通信の設定がない（token-env の authProfile と宛先を確認する）",
          2,
        );
      const verified = await deps.execution.authorize(destination);
      if (!verified.ok) return unauthorized(verified.reason);
      const received = await receiveCatalog(
        {
          home: deps.home,
          transport: deps.execution.transport,
          now: () => deps.now,
        },
        { destinationId: destination.id, policyHash: destination.policyHash },
      );
      switch (received.kind) {
        case "updated":
          return done(
            0,
            `受信した: ${destination.id} ${received.generation.catalog.tip}（${received.generation.catalog.entries.length} 件）\n`,
          );
        case "unchanged":
          return done(0, `変更なし: ${destination.id}\n`);
        case "empty":
          return done(0, `まだ catalog がない: ${destination.id}\n`);
        case "failed":
          return fail(
            `受信できなかった（${received.reason}: ${received.detail}）`,
            received.reason === "capacity-exceeded" ? 1 : 2,
          );
      }
    };

    const collectCentralOnce = async (
      execution: ShareExecution,
      machineIds: readonly string[] | null,
    ): Promise<ShareCliResult> => {
      // git を 1 つも起動する前に宛先を確かめる（資格情報の失敗で git を走らせない）。
      const verified = await execution.authorize(destination);
      if (!verified.ok) return unauthorized(verified.reason);
      const transport = guardedTransport(deps, execution, destination);
      // --machine 無しのときだけ、リモートの inbox を列挙する（authorize の後）。
      let listed: { machines: readonly string[]; ignored: number } | null =
        null;
      if (machineIds === null) {
        const listing = await transport.listInboxes({
          destinationId: destination.id,
        });
        if (!listing.ok) {
          const error = listing.error;
          if (error.kind === "io" && error.reason === "too-many-inboxes")
            return fail(
              `inbox が ${MAX_LISTED_INBOXES} 本を超えた（${error.reason}）。--machine=<端末 UUID> で絞る`,
              2,
            );
          if (error.kind === "io" && error.reason === "inbox-list-too-large")
            return fail(
              `inbox の一覧が大きすぎる（${error.reason}）。--machine=<端末 UUID> で絞る`,
              2,
            );
          return fail(
            `inbox を列挙できなかった（${error.kind === "io" ? error.reason : error.kind}）`,
            2,
          );
        }
        listed = listing.value;
        if (listed.machines.length === 0)
          return done(
            0,
            `処理する inbox がない: ${destination.id}${
              listed.ignored > 0
                ? `（形の合わない inbox branch を ${listed.ignored} 本無視）`
                : ""
            }\n`,
          );
      }
      const collected = await collectDestination({
        destination,
        transport,
        inboxMachines: listed === null ? (machineIds ?? []) : listed.machines,
      });
      switch (collected.kind) {
        case "published":
          return done(0, processAdoptedText(destination.id, collected, listed));
        case "idle":
          return done(
            0,
            `${listedMachinesLine(listed)}処理する event がない: ${destination.id}（${collected.reason}）\n`,
          );
        case "failed":
          return fail(
            `採用できなかった（${collected.reason}: ${collected.detail}）`,
            2,
          );
      }
    };

    const sendOnce = async (
      execution: ShareExecution,
      machineId: string,
    ): Promise<ShareCliResult> => {
      const pending = pendingEventsOf(deps, destination.id);
      if (!pending.ok)
        return fail(`pending を読めない（${pending.reason}）`, 2);
      if (pending.events.length === 0)
        return done(0, `送る event がない: ${destination.id}\n`);
      // inbox を読む（git を起動する）前に宛先を確かめる。送る側の再検証
      // （sendPending の authorize）はそのまま残す。同じ AuthDeps なので
      // ghtkn の起動はこの実行で 1 回だけ。
      const verified = await execution.authorize(destination);
      if (!verified.ok) return unauthorized(verified.reason);
      const report = await sendPending({
        destination,
        machineId,
        events: pending.events,
        transport: guardedTransport(
          deps,
          execution,
          destination,
          pending.events.map((event) => event.sourceEntry.repoKey),
        ),
        // 候補ごとに、その event 自身の source と no-sync を push 直前に引き直す。
        recheckRoute: (event) =>
          resolveRouteForRepoKey({
            home: deps.home,
            channel: "learnings",
            repoKey: event.sourceEntry.repoKey,
            io: nodeConfigIo(),
          }),
        writeSent: async (record) => {
          const moved = movePendingToSent(paths, record);
          return moved.ok ? { ok: true } : { ok: false, reason: moved.reason };
        },
        authorize: () => execution.authorize(destination),
      });
      const sent = report.results.filter(
        (result) => result.kind === "sent" || result.kind === "already-sent",
      );
      const recordFailed = report.results.filter(
        (result) => result.kind === "sent-record-failed",
      );
      const rejected = report.results.filter(
        (result): result is Extract<SendEventOutcome, { kind: "rejected" }> =>
          result.kind === "rejected",
      );
      let rejectedWriteFailed = 0;
      for (const result of rejected) {
        const moved = movePendingToRejected(
          paths,
          result.eventId,
          result.reason,
        );
        if (!moved.ok) rejectedWriteFailed += 1;
      }
      const held = report.results.filter((result) => result.kind === "held");
      const failed = report.results.filter(
        (result) => result.kind === "failed",
      );
      const lines = [
        `送信: ${destination.id} sent ${sent.length} / held ${held.length} / rejected ${rejected.length} / failed ${failed.length} / 記録失敗 ${recordFailed.length + rejectedWriteFailed}`,
      ];
      for (const result of held)
        lines.push(
          `  held ${result.eventId}: ${result.reason}${
            result.routeReason === undefined ? "" : ` (${result.routeReason})`
          }`,
        );
      for (const result of failed)
        lines.push(`  failed ${result.eventId}: ${result.reason}`);
      const text = `${lines.join("\n")}\n`;
      if (recordFailed.length > 0 || rejectedWriteFailed > 0)
        return done(3, text);
      if (held.length > 0 || failed.length > 0 || rejected.length > 0)
        return done(2, text);
      return done(0, text);
    };

    switch (command) {
      case "collect": {
        // dry-run は何も書かない（machine ID も作らない）。書くときだけ identity を作る。
        if (dryRun)
          return collectLocalOnce(readStoredMachineId(deps.store) ?? "");
        const who = identity();
        if (!who.ok) return fail(who.message, 2);
        return collectLocalOnce(who.machineId);
      }
      case "receive":
        // 受信は読むだけ。ここで machine ID を作らない。
        return receiveOnce();
      case "send": {
        const who = identity();
        if (!who.ok) return fail(who.message, 2);
        if (deps.execution === undefined) return fail("通信の設定がない", 2);
        return sendOnce(deps.execution, who.machineId);
      }
      case "process": {
        if (!deps.human)
          return fail(
            `process は人が明示して実行する (${(deps.humanFailures ?? ["human-required"]).join(", ")})`,
          );
        if (deps.execution === undefined) return fail("通信の設定がない", 2);
        // --machine 無しは、リモートの inbox を列挙して全部処理する。
        const central = await collectCentralOnce(
          deps.execution,
          machineList.length > 0 ? machineList : null,
        );
        if (central.exitCode !== 0) return central;
        const received = await receiveOnce();
        return done(
          received.exitCode,
          `${central.stdout}${received.stdout}`,
          received.stderr,
        );
      }
    }
  };
  if (command === "collect" && dryRun) {
    const paths = outboxPaths(deps.home, routed.destination.id);
    return paths.ok ? execute(paths.paths) : fail("宛先 ID が不正");
  }
  return withDestinationLock(deps, routed.destination, execute);
}

type MigrateArgs = {
  apply: boolean;
  scope: "active" | "archive";
  destinationId: string | undefined;
  cwd: string | undefined;
};

function parseMigrate(args: readonly string[]): MigrateArgs | null {
  const parsed = parse(
    args,
    {
      apply: { type: "boolean" },
      archive: { type: "boolean" },
      destination: { type: "string" },
      json: { type: "boolean" },
      cwd: { type: "string" },
    },
    false,
  );
  if (parsed === null) return null;
  return {
    apply: boolOf(parsed.values, "apply"),
    scope: boolOf(parsed.values, "archive") ? "archive" : "active",
    destinationId: stringOf(parsed.values, "destination"),
    cwd: stringOf(parsed.values, "cwd"),
  };
}

/** 移行の材料は work tree ではなく HEAD の確定 blob から読む。 */
function migrationEntries(
  deps: ShareCliDeps,
  repoKey: string,
  scope: "active" | "archive",
): MigrationEntry[] | null {
  const relative =
    scope === "archive"
      ? `archive/${keyToFileName(repoKey)}`
      : `repos/${keyToFileName(repoKey)}`;
  // 学びを 1 件も書いていない repo にはファイルが無い。読めない store と分け、0 件にする。
  const listed = deps.runGit(
    storeGitArgs(deps.store, [
      "ls-tree",
      "--name-only",
      "HEAD",
      "--",
      relative,
    ]),
    deps.store,
  );
  if (!listed.ok) return null;
  if (listed.stdout.trim() === "") return [];
  const read = deps.runGit(
    storeGitArgs(deps.store, ["show", `HEAD:${relative}`]),
    deps.store,
  );
  if (!read.ok) return scope === "archive" ? [] : null;
  const bytes = Buffer.from(read.stdout, "utf8");
  const parsed = parseLearningsFile(bytes.toString("utf8"));
  if (!parsed.ok) return null;
  const entries: MigrationEntry[] = [];
  for (const entry of parsed.value.entries) {
    const payload = committedEntryPayload({
      repoKey,
      localId: entry.id,
      bytes,
    });
    if (payload !== null) entries.push({ localId: entry.id, payload });
  }
  return entries;
}

function renderMigration(plan: MigrationPlan): string {
  const lines = [
    `移行${plan.dryRun ? "（dry-run。何も書かない。--apply で journal を 1 commit にする）" : "（--apply）"}: ${plan.repoKey} → ${plan.destinationId ?? "宛先なし"}`,
    `  対象 scope: ${plan.scope} / 候補 ${plan.candidates.length} 件 / 保留 ${plan.held.length} 件 / 除外 ${plan.skipped.length} 件`,
  ];
  for (const candidate of plan.candidates)
    lines.push(`  候補 ${candidate.localId}`);
  for (const held of plan.held)
    lines.push(`  保留 ${held.localId}: ${held.reason}`);
  for (const skipped of plan.skipped)
    lines.push(`  除外 ${skipped.localId}: ${skipped.reason}`);
  if (plan.journalProblem !== null)
    lines.push(`  journal を読めないので移行しない（${plan.journalProblem}）`);
  return `${lines.join("\n")}\n`;
}

async function runMigrate(
  deps: ShareCliDeps,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parseMigrate(args);
  if (parsed === null) return fail(USAGE);
  if (parsed.apply && !deps.human)
    return fail(
      `migrate --apply は人が明示して実行する (${(deps.humanFailures ?? ["human-required"]).join(", ")})`,
    );
  const cwd = parsed.cwd ?? deps.cwd;
  const repoKey = resolveRepoKey(cwd, deps.runGit);
  if (repoKey === null) return fail("repo を解決できない（--cwd を確認する）");
  const decision = routeOf(deps, cwd, undefined);
  const routed = routedOf(decision);
  if (parsed.destinationId !== undefined) {
    if (routed === null || routed.destination.id !== parsed.destinationId)
      return fail(
        `この repo の宛先と --destination が違う（${routeText(decision)}）`,
      );
  }
  const entries = migrationEntries(deps, repoKey, parsed.scope);
  if (entries === null)
    return fail("store の確定した学びを読めない（--apply しない）");
  const journal = scanJournal(deps.store);
  const journalProblem = !journal.ok
    ? journal.reason
    : journal.invalid.length > 0
      ? "journal-invalid"
      : null;
  const storedMachineId = readStoredMachineId(deps.store);
  const committedTransactions = readCommittedJournalTransactions(
    deps.store,
    deps.runGit,
  );
  if (!committedTransactions.ok)
    return fail(
      `履歴を読めないので移行しない（${committedTransactions.reason}）`,
      2,
    );
  const committedJournal = journal.ok
    ? journal.entries.filter((entry) =>
        committedTransactions.transactions.has(entry.transactionId),
      )
    : [];
  const cached =
    routed === null
      ? null
      : readCachedGeneration({
          home: deps.home,
          destinationId: routed.destination.id,
          policyHash: routed.destination.policyHash,
        });
  const sharedLocalIds =
    cached !== null && cached.ok && storedMachineId !== null
      ? cached.generation.catalog.state.origins
          .filter(
            (origin) =>
              origin.machineId === storedMachineId &&
              origin.repoKey === repoKey,
          )
          .map((origin) => origin.localId)
      : [];
  const plan = planMigration({
    dryRun: !parsed.apply,
    scope: parsed.scope,
    repoKey,
    route: decision,
    entries,
    committedJournal,
    machineId: storedMachineId,
    sharedLocalIds,
    journalProblem,
  });
  // dry-run は何も書かない（machine ID・lock・cursor も作らない）。
  if (!parsed.apply) return done(0, renderMigration(plan));
  if (plan.journalProblem !== null)
    return fail(
      `journal を読めないので移行しない（${plan.journalProblem}）`,
      2,
    );
  if (
    plan.destination === null ||
    plan.destinationId === null ||
    routed === null
  )
    return fail(`宛先が決まらないので移行しない（${routeText(decision)}）`, 2);
  const machine = machineIdOf(deps);
  if (!machine.ok) return fail(machine.message, 2);

  const applied =
    plan.candidates.length === 0
      ? {
          ok: true as const,
          transactionIds: [],
          reused: 0,
          commit: headCommitOf(deps.store, deps.runGit) ?? "",
        }
      : await applyMigration(plan, {
          store: deps.store,
          machineId: machine.machineId,
          runGit: deps.runGit,
          sweepOrphans: () => {
            sweepOrphanJournals(deps.store, deps.runGit);
          },
          // lock の中で、宛先と source が今の設定でも同じか確かめる。
          verifyPlan: (value) => {
            if (value.destination === null)
              return { ok: false, reason: "no-destination" };
            const freshDestination = recheckDestination(
              deps,
              value.destination,
            );
            if (!freshDestination.ok)
              return { ok: false, reason: freshDestination.reason };
            const routeNow = routeOf(deps, cwd, undefined);
            if (routeNow.kind !== "routed")
              return { ok: false, reason: "route-changed" };
            if (routeNow.sourceRepo !== value.sourceRepo)
              return { ok: false, reason: "route-changed" };
            if (routeNow.destination.policyHash !== value.policyHash)
              return { ok: false, reason: "policy-changed" };
            return { ok: true };
          },
          // lock の中で HEAD の確定 blob を読み直す（pre-lock の cache を使わない）。
          readHeadPayload: (localId) => {
            const fromHead = migrationEntries(
              deps,
              repoKey,
              parsed.scope,
            )?.find((entry) => entry.localId === localId);
            return fromHead === undefined ? null : fromHead.payload;
          },
          commit: (paths, message) =>
            commitPaths(deps.store, paths, message, deps.runGit),
          withLock: async (fn) => {
            const stateDir = storePaths(deps.store).state;
            const contained = checkPathContainment(deps.store, stateDir);
            if (!contained.ok && contained.reason !== "missing")
              return { ok: false, reason: "store-lock-unwritable" };
            try {
              mkdirSync(stateDir, { recursive: true, mode: 0o700 });
            } catch {
              return { ok: false, reason: "store-lock-unwritable" };
            }
            const locked = await withStoreLock(stateDir, { waitMs: 5_000 }, fn);
            return locked.ok
              ? locked.value
              : { ok: false, reason: `store-lock-${locked.reason}` };
          },
        });
  if (!applied.ok)
    return fail(
      `移行できなかった（${applied.reason}）。元の本文と履歴はそのまま`,
      2,
    );
  // 移行が no-op でも collect は必ず走らせる（lost pending の復旧経路）。
  const collected = collectLocal({
    store: deps.store,
    home: deps.home,
    machineId: machine.machineId,
    runGit: deps.runGit,
    readCommittedPayload: committedEntryPayload,
    readProposalSnapshot,
    dryRun: false,
    initialImportApproved: true,
  });
  const head = applied.ok ? applied.commit : "";
  const lines = [
    renderMigration(plan).trimEnd(),
    applied.ok
      ? `  journal を確定した: ${applied.transactionIds.length} 件（commit ${head.slice(0, 7)} / 再利用 ${applied.reused}）`
      : "",
    `  outbox: 書いた ${collected.report.written.length} 件 / 既存 ${collected.report.reused.length} 件 / 保留 ${collected.report.held.length} 件`,
  ].filter((line) => line !== "");
  if (!collected.ok)
    lines.push(
      `  outbox にできなかった（${collected.reason}）。agent-learnings share collect で再実行できる`,
    );
  return done(collected.ok ? 0 : 2, `${lines.join("\n")}\n`);
}

async function runMerge(
  deps: ShareCliDeps,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parse(
    args,
    {
      source: { type: "string" },
      target: { type: "string" },
      "source-revision": { type: "string" },
      "target-revision": { type: "string" },
      apply: { type: "boolean" },
      destination: { type: "string" },
      cwd: { type: "string" },
    },
    false,
  );
  if (parsed === null) return fail(USAGE);
  if (boolOf(parsed.values, "apply") && !deps.human)
    return fail(
      `merge --apply は人が明示して実行する (${(deps.humanFailures ?? ["human-required"]).join(", ")})`,
    );
  const sourceText = stringOf(parsed.values, "source");
  const targetText = stringOf(parsed.values, "target");
  const sourceRevision = Number(stringOf(parsed.values, "source-revision"));
  const targetRevision = Number(stringOf(parsed.values, "target-revision"));
  if (sourceText === undefined || targetText === undefined)
    return fail(`--source と --target が要る（宛先つきの ID）\n${USAGE}`);
  const source = parseEntryReference(sourceText);
  const target = parseEntryReference(targetText);
  if (source === null || target === null)
    return fail("--source / --target は <destination>:L-… の形で渡す");
  const decision = routeOf(deps, stringOf(parsed.values, "cwd"), undefined);
  const routed = routedOf(decision);
  if (routed === null)
    return fail(`宛先が決まらない（${routeText(decision)}）`, 2);
  if (source.destinationId !== routed.destination.id)
    return fail("見えない宛先の ID は扱わない（--source が現在の宛先と違う）");
  if (target.destinationId !== routed.destination.id)
    return fail("見えない宛先の ID は扱わない（--target が現在の宛先と違う）");
  const cached = readCachedGeneration({
    home: deps.home,
    destinationId: routed.destination.id,
    policyHash: routed.destination.policyHash,
  });
  if (!cached.ok)
    return fail(`共有 cache がないので merge しない（${cached.reason}）`, 2);
  const plan = planCatalogMerge({
    destinationId: routed.destination.id,
    state: cached.generation.catalog.state,
    entries: cached.generation.catalog.entries,
    source,
    target,
    expectedSourceRevision: sourceRevision,
    expectedTargetRevision: targetRevision,
  });
  if (!plan.ok) return fail(`merge できない（${plan.reason}: ${plan.detail}）`);
  if (!boolOf(parsed.values, "apply"))
    return done(
      0,
      `merge 計画（--apply で公開する）: ${plan.aliasId} → ${plan.canonicalId}（revision ${plan.canonicalRevision}）\n`,
    );
  if (deps.execution === undefined) return fail("通信の設定がない", 2);
  const authorized = await deps.execution.authorize(routed.destination);
  if (!authorized.ok) return unauthorized(authorized.reason);
  const built = buildCatalogTreeRecords(
    cached.generation.catalog,
    plan.entries,
    plan.state,
    [],
  );
  if (!built.ok)
    return fail(`catalog を組み立てられない（${built.detail}）`, 2);
  const execution = deps.execution;
  return withDestinationLock(deps, routed.destination, async () => {
    const published = await guardedTransport(
      deps,
      execution,
      routed.destination,
      [routed.sourceRepo],
    ).publishTree({
      destinationId: routed.destination.id,
      ref: LEARNINGS_CATALOG_BRANCH,
      expectedTip: cached.generation.catalog.tip,
      records: built.records,
      message: `agent-collection: ${routed.destination.id} merge ${plan.aliasId} -> ${plan.canonicalId}`,
    });
    if (!published.ok)
      return fail(`公開できなかった（${published.error.kind}）`, 2);
    return done(
      0,
      `merge した: ${plan.aliasId} → ${plan.canonicalId}（revision ${plan.canonicalRevision}）\n`,
    );
  });
}

// ---- 宛先 lock ----------------------------------------------------------------

/** 宛先 lock を取ってから本体を実行する。取れなければ未完了として区別して返す。 */
async function withDestinationLock(
  deps: ShareCliDeps,
  destination: DestinationRef,
  fn: (paths: OutboxPaths) => Promise<ShareCliResult>,
): Promise<ShareCliResult> {
  const paths = outboxPaths(deps.home, destination.id);
  if (!paths.ok) return fail("宛先 ID が不正");
  const recovery = recoverDestinationLock(paths.paths);
  if (recovery === "unknown")
    return fail("宛先が別の端末で使用中（所有者を確認できないので待つ）", 2);
  const lock = acquireDestinationLock(paths.paths, { now: deps.now });
  if (!lock.ok) return fail(`宛先が使用中（${lock.reason}）`, 2);
  try {
    return await fn(paths.paths);
  } finally {
    releaseDestinationLock(paths.paths, lock.nonce);
  }
}

// ---- 共有 entry への明示提案 ---------------------------------------------------
//
// 提案は「ローカルの本文を変えずに、宛先と revision を固定した event を残す」操作。
// J2 の journal と、同じ commit に入る snapshot（既存 CollectionEvent v1）だけを使い、
// repos/common の本文にも共有 cache にも書かない。commit が成功するまで pending は
// 作らず、失敗したら未確定の transaction と snapshot を残して再利用する。

export { PROPOSAL_DIR };

/** collect-local へ注入する snapshot 読み取り。確定 commit からだけ読む。 */
export function readProposalSnapshot(input: {
  store: string;
  transactionId: string;
  commit: string;
  runGit: RunGit;
}): ProposalSnapshotRead {
  return readCommittedSnapshot(input);
}

export type ProposalRequest = {
  kind: "put" | "withdraw" | "restore";
  destination: DestinationRef;
  repoKey: string;
  targetSharedId: string;
  expectedRevision: number;
  payload: SharedEntryPayload | null;
};

export type ProposalOutcome =
  | {
      ok: true;
      transactionId: string;
      eventId: string;
      commit: string;
      reused: boolean;
    }
  | { ok: false; reason: string };

type ProposalDeps = {
  store: string;
  home: string;
  runGit: RunGit;
  machineId: string;
  now: Date;
  lockWaitMs?: number;
  /** journal と snapshot だけを commit する（`git add -A` を使わない）。 */
  commit: (
    paths: readonly string[],
    message: string,
  ) => { ok: true } | { ok: false; reason: string };
};

function buildProposalEvent(input: {
  kind: "put" | "withdraw" | "restore";
  eventId: string;
  destination: DestinationRef;
  sourceEntry: SourceEntry;
  targetSharedId: string;
  sequence: number;
  previousEventId: string | null;
  expectedRevision: number;
  payload: SharedEntryPayload | null;
  sourceCommit: string;
}): CollectionEvent {
  if (input.kind === "put" && input.payload !== null)
    return buildPutEvent({
      eventId: input.eventId,
      destination: input.destination,
      sourceEntry: input.sourceEntry,
      sequence: input.sequence,
      previousEventId: input.previousEventId,
      targetSharedId: input.targetSharedId,
      expected: { kind: "revision", value: input.expectedRevision },
      payload: input.payload,
      sourceCommit: input.sourceCommit,
    });
  const base = {
    version: 1 as const,
    eventId: input.eventId,
    destination: input.destination.id,
    policyHash: input.destination.policyHash,
    sourceEntry: input.sourceEntry,
    targetSharedId: input.targetSharedId,
    sequence: input.sequence,
    previousEventId: input.previousEventId,
    expected: { kind: "revision" as const, value: input.expectedRevision },
    sourceCommit: input.sourceCommit,
  };
  return input.kind === "restore"
    ? { ...base, kind: "restore", payload: {} }
    : { ...base, kind: "withdraw", payload: {} };
}

const sameExpected = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/** 同じ提案（machine・source・宛先・policy・対象・期待 revision・payload）を探す。 */
/**
 * journal が表している提案の種別。commit 済みなら含んでいる commit の snapshot、
 * 未確定なら working tree の snapshot から読む（種別が違えば再利用しない）。
 */
/** 同じ共有 ID を既に持つ current machine の stream。 */
function sharedSourceId(
  home: string,
  destination: DestinationRef,
  repoKey: string,
  machineId: string,
  targetSharedId: string,
): string | null {
  const cached = readCachedGeneration({
    home,
    destinationId: destination.id,
    policyHash: destination.policyHash,
  });
  if (!cached.ok) return null;
  const origin = cached.generation.catalog.state.origins.find(
    (value) =>
      value.machineId === machineId &&
      value.repoKey === repoKey &&
      value.sharedId === targetSharedId,
  );
  return origin === undefined ? null : origin.localId;
}

/** その stream の最後の journal（sequence 最大）。 */
function lastStreamEntry(
  journal: readonly CollectionJournalEntry[],
  destinationId: string,
  machineId: string,
  repoKey: string,
  localId: string,
): CollectionJournalEntry | null {
  let best: CollectionJournalEntry | null = null;
  for (const entry of journal) {
    if (entry.route.kind !== "routed") continue;
    if (entry.route.destinationId !== destinationId) continue;
    if (entry.machineId !== machineId) continue;
    if (entry.repoKey !== repoKey) continue;
    if (entry.localId !== localId) continue;
    if (
      best === null ||
      entry.route.sequence > (best.route as { sequence: number }).sequence
    )
      best = entry;
  }
  return best;
}

/**
 * 既存 stream を続けてよいのは、その最後の event が「要求した revision で採用以降」と
 * 証明できるときだけ。証明できない場合は独立した提案 stream を作る。
 */
function streamCanContinue(
  home: string,
  destination: DestinationRef,
  journal: readonly CollectionJournalEntry[],
  machineId: string,
  repoKey: string,
  localId: string,
  targetSharedId: string,
  expectedRevision: number,
): boolean {
  const last = lastStreamEntry(
    journal,
    destination.id,
    machineId,
    repoKey,
    localId,
  );
  if (last === null || last.route.kind !== "routed") return false;
  const cached = readCachedGeneration({
    home,
    destinationId: destination.id,
    policyHash: destination.policyHash,
  });
  if (!cached.ok) return false;
  const lastEventId = last.route.eventId;
  const receipt = cached.generation.catalog.receipts.find(
    (value) => value.eventId === lastEventId,
  );
  if (receipt === undefined || receipt.outcome !== "accepted") return false;
  return (
    receipt.sharedId === targetSharedId && receipt.revision === expectedRevision
  );
}

function allocateProposalId(
  journal: readonly CollectionJournalEntry[],
  store: string,
  repoKey: string,
): string {
  const used = new Set(
    journal
      .filter((entry) => entry.repoKey === repoKey)
      .map((entry) => entry.localId),
  );
  // ローカルの実 entry の ID とも衝突させない。
  const local = readLearnings(store, repoKey);
  if (local.ok) for (const entry of local.value.entries) used.add(entry.id);
  for (;;) {
    const candidate = `L-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    if (/^L-[0-9a-f]{12}$/.test(candidate) && !used.has(candidate))
      return candidate;
  }
}

function proposalKindOf(
  deps: ProposalDeps,
  entry: CollectionJournalEntry,
  committed: ReadonlySet<string>,
): string | null {
  if (committed.has(entry.transactionId)) {
    const commit = snapshotCommit(deps.store, entry.transactionId, deps.runGit);
    if (commit === null) return null;
    const read = readCommittedSnapshot({
      store: deps.store,
      transactionId: entry.transactionId,
      commit,
      runGit: deps.runGit,
    });
    return read.kind === "ok" ? read.event.kind : null;
  }
  const pendingSnapshot = readWorkTreeSnapshot(deps.store, entry.transactionId);
  return pendingSnapshot.kind === "ok" ? pendingSnapshot.event.kind : null;
}

function findProposalJournal(
  journal: readonly CollectionJournalEntry[],
  deps: ProposalDeps,
  request: ProposalRequest,
  payloadHash: string,
  committed: ReadonlySet<string>,
): CollectionJournalEntry | undefined {
  return journal.find(
    (entry) =>
      entry.operation === "review-fix" &&
      entry.machineId === deps.machineId &&
      entry.repoKey === request.repoKey &&
      entry.payloadHash === payloadHash &&
      entry.route.kind === "routed" &&
      entry.route.destinationId === request.destination.id &&
      entry.route.policyHash === request.destination.policyHash &&
      entry.route.targetSharedId === request.targetSharedId &&
      sameExpected(entry.route.expected, {
        kind: "revision",
        value: request.expectedRevision,
      }) &&
      // snapshot の読み取りは、上の安い同一性検査を通った候補だけに限る。
      proposalKindOf(deps, entry, committed) === request.kind,
  );
}

function ensureProposalPending(
  paths: OutboxPaths,
  event: CollectionEvent,
): { ok: true } | { ok: false; reason: string } {
  const sent = readSentRecord(paths, event.eventId);
  if (sent.ok) {
    if (sent.record.sentCommit !== event.sourceCommit)
      return { ok: false, reason: "sent-record-mismatch" };
    const moved = movePendingToSent(paths, sent.record);
    return moved.ok ? { ok: true } : { ok: false, reason: moved.reason };
  }
  if (sent.reason !== "missing")
    return { ok: false, reason: "sent-record-invalid" };
  const rejected = readRejectedRecord(paths, event.eventId);
  if (rejected.ok) {
    if (collectionEventHash(rejected.event) !== collectionEventHash(event))
      return { ok: false, reason: "rejected-record-mismatch" };
    return { ok: false, reason: "proposal-already-rejected" };
  }
  if (rejected.reason !== "missing")
    return { ok: false, reason: "rejected-record-invalid" };
  const written = writeOutboxEvent(paths, event);
  return written.ok ? { ok: true } : { ok: false, reason: written.reason };
}

function writeProposalLocked(
  deps: ProposalDeps,
  request: ProposalRequest,
): ProposalOutcome {
  // 未確定の orphan を route の計算より先に退避する（提案 snapshot 付きは残す）。
  sweepOrphanJournals(deps.store, deps.runGit);
  const payloadHash =
    request.payload === null
      ? EMPTY_PAYLOAD_HASH
      : payloadHashOf(request.payload);
  const journal = scanJournal(deps.store);
  if (!journal.ok) return { ok: false, reason: journal.reason };
  if (journal.invalid.length > 0)
    return { ok: false, reason: "journal-invalid" };
  const committed = readCommittedJournalTransactions(deps.store, deps.runGit);
  if (!committed.ok) return { ok: false, reason: committed.reason };
  const head = headCommitOf(deps.store, deps.runGit);
  if (head === null) return { ok: false, reason: "no-commit" };

  // 同じ提案の再試行は、元の transaction・snapshot・event・commit をそのまま使う。
  const reusable = findProposalJournal(
    journal.entries,
    deps,
    request,
    payloadHash,
    committed.transactions,
  );
  if (reusable !== undefined && reusable.route.kind === "routed") {
    const committedTransaction = committed.transactions.has(
      reusable.transactionId,
    );
    const containing = committedTransaction
      ? snapshotCommit(deps.store, reusable.transactionId, deps.runGit)
      : null;
    const stored = committedTransaction
      ? containing === null
        ? null
        : readCommittedSnapshot({
            store: deps.store,
            transactionId: reusable.transactionId,
            commit: containing,
            runGit: deps.runGit,
          })
      : readWorkTreeSnapshot(deps.store, reusable.transactionId);
    if (stored === null)
      return { ok: false, reason: "proposal-snapshot-missing" };
    if (stored.kind === "invalid")
      return { ok: false, reason: `proposal-snapshot-${stored.reason}` };
    if (stored.kind !== "ok")
      return { ok: false, reason: "proposal-snapshot-missing" };
    if (stored.event.kind !== request.kind)
      return { ok: false, reason: "proposal-kind-mismatch" };
    let commit: string | null = containing;
    if (!committedTransaction) {
      const written = deps.commit(
        [
          `collection-journal/${reusable.transactionId}.json`,
          `${PROPOSAL_DIR}/${reusable.transactionId}.json`,
        ],
        `agent-learnings: share ${request.kind} ${request.targetSharedId}`,
      );
      if (!written.ok) return { ok: false, reason: written.reason };
      commit = headCommitOf(deps.store, deps.runGit);
      if (commit === null) return { ok: false, reason: "no-commit" };
      const inCommit = readCommittedSnapshot({
        store: deps.store,
        transactionId: reusable.transactionId,
        commit,
        runGit: deps.runGit,
      });
      if (inCommit.kind !== "ok")
        return { ok: false, reason: "snapshot-not-committed" };
    }
    if (commit === null)
      return { ok: false, reason: "proposal-commit-unknown" };
    const finalCommit: string = commit;
    const paths = outboxPaths(deps.home, request.destination.id);
    if (!paths.ok) return { ok: false, reason: paths.reason };
    const finalEvent = {
      ...stored.event,
      sourceCommit: finalCommit,
    } as CollectionEvent;
    const storedOutbox = ensureProposalPending(paths.paths, finalEvent);
    if (!storedOutbox.ok) return { ok: false, reason: storedOutbox.reason };
    return {
      ok: true,
      transactionId: reusable.transactionId,
      eventId: stored.event.eventId,
      commit: finalCommit,
      reused: true,
    };
  }

  const origin = sharedSourceId(
    deps.home,
    request.destination,
    request.repoKey,
    deps.machineId,
    request.targetSharedId,
  );
  const localId =
    origin !== null &&
    streamCanContinue(
      deps.home,
      request.destination,
      journal.entries,
      deps.machineId,
      request.repoKey,
      origin,
      request.targetSharedId,
      request.expectedRevision,
    )
      ? origin
      : allocateProposalId(journal.entries, deps.store, request.repoKey);
  const position = readStreamPosition(journal, {
    destinationId: request.destination.id,
    machineId: deps.machineId,
    repoKey: request.repoKey,
    localId,
  });
  if (!position.ok) return { ok: false, reason: position.reason };
  const transactionId = randomUUID();
  const eventId = randomUUID();
  const sourceEntry: SourceEntry = {
    machineId: deps.machineId,
    repoKey: request.repoKey,
    localId,
  };
  const sequence = (position.position?.sequence ?? 0) + 1;
  const previousEventId = position.position?.lastEventId ?? null;
  const event = buildProposalEvent({
    kind: request.kind,
    eventId,
    destination: request.destination,
    sourceEntry,
    targetSharedId: request.targetSharedId,
    sequence,
    previousEventId,
    expectedRevision: request.expectedRevision,
    payload: request.payload,
    sourceCommit: head,
  });
  const entry: CollectionJournalEntry = {
    version: 1,
    transactionId,
    machineId: deps.machineId,
    repoKey: request.repoKey,
    localId,
    operation: "review-fix",
    move: null,
    payloadHash,
    route: {
      kind: "routed",
      destinationId: request.destination.id,
      channel: "learnings",
      policyHash: request.destination.policyHash,
      eventId,
      targetSharedId: request.targetSharedId,
      sequence,
      previousEventId,
      expected: { kind: "revision", value: request.expectedRevision },
    },
  };
  const journalWritten = writeJournalEntry(deps.store, entry);
  if (!journalWritten.ok) return { ok: false, reason: journalWritten.reason };
  const snapshot = writeSnapshot(deps.store, transactionId, event);
  if (!snapshot.ok) return { ok: false, reason: snapshot.reason };
  const committedNow = deps.commit(
    [
      `collection-journal/${transactionId}.json`,
      `${PROPOSAL_DIR}/${transactionId}.json`,
    ],
    `agent-learnings: share ${request.kind} ${request.targetSharedId}`,
  );
  if (!committedNow.ok) return { ok: false, reason: committedNow.reason };
  const containing = headCommitOf(deps.store, deps.runGit);
  if (containing === null) return { ok: false, reason: "no-commit" };
  const inCommit = readCommittedSnapshot({
    store: deps.store,
    transactionId,
    commit: containing,
    runGit: deps.runGit,
  });
  if (inCommit.kind !== "ok")
    return { ok: false, reason: "snapshot-not-committed" };
  const paths = outboxPaths(deps.home, request.destination.id);
  if (!paths.ok) return { ok: false, reason: paths.reason };
  const storedOutbox = writeOutboxEvent(paths.paths, {
    ...event,
    sourceCommit: containing,
  } as CollectionEvent);
  if (!storedOutbox.ok) return { ok: false, reason: storedOutbox.reason };
  return {
    ok: true,
    transactionId,
    eventId,
    commit: containing,
    reused: false,
  };
}

export async function writeSharedProposal(
  deps: ProposalDeps,
  request: ProposalRequest,
): Promise<ProposalOutcome> {
  const stateDir = storePaths(deps.store).state;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch {
    return { ok: false, reason: "store-lock-unwritable" };
  }
  const locked = await withStoreLock(
    stateDir,
    { waitMs: deps.lockWaitMs ?? 5_000 },
    () => writeProposalLocked(deps, request),
  );
  return locked.ok
    ? locked.value
    : { ok: false, reason: `store-lock-${locked.reason}` };
}

export type SharedMutationCommand =
  | "remove"
  | "tag"
  | "withdraw"
  | "restore"
  | "propose";

const SHARED_FLAGS = {
  cwd: { type: "string" },
  revision: { type: "string" },
  on: { type: "string", multiple: true },
  title: { type: "string" },
  body: { type: "string" },
  why: { type: "string" },
  json: { type: "boolean" },
} as const;

const timestampOfDate = (now: Date): string =>
  now.toISOString().replace(/\.\d+Z$/, "Z");

function sharedPayloadFrom(
  entry: CatalogEntry,
  command: SharedMutationCommand,
  values: Parsed["values"],
  now: Date,
): { ok: true; payload: SharedEntryPayload } | { ok: false; message: string } {
  const title = stringOf(values, "title") ?? entry.title;
  const body = stringOf(values, "body") ?? entry.body;
  const onList = listOf(values, "on");
  const why = stringOf(values, "why") ?? entry.why ?? null;
  let on: string | null = entry.on ?? null;
  if (command === "tag" || command === "propose") {
    if (onList.length === 0) {
      if (command === "tag") on = null;
    } else {
      const parsedTriggers = parseTriggers(onList);
      if (!parsedTriggers.ok)
        return { ok: false, message: `--on が不正（${parsedTriggers.error}）` };
      on = formatTriggers(parsedTriggers.value);
    }
  }
  const titleCheck = validateTitle(title, { allowUrl: true });
  if (!titleCheck.ok)
    return { ok: false, message: `title が不正（${titleCheck.reason}）` };
  const bodyCheck = validateBody(body, { allowUrl: true });
  if (!bodyCheck.ok)
    return { ok: false, message: `body が不正（${bodyCheck.reason}）` };
  return {
    ok: true,
    payload: {
      title,
      body,
      on,
      src: entry.src ?? null,
      why,
      updated: timestampOfDate(now),
    },
  };
}

/**
 * 共有 entry への明示操作。人が宛先つきの ID と現在の revision を渡したときだけ、
 * 提案 event を 1 つ保存する（共有 cache もローカル本文も変えない）。
 */
export async function runSharedMutation(
  deps: ShareCliDeps,
  command: SharedMutationCommand,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parse(args, SHARED_FLAGS, true);
  if (parsed === null) return fail(USAGE);
  const [referenceText] = parsed.positionals;
  if (referenceText === undefined)
    return fail(`${command} には <destination>:L-… が要る`);
  const reference = parseEntryReference(referenceText);
  if (reference === null)
    return fail(
      `${command} の対象は <destination>:L-… の形で渡す（ローカル ID の変更として扱わない）`,
    );
  const decision = routeOf(deps, stringOf(parsed.values, "cwd"), undefined);
  const routed = routedOf(decision);
  if (routed === null)
    return fail(
      `宛先が決まらない（${routeText(decision)}）。ローカルの操作はそのまま使える`,
    );
  if (routed.destination.id !== reference.destinationId)
    return fail("見えない宛先の ID は扱わない（現在の宛先と違う）");
  if (!isValidRepoKey(routed.sourceRepo)) return fail("repo を解決できない");
  if (!deps.human)
    return done(
      2,
      "",
      `共有 entry ${referenceText} への ${command} は保留した（sandbox の依頼形式には宛先と revision を固定する項目がない。inbox の schema を広げず、何も書いていない）\n`,
    );
  const cached = readCachedGeneration({
    home: deps.home,
    destinationId: routed.destination.id,
    policyHash: routed.destination.policyHash,
  });
  if (!cached.ok)
    return fail(
      `共有 cache がないので ${command} しない（${cached.reason}）`,
      2,
    );
  const catalog = cached.generation.catalog;
  const canonicalId = resolveCatalogAlias(catalog.state.aliases, reference.id);
  if (canonicalId === null) return fail("alias の循環（catalog が不正）");
  const entry = catalog.entries.find((value) => value.sharedId === canonicalId);
  if (entry !== undefined && entry.sourceRepo !== routed.sourceRepo)
    return fail("共有 entry の source と現在の source が違う");
  const tombstone = catalog.state.tombstones.find(
    (value) => value.sharedId === canonicalId,
  );
  const revision = entry?.revision ?? tombstone?.revision ?? null;
  if (revision === null)
    return fail(`共有 entry が見つからない（${canonicalId}）`);
  const requested = Number(stringOf(parsed.values, "revision"));
  if (!Number.isSafeInteger(requested) || requested < 1)
    return fail(`--revision=<現在の revision> が要る（現在 ${revision}）`);
  if (requested !== revision)
    return fail(
      `revision が合わない（指定 ${requested} / 現在 ${revision}）。読み直して指定する`,
    );

  const withdraw = command === "remove" || command === "withdraw";
  if (withdraw && tombstone !== undefined) return fail("既に撤回されている");
  if (command === "restore" && tombstone === undefined)
    return fail("撤回されていないので復帰しない");
  if (!withdraw && command !== "restore" && entry === undefined)
    return fail("撤回済みの entry は put で復活させない（restore を使う）");

  let payload: SharedEntryPayload | null = null;
  if (!withdraw && command !== "restore") {
    if (entry === undefined) return fail("共有 entry が見つからない");
    const built = sharedPayloadFrom(entry, command, parsed.values, deps.now);
    if (!built.ok) return fail(built.message);
    payload = built.payload;
  }
  const machine = machineIdOf(deps);
  if (!machine.ok) return fail(machine.message, 2);
  const outcome = await writeSharedProposal(
    {
      store: deps.store,
      home: deps.home,
      runGit: deps.runGit,
      machineId: machine.machineId,
      now: deps.now,
      commit: (paths, message) =>
        commitPaths(deps.store, paths, message, deps.runGit),
    },
    {
      kind: withdraw ? "withdraw" : command === "restore" ? "restore" : "put",
      destination: routed.destination,
      repoKey: routed.sourceRepo,
      targetSharedId: canonicalId,
      expectedRevision: revision,
      payload,
    },
  );
  if (!outcome.ok)
    return fail(
      `提案を保存できなかった（${outcome.reason}）。共有 cache もローカル本文も変えていない`,
      outcome.reason.startsWith("store-lock") ? 2 : 3,
    );
  const text = [
    `提案を受け付けた: ${formatEntryReference({ destinationId: routed.destination.id, id: canonicalId })} ${command}（transaction ${outcome.transactionId} / event ${outcome.eventId}${outcome.reused ? " / 再試行" : ""}）`,
    "agent-learnings share collect で outbox へ、share send で送る",
  ].join("\n");
  return done(0, `${text}\n`);
}

export async function runShareCli(
  argv: readonly string[],
  deps: ShareCliDeps,
): Promise<ShareCliResult> {
  const [command, ...rest] = argv;
  if (
    command === undefined ||
    command === "help" ||
    command === "--help" ||
    command === "-h"
  )
    return done(0, USAGE);
  switch (command) {
    case "route":
      return runRoute(deps, rest);
    case "status":
      return runStatus(deps, rest);
    case "conflicts":
      return runConflicts(deps, rest);
    case "receive":
    case "collect":
    case "send":
    case "process":
      return runNetwork(deps, command, rest);
    case "sync":
      return runSync(deps, rest);
    case "migrate":
      return runMigrate(deps, rest);
    case "merge":
      return runMerge(deps, rest);
    case "propose":
    case "withdraw":
    case "restore":
      return runSharedMutation(deps, command, rest);
    default:
      return fail(`unknown share command\n${USAGE}`);
  }
}

/**
 * 宛先ごとに collect → send → process → receive を回す（利用者の判断 2026-12-06: process も自動）。
 * process の人の判定はここでだけ外す。`share process` を直接打つときは今のまま人を要する。
 * 各段は個別の lock を取る（runNetwork と同じ経路）。lock を取れない段は未完了（2）として残る。
 */
async function runSync(
  deps: ShareCliDeps,
  args: readonly string[],
): Promise<ShareCliResult> {
  const parsed = parse(args, { destination: { type: "string" } }, false);
  if (parsed === null || parsed.positionals.length > 0) return fail(USAGE);
  const loaded = loadCollectionConfig({ home: deps.home, io: nodeConfigIo() });
  if (!loaded.ok) return fail(`設定を読めない（${loaded.reason}）`, 2);
  if (!loaded.config.learningsEnabled)
    return done(0, "学びの通信が無効なので sync しない\n");
  const only = stringOf(parsed.values, "destination");
  const ids = loaded.config.destinations
    .filter((d) => d.learningsRepo !== null)
    .map((d) => d.id)
    .filter((id) => only === undefined || id === only);
  if (ids.length === 0) return done(0, "学びの宛先が無いので sync しない\n");
  const stageDeps: ShareCliDeps = { ...deps, human: true };
  const lines: string[] = [];
  const codes: number[] = [];
  for (const id of ids) {
    const results = await syncDestination(
      deps.home,
      id,
      (stage, destination) =>
        runNetwork(stage === "process" ? stageDeps : deps, stage, [
          `--destination=${destination}`,
        ]),
      () => new Date(),
    );
    for (const r of results) {
      codes.push(r.exitCode);
      lines.push(`${id} ${r.stage}: ${r.exitCode} ${r.summary}`);
    }
  }
  return done(heaviestExit(codes), `${lines.join("\n")}\n`);
}

// ---- 通信の実体（本番の CLI から使う） ------------------------------------------

function runGh(call: AuthGhCall): Promise<AuthGhOutcome> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      [...call.argv],
      {
        env: call.env,
        timeout: call.timeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        const failure = error as
          | (NodeJS.ErrnoException & {
              code?: number | string;
              killed?: boolean;
            })
          | null;
        resolve({
          code:
            typeof failure?.code === "number"
              ? failure.code
              : failure === null
                ? 0
                : null,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
          ...(failure?.code === "ENOENT" ? { spawnError: "ENOENT" } : {}),
          timedOut: failure?.killed === true,
        });
      },
    );
  });
}

/**
 * 設定から通信の実体を作る。使うのは token-env と ghtkn の profile だけで、
 * legacy の personal feedback 用 profile は学びの通信に使わない。
 *
 * token はここでは取らない。authorize（verifyDestination）と配送の credential が
 * 同じ AuthDeps を共有するので、最初に必要になった時点で ghtkn が 1 回だけ起動し、
 * 検証と push が同じ token を使う。status・route・migrate・collect のように
 * 通信しないコマンドはこの実体を作るだけで、ghtkn を起動しない。
 * 何も足りなければ undefined を返し、呼出側は通信を未完了として扱う。
 */
export function createShareExecution(input: {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /**
   * テスト用の口。本番の CLI は渡さない（設定と本物の git だけを使う）。
   * tests/heavy は、ローカルの bare repo を宛先にし、git へ渡った argv と env を
   * 記録するために使う。
   */
  test?: {
    /** 設定の `https://…` の代わりに使う宛先 ID → remote URL。 */
    remotes: Readonly<Record<string, string>>;
    /** 配送が git を起動する境界。記録してから本物へ渡す。 */
    runGit?: TransportRunGit;
  };
}): ShareExecution | undefined {
  const loaded = loadCollectionConfig({ home: input.home, io: nodeConfigIo() });
  if (!loaded.ok) return undefined;
  const remotes: Record<string, string> = {};
  // 宛先 ID → その宛先の profile。credential は必要になった宛先の分だけ引く。
  const profiles = new Map<string, TokenAuthProfile>();
  for (const destination of loaded.config.destinations) {
    if (destination.learningsRepo === null) continue;
    const profile = loaded.config.authProfiles[destination.authProfile];
    if (profile === undefined || profile.kind === "legacy-personal-feedback")
      continue;
    // 資格情報を渡す先は repo の host と一致するときだけ（別 host へ流用しない）。
    const [host] = destination.learningsRepo.split("/");
    if (host !== profile.host) continue;
    remotes[destination.id] =
      input.test?.remotes[destination.id] ??
      `https://${destination.learningsRepo}.git`;
    profiles.set(destination.id, profile);
  }
  if (Object.keys(remotes).length === 0) return undefined;
  // 検証と配送で 1 つの AuthDeps。ghtkn の結果はこの instance の中だけで覚える。
  const authDeps: AuthDeps = {
    home: input.home,
    parentEnv: input.env,
    runGh,
    runGhtkn,
  };
  return {
    transport: createGitTransport({
      home: input.home,
      remotes,
      // ローカルの bare repo を使うのはテストの口を渡されたときだけ。
      ...(input.test === undefined ? {} : { allowLocalRemotes: true }),
      ...(input.test?.runGit === undefined
        ? {}
        : { runGit: input.test.runGit }),
      // 宛先を初めて必要としたときにだけ token を引く（成否とも使い回す）。
      credentials: (destinationId) => {
        const profile = profiles.get(destinationId);
        if (profile === undefined)
          return { ok: false as const, reason: "missing-profile" };
        const resolved = resolveAuthToken(authDeps, profile);
        if (!resolved.ok)
          return { ok: false as const, reason: resolved.reason };
        return {
          ok: true as const,
          credential: {
            host: profile.host,
            username: "x-access-token",
            token: resolved.token,
          },
        };
      },
    }),
    authorize: async (destination) =>
      verifyDestination(authDeps, {
        channel: "learnings",
        destination,
        config: loaded.config,
      }).then((result) =>
        result.ok
          ? { ok: true as const }
          : { ok: false as const, reason: result.reason },
      ),
  };
}
