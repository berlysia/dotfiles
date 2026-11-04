import { homedir } from "node:os";
import { join } from "node:path";
import { type FetchOpts, isRecord } from "../lib.ts";
import {
  OPENCODE_GO_INTEGRATION_ID,
  readOpencodeCredentialKey,
} from "../opencode-credential.ts";

/**
 * Prefer Go's authenticated usage endpoint. If it is unavailable, estimate
 * consumption from local session_message tokens. That fallback cannot see
 * other machines and uses approximate prices, weights and reset times.
 */
export const OPENCODE_GO_PROVIDER_ID = "opencode-go";
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const MAX_BODY_BYTES = 65_536;
const KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Dollar allowance per window; the plan is one shared $60-a-month pool. */
export const FIVE_HOUR_LIMIT_USD = 12;
export const WEEKLY_LIMIT_USD = 30;
export const MONTHLY_LIMIT_USD = 60;

type Prices = {
  /** USD per 1M tokens. */
  input: number;
  output: number;
  cacheRead: number;
  /** The documentation lists none for the known models; input price stands in. */
  cacheWrite: number;
  /** Monthly allowance of the model's plan row. Consumption scales by 60 / this. */
  monthlyLimitUsd: number;
};

const KNOWN_PRICES: Record<string, Prices> = {
  "glm-5.3-flash": {
    input: 0.15,
    output: 0.5,
    cacheRead: 0.03,
    cacheWrite: 0.15,
    monthlyLimitUsd: 60,
  },
  "kimi-k2.7-code": {
    input: 0.95,
    output: 4,
    cacheRead: 0.19,
    cacheWrite: 0.95,
    monthlyLimitUsd: 60,
  },
  // Prices from opencode's model cache (the up-to-272k-context tier). Luna's
  // row in the Go plan table is not known, so the heaviest weight ($15) applies
  // as for an unknown model.
  "gpt-6-luna": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    monthlyLimitUsd: 15,
  },
};

/**
 * Anything not in the table is counted at the heaviest weight of the Go plan
 * table (a $15 monthly allowance) with premium-model prices, so an unknown
 * model is never undercounted.
 */
const UNKNOWN_PRICES: Prices = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3,
  monthlyLimitUsd: 15,
};

/**
 * Weighted USD charged for a Go row that ended in an error and carries no
 * token counts (an aborted or timed-out run). Its real charge is unknown, so it
 * is counted as one heavy run rather than skipped: the largest review by
 * gpt-6-luna at effort max measured on 2026-11-03 was about 0.12 at the prices
 * below, so a row counts as 0.2.
 */
export const ERROR_ROW_USD = 0.2;

const UNREADABLE = "opencode-go usage unreadable";
const BUSY_TIMEOUT_MS = 200;

type Usage = { at: number; costUsd: number };

export type OpencodeGoWindow = {
  usedUsd: number;
  limitUsd: number;
  /** ISO 8601 of first use in the window plus its length; null when unused. */
  resetsAt: string | null;
};

type OpencodeGoEstimate = {
  configured: true;
  /** The figures are derived from local rows, not reported by OpenCode. */
  estimated: true;
  fallbackReason: string;
  fiveHour: OpencodeGoWindow;
  weekly: OpencodeGoWindow;
  monthly: OpencodeGoWindow;
};

type ReportedWindow = {
  usedPercent: number;
  limited: boolean;
  resetsAt: string;
};
type OpencodeGoReportedUsage = {
  configured: true;
  estimated: false;
  fiveHour: ReportedWindow;
  weekly: ReportedWindow;
  monthly: ReportedWindow;
};
export type OpencodeGoUsage = OpencodeGoEstimate | OpencodeGoReportedUsage;

export type OpencodeGoDeps = {
  /** Injectable so window tests do not wait; defaults to the wall clock. */
  now?: () => number;
  /** Test seam; the CLI path always derives the path from HOME. */
  dbPath?: string;
  /** Test seam; production always calls the fixed URL above. */
  fetch?: typeof globalThis.fetch;
};

function reportedWindow(raw: unknown): ReportedWindow {
  if (
    !isRecord(raw) ||
    (raw.status !== "ok" && raw.status !== "rate-limited") ||
    typeof raw.percent !== "number" ||
    !Number.isFinite(raw.percent) ||
    raw.percent < 0 ||
    raw.percent > 100 ||
    typeof raw.resetsAt !== "string"
  )
    throw new Error("invalid_response");
  const reset = Date.parse(raw.resetsAt);
  if (!Number.isSafeInteger(reset) || reset <= 0)
    throw new Error("invalid_response");
  return {
    usedPercent: raw.percent,
    limited: raw.status === "rate-limited",
    resetsAt: new Date(reset).toISOString(),
  };
}

async function reportedUsage(
  key: string,
  opts: FetchOpts,
  request: typeof globalThis.fetch,
): Promise<{ data: OpencodeGoReportedUsage } | { reason: string }> {
  if (!KEY_PATTERN.test(key)) return { reason: "invalid_credential" };
  let res: Response;
  try {
    res = await request(OPENCODE_GO_USAGE_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch {
    // Never carry fetch's message or cause: they may echo the credential.
    return { reason: "request_failed" };
  }
  try {
    if (res.status !== 200) return { reason: `http_${res.status}` };
    const declared = res.headers.get("content-length");
    if (declared !== null && Number(declared) > MAX_BODY_BYTES)
      return { reason: "invalid_response" };
    if (!res.body) return { reason: "invalid_response" };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) return { reason: "invalid_response" };
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const raw: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(raw) || !isRecord(raw.usage))
      return { reason: "invalid_response" };
    return {
      data: {
        configured: true,
        estimated: false,
        fiveHour: reportedWindow(raw.usage.rolling),
        weekly: reportedWindow(raw.usage.weekly),
        monthly: reportedWindow(raw.usage.monthly),
      },
    };
  } catch {
    return { reason: "invalid_response" };
  } finally {
    // No error body or upstream free text leaves this provider.
    if (res.body && !res.body.locked) {
      try {
        await res.body.cancel();
      } catch {
        // Cleanup failure cannot invalidate a complete usage response.
      }
    }
  }
}

