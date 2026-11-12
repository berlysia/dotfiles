// plan-1 の共有 fixture。J2〜J7 はこの export 名と値の形を再利用する（変更しない）。
// 実 store・実 credential・実 gh・実 git は使わず、すべて合成データで組み立てる。
import type {
  AuthGhCall,
  AuthGhOutcome,
  AuthGhtknCall,
  AuthGhtknOutcome,
} from "../../lib/agent-collection/auth.ts";
import { parseCollectionConfig } from "../../lib/agent-collection/config.ts";
import type { RunGit } from "../../lib/run-git.ts";
import type {
  CatalogState,
  Channel,
  CollectionConfig,
  CollectionEvent,
  CollectionJournalEntry,
  CollectionReceipt,
  DestinationRef,
  ExpectedRevision,
  FsKind,
  SharedEntryPayload,
  SourceEntry,
} from "../../lib/agent-collection/types.ts";

export const MACHINE_ID = "00000000-0000-4000-8000-000000000001";
export const OTHER_MACHINE_ID = "00000000-0000-4000-8000-000000000002";
export const REPO_KEY = "github.com/berlysia/dotfiles";
export const POLICY_HASH = "0123456789abcdef".repeat(4);
export const CANONICAL_SHARED_ID = "L-000000000aaa";
export const ALIAS_SHARED_ID = "L-000000000bbb";

/** 決定的な UUID（version 4 / variant 8）。n が同じなら同じ ID。 */
export function makeUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

export function makeSourceEntry(
  overrides: Partial<SourceEntry> = {},
): SourceEntry {
  return {
    machineId: MACHINE_ID,
    repoKey: REPO_KEY,
    localId: "L-000000000001",
    ...overrides,
  };
}

export function defaultPutPayload(): SharedEntryPayload {
  return {
    title: "bun test は preload を読まない",
    body: "bunfig.toml の [test] preload に書く。",
    on: null,
    src: null,
    why: null,
    updated: "2026-10-15T01:02:03Z",
  };
}

export type PutEventOptions = {
  eventId?: string;
  sequence?: number;
  previousEventId?: string | null;
  expected?: ExpectedRevision;
  sourceEntry?: SourceEntry;
  payload?: SharedEntryPayload;
  destination?: string;
  policyHash?: string;
  sourceCommit?: string;
  targetSharedId?: string | null;
};

function previousFor(
  sequence: number,
  previousEventId: string | null | undefined,
): string | null {
  if (previousEventId !== undefined) return previousEventId;
  return sequence === 1 ? null : makeUuid(sequence - 1);
}

export function makePutEvent(options: PutEventOptions = {}): CollectionEvent {
  const sequence = options.sequence ?? 1;
  return {
    version: 1,
    eventId: options.eventId ?? makeUuid(101),
    destination: options.destination ?? "acme",
    policyHash: options.policyHash ?? POLICY_HASH,
    sourceEntry: options.sourceEntry ?? makeSourceEntry(),
    targetSharedId: options.targetSharedId ?? null,
    sequence,
    previousEventId: previousFor(sequence, options.previousEventId),
    expected: options.expected ?? { kind: "absent" },
    kind: "put",
    payload: options.payload ?? defaultPutPayload(),
    sourceCommit: options.sourceCommit ?? "a".repeat(40),
  };
}

export function makeWithdrawEvent(
  options: PutEventOptions = {},
): CollectionEvent {
  const sequence = options.sequence ?? 1;
  return {
    version: 1,
    eventId: options.eventId ?? makeUuid(102),
    destination: options.destination ?? "acme",
    policyHash: options.policyHash ?? POLICY_HASH,
    sourceEntry: options.sourceEntry ?? makeSourceEntry(),
    targetSharedId: options.targetSharedId ?? null,
    sequence,
    previousEventId: previousFor(sequence, options.previousEventId),
    expected: options.expected ?? { kind: "revision", value: 1 },
    kind: "withdraw",
    payload: {},
    sourceCommit: options.sourceCommit ?? "b".repeat(40),
  };
}

