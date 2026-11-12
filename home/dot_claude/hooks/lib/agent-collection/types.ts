// plan-1 / plan-contracts v2 の共有契約。J2〜J7 が同じ型・ID・保存先を扱うための
// 固定の公開面であり、実装の都合で形を変えない。import を持たない（型と定数だけ）。
// I/O・collector・有効ビューの実装は各担当 job が所有し、ここでは型だけを提供する。

export type Channel = "learnings" | "feedback";

/** 宛先の同一性は id と repo と policyHash の組で扱う。 */
export type DestinationRef = {
  id: string;
  repo: string;
  authProfile: string;
  policyHash: string;
};

export type LocalOnlyReason = "unmatched" | "no-sync" | "disabled";
export type BlockedReason =
  | "invalid-config"
  | "ambiguous-origin"
  | "unknown-origin";

export type RouteDecision =
  | { kind: "routed"; sourceRepo: string; destination: DestinationRef }
  | { kind: "local-only"; reason: LocalOnlyReason }
  | { kind: "blocked"; reason: BlockedReason };

export type EntryRef = { destinationId: string; id: string };

export type ExpectedRevision =
  | { kind: "absent" }
  | { kind: "revision"; value: number }
  | { kind: "after-event"; eventId: string };

// ---- 設定（~/.config/agent-collection/config.json） ----------------------------

export const CONFIG_VERSION = 1 as const;
/** destination ID の形。パス片・分岐名の材料になるので狭く固定する。 */
export const DESTINATION_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const PERSONAL_DESTINATION_ID = "personal";
/** 個人判定の既定 owner。ここに一致する origin だけが個人の既定宛先になる。 */
export const DEFAULT_PERSONAL_OWNER = "github.com/berlysia";
/** 既存の個人 feedback の組み込み宛先。 */
export const PERSONAL_FEEDBACK_REPO = "github.com/berlysia/dotfiles-feedback";
/** 組み込み personal feedback だけが使う認証源。明示 profile には使わせない。 */
export const LEGACY_PERSONAL_FEEDBACK_PROFILE = "legacy-personal-feedback";

export type TokenEnvAuthProfile = {
  kind: "token-env";
  host: string;
  expectedLogin: string;
  /** 資格情報を渡す環境変数名。値は設定にもログにも保存しない。 */
  tokenEnv: string;
};

/**
 * ローカルの ghtkn（GitHub App user token を持つ agent）から token を取る profile。
 * token は設定に置かない。host は github.com だけを受理する。
 */
export type GhtknAuthProfile = {
  kind: "ghtkn";
  host: string;
  expectedLogin: string;
};

export type LegacyPersonalFeedbackProfile = {
  kind: "legacy-personal-feedback";
};

export type AuthProfile =
  | TokenEnvAuthProfile
  | GhtknAuthProfile
  | LegacyPersonalFeedbackProfile;

/** token を解決できる profile（legacy は gh-auth wrapper に任せるので含めない）。 */
export type TokenAuthProfile = TokenEnvAuthProfile | GhtknAuthProfile;

export type Destination = {
  id: string;
  feedbackRepo: string | null;
  learningsRepo: string | null;
  authProfile: string;
  /** 設定から派生する値。ファイルには保存せず、整形の差では変わらない。 */
  policyHash: string;
};

/**
 * source（リポジトリ）から destination（保存先）への明示対応。
 * source は「どのリポジトリの学びか」、destination は「どこへ共有するか」であり、
 * 保存先の owner を設定しただけでは、その owner の source を許可しない。
 */
export type ConfigRoute =
  | { kind: "sourceRepo"; sourceRepo: string; destinationId: string }
  | { kind: "sourceOwner"; sourceOwner: string; destinationId: string };

export type CollectionConfig = {
  version: typeof CONFIG_VERSION;
  /** 未設定は false と同じ（学びの通信は無効）。個人分類とは別の軸。 */
  learningsEnabled: boolean;
  /** personal が組み込みか、利用者の明示設定で置き換えられたか。 */
  personalSource: "builtin" | "explicit";
  destinations: readonly Destination[];
  authProfiles: Readonly<Record<string, AuthProfile>>;
  routes: readonly ConfigRoute[];
};

// ---- ID -----------------------------------------------------------------------

/** destination 内で安定した共有 ID。 */
export const SHARED_ID_PATTERN = /^L-[0-9a-f]{12}$/;
/** ローカル store の entry ID（既存の learnings と同じ形）。 */
export const LOCAL_ID_PATTERN = /^L-[0-9a-f]{12}$/;
/** machine ID / event ID / transaction ID。hostname は同一性に使わない。 */
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const POLICY_HASH_PATTERN = /^[0-9a-f]{64}$/;
export const SOURCE_COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;
export const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;
export const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// ---- event --------------------------------------------------------------------

