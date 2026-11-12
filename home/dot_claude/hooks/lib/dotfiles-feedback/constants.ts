export const FEEDBACK_REPO = "berlysia/dotfiles-feedback";
export const PUBLIC_REPO = "berlysia/dotfiles";
export const FEEDBACK_OWNER = "berlysia";
export const SCHEMA_VERSION = 1;
export const FEEDBACK_LABEL = "dotfiles-feedback";
export const FEEDBACK_KINDS = ["bug", "improvement", "missing"] as const;
export const FEEDBACK_LABELS = [
  FEEDBACK_LABEL,
  ...FEEDBACK_KINDS.map((kind) => `kind:${kind}`),
  "triaged:issue",
  "triaged:plan",
  "triaged:reject",
] as const;
export const FEEDBACK_AGENTS = [
  "claude",
  "codex",
  "opencode",
  "human",
  "unknown",
] as const;
export const FEEDBACK_ERRORS = [
  "auth",
  "network",
  "not-private",
  "gh-missing",
  // ghtkn（ローカルの agent）から token を取れなかった種類。unlock や agent の
  // 起動という利用者の操作が要るので、auth へ潰さず記録に残す。
  "credentials-locked",
  "credentials-agent-down",
  "credentials-unavailable",
  "other",
] as const;
export const FIELD_LIMITS = {
  title: 80,
  target: 200,
  body: 8 * 1024,
  reason: 500,
  repoKey: 200,
  host: 100,
} as const;
export const LOCAL_ID_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/;
export const MACHINE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export const VM_ID_PATTERN = /^vm-[0-9a-f]{24}$/;
export const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const LOCAL_ID_RANDOM_BYTES = 6;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const LAST_FLUSH_MAX_AGE_MS = DAY_MS;
export const FLUSH_LOCK_STALE_MS = 35 * 60 * 1000;
export const RETRY_LOCK_STALE_MS = 30 * 1000;
export const REFRESH_LOCK_STALE_MS = 5 * 60 * 1000;
export const CLAIM_STALE_MS = 10 * 60 * 1000;
export const ITEM_DEADLINE_MS = 3 * 60 * 1000;
export const GH_TIMEOUT_MS = 30 * 1000;
export const MAX_PENDING_PER_ORIGIN = 50;
export const MAX_HELD = 50;
export const MAX_FLUSH_ITEMS = 10;
export const MAX_FLUSH_REACQUIRES = 3;
export const RETRY_BASE_MS = 60 * 1000;
export const RETRY_MAX_DELAY_MS = 6 * 60 * 60 * 1000;
export const MAX_RETRY_ATTEMPTS = 20;
export const FAILED_RETENTION_MS = 30 * DAY_MS;
export const MAX_SENT_LINES = 1000;
export const GH_PAGE_SIZE = 100;
export const MAX_VM_OUTBOX_ITEMS = 50;
export const MAX_VM_FILE_BYTES = 16 * 1024;
export const MAX_VM_INGEST_ITEMS = 50;
export const MAX_VM_SCAN_ENTRIES = 200;
export const MAX_VM_FAILED_ITEMS = 100;
export const MAX_VM_UNSUPPORTED_ITEMS = 50;
export const VM_OUTBOX_DIR = "/opt/agent-vm/outbox/dotfiles-feedback";
export const MAX_INTAKE_QUARANTINE = 3;
export const INGEST_LOCK_FILE = "state/ingest.lock";
export const INGEST_LOCK_STALE_MS = 5 * 60 * 1000;
export const INGEST_TIME_LIMIT_MS = 60 * 1000;
export const INTAKE_NAME_PATTERN = /^[0-9a-f]{16}$/;
// CLI と agent-vm の間の語の契約。agent-vm はこの語から警告を作る。
// stdout の 1 行は ingested・failed・discarded・kept の順で、項目を足すときは kept と reason の間に足す。
// 既存の名前と順は変えない。足すときは agent-vm の行の形も同じ変更で直す。
export const INGEST_STDOUT_REASONS = [
  "busy",
  "pending-full",
  "timeout",
  "quarantined",
  "quarantine-full",
  "quarantine-denied",
] as const;
export const INGEST_STDERR_REASONS = [
  "rename-denied",
  "flush-spawn-failed",
  "invalid-argument",
  "unsafe-state-dir",
] as const;
export const CACHE_TEMP_RANDOM_BYTES = 6;
export const FLUSH_LOCK_FILE = "state/flush.lock";
export const LABELS_STATE_FILE = "state/labels.json";
export const LABELS_STATE_MAX_BYTES = 4 * 1024;
export const DOTFILES_REPO_KEY = "github.com/berlysia/dotfiles";
export const RECENT_TRIAGE_WINDOW_MS = 7 * DAY_MS;
export const MAX_RECENT_TRIAGE = 20;
export const INBOX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const ERROR_HINTS: Record<string, string> = {
  auth: "gh auth login、または Claude Code の外で gh-auth のロック解除・承認を行う",
  network: "ネットワークを確認する",
  "not-private": "宛先のリポジトリが private で berlysia のものか確認する",
  "gh-missing": "gh をインストールする",
  other: "時間をおいて flush を再実行する",
};

// ---- plan-5 T1: 宛先つきの保存形式 ------------------------------------------
// 封筒は destination と policyHash を固定して v1 の payload を持つ。旧形式（裸の item）は
// そのまま読める。1 は「宛先つきで書ける最初の版」であり、未知の版は送らない。
export const FEEDBACK_ENVELOPE_VERSION = 1;
// 宛先ごとの領域を置くディレクトリ。旧 root 直下は既存個人用の legacy 領域のままにする。
export const FEEDBACK_DESTINATIONS_DIR = "destinations";