export function makeRestoreEvent(
  options: PutEventOptions = {},
): CollectionEvent {
  const sequence = options.sequence ?? 1;
  return {
    version: 1,
    eventId: options.eventId ?? makeUuid(103),
    destination: options.destination ?? "acme",
    policyHash: options.policyHash ?? POLICY_HASH,
    sourceEntry: options.sourceEntry ?? makeSourceEntry(),
    targetSharedId: options.targetSharedId ?? null,
    sequence,
    previousEventId: previousFor(sequence, options.previousEventId),
    expected: options.expected ?? { kind: "revision", value: 2 },
    kind: "restore",
    payload: {},
    sourceCommit: options.sourceCommit ?? "c".repeat(40),
  };
}

/**
 * sequence gap の受入 fixture: 1 → 3 → 4 が届き、2 が未到着。
 * 3 は未到着の 2 を前件にするので deferred、4 は 3 の採用待ち。
 */
export function sequenceGapScenario(): {
  machineId: string;
  repoKey: string;
  events: CollectionEvent[];
  missingEventId: string;
} {
  const missingEventId = makeUuid(201);
  const first = makePutEvent({
    eventId: makeUuid(202),
    sequence: 1,
    previousEventId: null,
    payload: { ...defaultPutPayload(), body: "一つ目" },
  });
  const third = makePutEvent({
    eventId: makeUuid(203),
    sequence: 3,
    previousEventId: missingEventId,
    expected: { kind: "revision", value: 1 },
    payload: { ...defaultPutPayload(), body: "三つ目" },
  });
  const fourth = makePutEvent({
    eventId: makeUuid(204),
    sequence: 4,
    previousEventId: makeUuid(203),
    expected: { kind: "revision", value: 2 },
    payload: { ...defaultPutPayload(), body: "四つ目" },
  });
  return {
    machineId: MACHINE_ID,
    repoKey: REPO_KEY,
    events: [first, third, fourth],
    missingEventId,
  };
}

/** alias と tombstone の受入 fixture: alias → canonical、canonical は撤回済み。 */
export function tombstoneAliasScenario(): CatalogState {
  return {
    version: 1,
    origins: [
      {
        machineId: MACHINE_ID,
        repoKey: REPO_KEY,
        localId: "L-000000000001",
        sharedId: CANONICAL_SHARED_ID,
      },
      {
        machineId: OTHER_MACHINE_ID,
        repoKey: "github.com/acme/site",
        localId: "L-000000000002",
        sharedId: ALIAS_SHARED_ID,
      },
    ],
    aliases: [{ aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID }],
    tombstones: [
      { sharedId: CANONICAL_SHARED_ID, revision: 3, eventId: makeUuid(301) },
    ],
    processedEvents: [{ eventId: makeUuid(302), hash: POLICY_HASH }],
  };
}

/** 停止復旧の受入 fixture: 採用済み・前件失敗・未到着が混在する。 */
export function stoppedChainScenario(): CollectionReceipt[] {
  return [
    {
      outcome: "accepted",
      eventId: makeUuid(202),
      sharedId: CANONICAL_SHARED_ID,
      revision: 1,
    },
    {
      outcome: "rejected",
      eventId: makeUuid(203),
      reason: "predecessor-failed",
    },
    {
      outcome: "deferred",
      eventId: makeUuid(204),
      missingEventId: makeUuid(201),
    },
  ];
}

/** merged-id receipt は canonical ID を返す。 */
export function mergedIdReceipt(): CollectionReceipt {
  return {
    outcome: "rejected",
    eventId: makeUuid(205),
    reason: "merged-id",
    canonicalId: CANONICAL_SHARED_ID,
  };
}

/**
 * journal は本文と同じ commit に入るため、その commit 自身の SHA を持てない。
 * 含んでいる commit の SHA は走査側が外側から与える、という区別を示す fixture。
 */
