export const PROVIDERS = [
  "claude",
  "codex",
  "cursor",
  "opencode-go",
  "sarashina",
  "antigravity",
  "muse",
] as const;
export type ProviderId = (typeof PROVIDERS)[number];
export type WindowId =
  | "five_hour"
  | "seven_day"
  | "monthly"
  | `minutes_${number}`;
export type Observation = {
  provider: ProviderId;
  id: WindowId;
  durationMs: number | null;
  sampledAt: number;
  usedPercent: number;
  resetsAt: number | null;
  estimated: boolean;
  /** An explicit upstream refusal of this window, retained in current state. */
  limited?: boolean;
};
export type ProviderState = {
  checkedAt: number;
  status: "supported" | "unavailable" | "unsupported" | "error";
  reason: string;
  activeWindows: WindowId[];
  windows: Observation[];
  exhausted: boolean;
  /** Upstream refusal independent of a window's reset. */
  refused?: boolean;
  unmetered?: true;
};
export type UsageResponse = {
  v: 1;
  generatedAt: number;
  providers: Partial<Record<ProviderId, ProviderState>>;
  observations?: Observation[];
  importPending: boolean;
  diagnostics: Record<string, number>;
};
export const RETENTION_MS = 7 * 86_400_000;
export const MAX_CURRENT_AGE_MS = 30 * 60_000;
/**
 * How old a window's sample may be and still count as current. Muse answers a
 * query up to ~30 minutes late and is asked every few hours, so its samples
 * live longer than the 30 minutes every other provider gets.
 */
const WINDOW_AGE_MS: Partial<Record<ProviderId, number>> = {
  muse: 4 * 3_600_000,
};
export function maxWindowAgeMs(provider: ProviderId): number {
  return WINDOW_AGE_MS[provider] ?? MAX_CURRENT_AGE_MS;
}
export const DURATIONS = {
  five_hour: 5 * 3_600_000,
  seven_day: RETENTION_MS,
  monthly: 30 * 86_400_000,
};

// Input adapters retain their legacy units only inside the importer.
export type RateLimitWindow = "five_hour" | "seven_day";
export type RateLimitSample = {
  service: "claude_code" | "codex" | "opencode_go" | "cursor";
  window: RateLimitWindow;
  sampledAt: number;
  usedPercent: number;
  resetsAt: number;
};
export type ReadResult = {
  samples: RateLimitSample[];
  skipped: Record<string, number>;
};
export type ImportCursor = {
  identity: string;
  offset: number;
  size: number;
  mtime: number;
  dropping: boolean;
  anchor: string;
};
export type CodexCursor = ImportCursor;