export const EVENT_VERSION = 1 as const;
export const EVENT_KINDS = ["put", "withdraw", "restore"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
/** event 1 件の UTF-8 上限。生の入力バイトにも正規形にも適用する。 */
export const EVENT_UTF8_MAX_BYTES = 16 * 1024;

export type SourceEntry = {
  machineId: string;
  repoKey: string;
  localId: string;
};

export type SharedEntryPayload = {
  title: string;
  body: string;
  on: string | null;
  src: string | null;
  why: string | null;
  /** 元 entry の updated（秒までの UTC）。 */
  updated: string;
};

export type EventBase = {
  version: typeof EVENT_VERSION;
  eventId: string;
  destination: string;
  policyHash: string;
  sourceEntry: SourceEntry;
  /**
   * 明示の共有対象。null は sourceEntry の origin 対応で解決する。
   * 受信済みの entry を直接編集する場合は共有 ID を明示する。
   */
  targetSharedId: string | null;
  sequence: number;
  previousEventId: string | null;
  expected: ExpectedRevision;
  sourceCommit: string;
};

export type PutEvent = EventBase & { kind: "put"; payload: SharedEntryPayload };
export type WithdrawEvent = EventBase & {
  kind: "withdraw";
  payload: Record<string, never>;
};
export type RestoreEvent = EventBase & {
  kind: "restore";
  payload: Record<string, never>;
};
export type CollectionEvent = PutEvent | WithdrawEvent | RestoreEvent;

// ---- receipt ------------------------------------------------------------------

export type ReceiptRejectReason =
  | "sequence-reuse"
  | "missing-predecessor"
  | "predecessor-failed"
  | "merged-id"
  | "cycle"
  | "regression"
  | "foreign-stream"
  | "hash-mismatch"
  | "unknown-origin"
  | "invalid-event"
  | "capacity-exceeded"
  | "tombstone";

/** merged-id 以外の固定 reason code。 */
export type RejectedReceiptReason = Exclude<ReceiptRejectReason, "merged-id">;

/**
 * 終端 receipt は不変。deferred だけ次回評価で置換する。
 * merged-id は canonical ID を返し、暗黙に転送しない。
 */
export type CollectionReceipt =
  | { outcome: "accepted"; eventId: string; sharedId: string; revision: number }
  | {
      outcome: "conflict";
      eventId: string;
      expected: ExpectedRevision;
      currentRevision: number;
    }
  | { outcome: "rejected"; eventId: string; reason: RejectedReceiptReason }
  | {
      outcome: "rejected";
      eventId: string;
      reason: "merged-id";
      canonicalId: string;
    }
  | { outcome: "deferred"; eventId: string; missingEventId: string };

// ---- journal / outbox / lock / cursor ----------------------------------------
//
// journal は本文変更と同じ commit に入るため、その commit 自身の SHA は持てない
// （自分を含む commit の hash は自己参照になる）。含んでいる commit の SHA は
// 走査側が外側から与える。

export type JournalOperation =
  | "add"
  | "update"
  | "remove"
  | "retag"
  | "review-fix"
  | "evict"
  | "promote"
  | "rekey";

/**
 * route が決まらない変更には配送 stream を割り当てない。
 * rekey 保留中は後続配送も保留する（local-only/blocked として記録）。
 */
export type JournalRoute =
  | {
      kind: "routed";
      destinationId: string;
      channel: Channel;
      policyHash: string;
      eventId: string;
      targetSharedId: string | null;
      sequence: number;
      previousEventId: string | null;
      expected: ExpectedRevision;
    }
  | { kind: "unrouted"; reason: "local-only" | "blocked" | "rekey-pending" };

export type CollectionJournalEntry = {
  version: 1;
  transactionId: string;
  machineId: string;
  repoKey: string;
  localId: string;
  operation: JournalOperation;
  /** evict/promote/rekey の移動先。本文は重複保存しない。 */
  move: { fromRepoKey: string; toRepoKey: string } | null;
  payloadHash: string;
  route: JournalRoute;
};

/** outbox の pending/<eventId>.json の中身は event そのもの。 */
export type OutboxEntry = CollectionEvent;

export type SentRecord = {
  eventId: string;
  sentCommit: string;
  remoteTip: string;
};

export type DestinationLock = {
  destinationId: string;
  pid: number;
  hostname: string;
  nonce: string;
  acquiredAt: string;
};

export type ScanCursor = {
  machineId: string;
  repoKey: string;
  lastCommittedRevision: string | null;
  lastTransactionId: string | null;
};

// ---- catalog -----------------------------------------------------------------

export const CATALOG_STATE_VERSION = 1 as const;
export const MAX_EVENTS_PER_RUN = 100;
export const RECEIVE_MAX_BYTES = 16 * 1024 * 1024;
export const CATALOG_MAX_BYTES = 16 * 1024 * 1024;

export const LEARNINGS_INBOX_BRANCH_PREFIX = "agent-learnings/inbox/";
export const LEARNINGS_CATALOG_BRANCH = "agent-learnings/catalog";

export type CatalogOrigin = {
  machineId: string;
  repoKey: string;
  localId: string;
  sharedId: string;
};

export type CatalogAlias = { aliasId: string; canonicalId: string };

export type CatalogTombstone = {
  sharedId: string;
  revision: number;
  eventId: string;
};

export type ProcessedEvent = { eventId: string; hash: string };

export type CatalogState = {
  version: typeof CATALOG_STATE_VERSION;
  origins: readonly CatalogOrigin[];
  aliases: readonly CatalogAlias[];
  tombstones: readonly CatalogTombstone[];
  processedEvents: readonly ProcessedEvent[];
};

// ---- 配送（J3 が実装する。ここでは契約だけ） ---------------------------------

/** catalog / inbox の ref。destination ごとに独立した object store を持つ。 */
export type GitTransportRef = {
  destinationId: string;
  ref: string;
};

/** remote tree の 1 レコード。blob は bytes のまま扱う（テキスト解釈は読む側）。 */
export type RemoteTreeRecord = {
  path: string;
  mode: "100644" | "100755";
  bytes: Uint8Array;
};

export type GitTransportOperation =
  | "readRef"
  | "readTree"
  | "publishTree"
  | "listInboxes";

export type GitTransportError =
  | { kind: "missing-ref"; ref: string }
  | {
      kind: "conflict";
      ref: string;
      expectedTip: string | null;
      actualTip: string;
    }
  | { kind: "not-fast-forward"; ref: string; baseTip: string; newTip: string }
  | { kind: "capacity-exceeded"; limit: number; actual: number }
  | { kind: "invalid-tree"; path: string; reason: string }
  | { kind: "auth" }
  | {
      kind: "io";
      operation: GitTransportOperation;
      reason: string;
    };

export type GitTransportOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: GitTransportError };