export function journalScenario(): {
  journal: CollectionJournalEntry;
  containingCommit: string;
} {
  return {
    journal: {
      version: 1,
      transactionId: makeUuid(401),
      machineId: MACHINE_ID,
      repoKey: REPO_KEY,
      localId: "L-000000000001",
      operation: "update",
      move: null,
      payloadHash: POLICY_HASH,
      route: {
        kind: "routed",
        destinationId: "acme",
        channel: "learnings",
        policyHash: POLICY_HASH,
        eventId: makeUuid(402),
        targetSharedId: CANONICAL_SHARED_ID,
        sequence: 3,
        previousEventId: makeUuid(201),
        expected: { kind: "revision", value: 2 },
      },
    },
    containingCommit: "f".repeat(40),
  };
}

/** origin 読み取り用の git 差し替え。origin 以外の問い合わせは失敗させる。 */
export function originGit(urls: readonly string[]): RunGit {
  return (args) => {
    if (args.join(" ") !== "config --get-all remote.origin.url")
      return { ok: false, status: 1 };
    return { ok: true, stdout: urls.join("\n") };
  };
}

/** origin が無い repo（status 1）。upstream だけがある場合の再現にも使う。 */
export const noOriginGit: RunGit = () => ({ ok: false, status: 1 });

export function gitError(status = 128): RunGit {
  return () => ({ ok: false, status });
}

/** 設定ファイルの差し替え。missing/symlink を明示できる。 */
export function memoryConfigIo(
  files: Readonly<Record<string, string>>,
  symlinks: readonly string[] = [],
): {
  fileKind: (path: string) => FsKind;
  readText: (
    path: string,
  ) =>
    | { ok: true; text: string }
    | { ok: false; reason: "missing" | "unreadable" };
} {
  return {
    fileKind: (path) => {
      if (symlinks.includes(path)) return "symlink";
      return Object.hasOwn(files, path) ? "file" : "missing";
    },
    readText: (path) => {
      const text = files[path];
      return text === undefined
        ? { ok: false, reason: "missing" }
        : { ok: true, text };
    },
  };
}

/**
 * 会社の設定例。source と destination は別物で、storage の owner だけでは
 * source を許可しない。sourceRepo の完全一致と sourceOwner の一致を 1 本ずつ置く。
 */
export function sampleConfigDocument(): Record<string, unknown> {
  return {
    version: 1,
    learningsEnabled: true,
    authProfiles: {
      acme: {
        kind: "token-env",
        host: "github.com",
        expectedLogin: "octocat",
        tokenEnv: "ACME_GH_TOKEN",
      },
    },
    destinations: [
      {
        id: "acme",
        feedbackRepo: "github.com/different-org/knowledge-feedback",
        learningsRepo: "github.com/different-org/knowledge",
        authProfile: "acme",
      },
    ],
    routes: [
      {
        sourceRepo: "github.com/company/product",
        destination: "acme",
      },
      {
        sourceOwner: "github.com/company",
        destination: "acme",
      },
    ],
  };
}

function parseOrThrow(document: unknown): CollectionConfig {
  const parsed = parseCollectionConfig(document);
  if (!parsed.ok) throw new Error(`fixture config invalid: ${parsed.reason}`);
  return parsed.config;
}

export function sampleConfig(): CollectionConfig {
  return parseOrThrow(sampleConfigDocument());
}

/** 明示 personal 設定: feedback と learnings を同じ repo に置き、認証は token-env。 */
export function personalTokenConfigDocument(
  overrides: { learningsRepo?: string | null; tokenEnv?: string } = {},
): Record<string, unknown> {
  return {
    version: 1,
    learningsEnabled: true,
    authProfiles: {
      personal: {
        kind: "token-env",
        host: "github.com",
        expectedLogin: "berlysia",
        tokenEnv: overrides.tokenEnv ?? "PERSONAL_GH_TOKEN",
      },
    },
    destinations: [
      {
        id: "personal",
        feedbackRepo: "github.com/berlysia/dotfiles-feedback",
        learningsRepo:
          overrides.learningsRepo === undefined
            ? "github.com/berlysia/dotfiles-feedback"
            : overrides.learningsRepo,
        authProfile: "personal",
      },
    ],
  };
}