function loadSqlite(): typeof import("node:sqlite") {
  const mod = process.getBuiltinModule("node:sqlite");
  if (mod === undefined) throw new Error("node:sqlite is unavailable");
  return mod;
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(UNREADABLE);
  return value;
}

/** Weighted USD for one assistant row, or null when it is not a Go row. */
function rowCost(raw: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The prefilter matched the provider name, so an unparsable row may be a
    // Go row; skipping it would undercount.
    throw new Error(UNREADABLE);
  }
  if (!isRecord(parsed)) throw new Error(UNREADABLE);
  const model = parsed.model;
  if (!isRecord(model) || model.providerID !== OPENCODE_GO_PROVIDER_ID)
    return null;
  const tokens = parsed.tokens;
  // A run cut off by an error or a timeout leaves a row with no tokens; failing
  // the whole estimate on it would hide the Go window for 31 days.
  if (tokens === undefined && parsed.finish === "error") return ERROR_ROW_USD;
  if (!isRecord(tokens) || !isRecord(tokens.cache)) throw new Error(UNREADABLE);
  const prices =
    (typeof model.id === "string" ? KNOWN_PRICES[model.id] : undefined) ??
    UNKNOWN_PRICES;
  // output and reasoning are separate fields in a row; both are billed at the
  // output price, and adding them errs toward overcounting.
  const usd =
    (tokenCount(tokens.input) * prices.input +
      (tokenCount(tokens.output) + tokenCount(tokens.reasoning)) *
        prices.output +
      tokenCount(tokens.cache.read) * prices.cacheRead +
      tokenCount(tokens.cache.write) * prices.cacheWrite) /
    1_000_000;
  return (usd * MONTHLY_LIMIT_USD) / prices.monthlyLimitUsd;
}

function readRows(dbPath: string, sinceMs: number): Usage[] {
  const usages: Usage[] = [];
  try {
    const db = new (loadSqlite().DatabaseSync)(dbPath, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      // `content` lives inside data and is never selected apart from it nor
      // returned; only the numeric fields leave this function.
      const stmt = db.prepare(
        "SELECT time_created AS at, data FROM session_message WHERE type = 'assistant' AND time_created > ? AND instr(data, ?) > 0",
      );
      for (const r of stmt.all(sinceMs, OPENCODE_GO_PROVIDER_ID) as {
        at: unknown;
        data: unknown;
      }[]) {
        if (typeof r.at !== "number" || typeof r.data !== "string")
          throw new Error(UNREADABLE);
        const costUsd = rowCost(r.data);
        if (costUsd !== null) usages.push({ at: r.at, costUsd });
      }
    } finally {
      db.close();
    }
  } catch {
    // Neither SQLite's message nor a row's text is carried: either could hold
    // message content.
    throw new Error(UNREADABLE);
  }
  return usages;
}

function round(value: number, places: number): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

function windowOf(
  usages: Usage[],
  now: number,
  lengthMs: number,
  limitUsd: number,
  unusedResetsAt: string | null,
): OpencodeGoWindow {
  // A row exactly lengthMs old has left the window.
  const inside = usages.filter((u) => u.at > now - lengthMs);
  if (inside.length === 0)
    return { usedUsd: 0, limitUsd, resetsAt: unusedResetsAt };
  const first = Math.min(...inside.map((u) => u.at));
  return {
    usedUsd: round(
      inside.reduce((sum, u) => sum + u.costUsd, 0),
      9,
    ),
    limitUsd,
    resetsAt: new Date(first + lengthMs).toISOString(),
  };
}

export async function fetchOpencodeGoUsage(
  opts: FetchOpts,
  deps: OpencodeGoDeps = {},
): Promise<OpencodeGoUsage> {
  const now = (deps.now ?? Date.now)();
  const dbPath =
    deps.dbPath ??
    join(homedir(), ".local", "share", "opencode", "opencode.db");
  const key = readOpencodeCredentialKey(dbPath, OPENCODE_GO_INTEGRATION_ID);
  if (key === undefined) {
    throw new Error(
      `opencode-go is not configured: ${dbPath} has no active opencode-go credential (run opencode auth login)`,
    );
  }
  const reported = await reportedUsage(
    key,
    opts,
    deps.fetch ?? globalThis.fetch,
  );
  if ("data" in reported) return reported.data;
  const usages = readRows(dbPath, now - 30 * DAY_MS);
  return {
    configured: true,
    estimated: true,
    fallbackReason: reported.reason,
    fiveHour: windowOf(usages, now, 5 * HOUR_MS, FIVE_HOUR_LIMIT_USD, null),
    // An unused week still reports a reset so a caller that reads a null as
    // "unknown" (delegation's pace) treats it as a fresh window.
    weekly: windowOf(
      usages,
      now,
      7 * DAY_MS,
      WEEKLY_LIMIT_USD,
      new Date(now + 7 * DAY_MS).toISOString(),
    ),
    monthly: windowOf(usages, now, 30 * DAY_MS, MONTHLY_LIMIT_USD, null),
  };
}