export type ReadRefRequest = GitTransportRef;

export type ReadRefResult = { ref: string; tip: string | null };

export type ListInboxesRequest = { destinationId: string };

export type ListInboxesResult = {
  /** inbox/<UUID> の UUID。昇順、重複なし。 */
  machines: readonly string[];
  /** 形の合わない inbox branch の数（名前は持ち出さない）。 */
  ignored: number;
};

export type ReadTreeRequest = GitTransportRef & {
  /** 読み出す commit。null tip の読み出しは missing-ref。 */
  tip: string;
  maxBytes: number;
};

export type ReadTreeResult = {
  ref: string;
  tip: string;
  records: readonly RemoteTreeRecord[];
};

export type PublishTreeRequest = GitTransportRef & {
  /** 公開の前提にする remote tip。違えば conflict として止める。 */
  expectedTip: string | null;
  records: readonly RemoteTreeRecord[];
  message: string;
};

export type PublishTreeResult = {
  ref: string;
  tip: string;
};

/**
 * Git 配送の境界。実装は J3 が所有する。
 * publishTree は expectedTip に対する fast-forward だけを行い、
 * 競合は conflict（actualTip 付き）として返す。
 */
export type CollectionGitTransport = {
  readRef: (
    request: ReadRefRequest,
  ) => Promise<GitTransportOutcome<ReadRefResult>>;
  /** 宛先にある inbox/<UUID> の端末を列挙する（read 系と同じ隔離・資格情報）。 */
  listInboxes: (
    request: ListInboxesRequest,
  ) => Promise<GitTransportOutcome<ListInboxesResult>>;
  readTree: (
    request: ReadTreeRequest,
  ) => Promise<GitTransportOutcome<ReadTreeResult>>;
  publishTree: (
    request: PublishTreeRequest,
  ) => Promise<GitTransportOutcome<PublishTreeResult>>;
};

// ---- I/O 境界（実処理は J2/J3/J4/J6 が所有する） -------------------------------

export type FsKind = "missing" | "file" | "symlink" | "other";

export type ReadTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: "missing" | "unreadable" | "too-large" };

export type CollectionIo = {
  fileKind: (path: string) => FsKind;
  readText: (path: string) => ReadTextResult;
  writeTextAtomic: (
    path: string,
    text: string,
  ) => { ok: true } | { ok: false; reason: "write-failed" };
  listDir: (
    path: string,
  ) =>
    | { ok: true; names: string[] }
    | { ok: false; reason: "missing" | "unreadable" };
};