export function personalTokenConfig(
  overrides: { learningsRepo?: string | null; tokenEnv?: string } = {},
): CollectionConfig {
  return parseOrThrow(personalTokenConfigDocument(overrides));
}

export function personalLearningsConfig(): CollectionConfig {
  return personalTokenConfig({
    learningsRepo: "github.com/berlysia/learnings",
  });
}

/** 明示 personal 設定: 認証だけを ghtkn（ローカルの GitHub App user token）にする。 */
export function personalGhtknConfigDocument(): Record<string, unknown> {
  return {
    version: 1,
    learningsEnabled: true,
    authProfiles: {
      personal: {
        kind: "ghtkn",
        host: "github.com",
        expectedLogin: "berlysia",
      },
    },
    destinations: [
      {
        id: "personal",
        feedbackRepo: "github.com/berlysia/dotfiles-feedback",
        learningsRepo: "github.com/berlysia/dotfiles-feedback",
        authProfile: "personal",
      },
    ],
  };
}

export function personalGhtknConfig(): CollectionConfig {
  return parseOrThrow(personalGhtknConfigDocument());
}

/** 指定 channel の DestinationRef。feedback と learnings で repo が変わる。 */
export function destinationRefFor(
  config: CollectionConfig,
  id: string,
  channel: Channel,
): DestinationRef {
  const destination = config.destinations.find((entry) => entry.id === id);
  if (destination === undefined) throw new Error(`missing destination: ${id}`);
  const repo =
    channel === "feedback"
      ? destination.feedbackRepo
      : destination.learningsRepo;
  if (repo === null)
    throw new Error(`destination has no ${channel} repo: ${id}`);
  return {
    id: destination.id,
    repo,
    authProfile: destination.authProfile,
    policyHash: destination.policyHash,
  };
}

export function fakeRunGh(handler: (call: AuthGhCall) => AuthGhOutcome): {
  calls: AuthGhCall[];
  runGh: (call: AuthGhCall) => Promise<AuthGhOutcome>;
} {
  const calls: AuthGhCall[] = [];
  return {
    calls,
    runGh: async (call) => {
      calls.push(call);
      return handler(call);
    },
  };
}

export const ghOk = (stdout: string): AuthGhOutcome => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

export type FakeGhtknRunner = {
  calls: AuthGhtknCall[];
  runGhtkn: (call: AuthGhtknCall) => AuthGhtknOutcome;
};

/** ghtkn の起動差し替え。呼ばれた回数と引数を控える。 */
export function fakeRunGhtkn(
  handler: (call: AuthGhtknCall) => AuthGhtknOutcome,
): FakeGhtknRunner {
  const calls: AuthGhtknCall[] = [];
  return {
    calls,
    runGhtkn: (call) => {
      calls.push(call);
      return handler(call);
    },
  };
}

export const ghtknOk = (stdout: string): AuthGhtknOutcome => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

export const ghtknFail = (code: number, stderr: string): AuthGhtknOutcome => ({
  code,
  stdout: "",
  stderr,
  timedOut: false,
});

export const ghtknTimeout = (): AuthGhtknOutcome => ({
  code: null,
  stdout: "",
  stderr: "",
  timedOut: true,
});

export const ghtknMissing = (): AuthGhtknOutcome => ({
  code: null,
  stdout: "",
  stderr: "",
  spawnError: "ENOENT",
  timedOut: false,
});

export const ghFail = (code: number, stderr: string): AuthGhOutcome => ({
  code,
  stdout: "",
  stderr,
  timedOut: false,
});

export function repoViewJson(
  overrides: Partial<{
    isPrivate: boolean;
    owner: string;
    viewerPermission: string;
  }> = {},
): string {
  return JSON.stringify({
    isPrivate: overrides.isPrivate ?? true,
    owner: { login: overrides.owner ?? "acme" },
    viewerPermission: overrides.viewerPermission ?? "WRITE",
  });
}
