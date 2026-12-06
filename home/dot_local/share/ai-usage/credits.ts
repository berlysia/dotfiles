/**
 * `ai-usage credits`: estimated remaining monthly API credits that come with
 * a subscription (Claude Max/Ultra, ChatGPT Pro).
 *
 * Neither vendor exposes the credit balance over an API, so the estimate is
 * the configured grant minus the organization's spend since the configured
 * billing day, read from the Admin cost APIs. Included credits are spent
 * before purchased ones, so spend above the grant came from purchased credit.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { elapsedPercent, percentText, renderBar, useColor } from "./bar.ts";
import { isRecord, readJsonFile } from "./lib.ts";
import { usesMacOSLoginHome } from "./macos-auth.ts";

export const CREDIT_PROVIDERS = ["claude", "openai"] as const;
export type CreditProvider = (typeof CREDIT_PROVIDERS)[number];

const LABEL: Record<CreditProvider, string> = {
  claude: "Claude API",
  openai: "OpenAI API",
};
const KEY_ENV: Record<CreditProvider, string> = {
  claude: "ANTHROPIC_ADMIN_KEY",
  openai: "OPENAI_ADMIN_KEY",
};
const KEYCHAIN_SERVICE: Record<CreditProvider, string> = {
  claude: "ai-usage-anthropic-admin",
  openai: "ai-usage-openai-admin",
};

const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 31;
const MAX_PAGES = 50;

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type CreditsDeps = {
  now: () => number;
  env: Record<string, string | undefined>;
  /** Parsed config file, or undefined when it does not exist. */
  readConfig: (path: string | undefined) => unknown;
  readKeychain: (service: string) => string | undefined;
  fetch: FetchLike;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** ANSI colors on the text bars; tests leave it out. */
  color?: boolean;
};

type ProviderConfig = { grantUsd: number; cycleDay: number };

type Spend = { spentUsd: number; dataAsOf: number };

type Result =
  | { ok: true; configured: false }
  | {
      ok: true;
      configured: true;
      grantUsd: number;
      spentUsd: number;
      remainingUsd: number;
      estimated: true;
      cycleStart: number;
      resetsAt: number;
      dataAsOf: number;
    }
  | { ok: false; error: string };

function defaultConfigPath(env: CreditsDeps["env"]): string {
  if (env.AI_USAGE_CREDITS_CONFIG) return env.AI_USAGE_CREDITS_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "ai-usage", "credits.json");
}

export function defaultDeps(): CreditsDeps {
  return {
    now: () => Date.now(),
    env: process.env,
    readConfig: (path) => {
      const file = path ?? defaultConfigPath(process.env);
      return existsSync(file) ? readJsonFile(file) : undefined;
    },
    readKeychain: (service) => {
      if (!usesMacOSLoginHome()) return undefined;
      const result = spawnSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-w"],
        { encoding: "utf8", timeout: 5000 },
      );
      const value = result.status === 0 ? result.stdout.trim() : "";
      return value || undefined;
    },
    fetch: (input, init) => fetch(input, init),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    color: useColor(process.stdout.isTTY, process.env),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate();
}

function cycleDate(year: number, month: number, day: number): Date {
  const normalized = new Date(year, month, 1);
  const y = normalized.getFullYear();
  const m = normalized.getMonth();
  return new Date(y, m, Math.min(day, daysInMonth(y, m)));
}

/**
 * The billing cycle containing `now`, in local time: it starts at 00:00 on
 * the latest `cycleDay` not after today (rounded down to the month's last day
 * when the month is shorter) and ends at the next one.
 */
export function cycleBounds(
  now: number,
  cycleDay: number,
): { start: number; end: number } {
  const today = new Date(now);
  const y = today.getFullYear();
  const m = today.getMonth();
  const thisMonth = cycleDate(y, m, cycleDay);
  const start = today >= thisMonth ? thisMonth : cycleDate(y, m - 1, cycleDay);
  const end = cycleDate(start.getFullYear(), start.getMonth() + 1, cycleDay);
  return { start: start.getTime(), end: end.getTime() };
}

function parseConfig(raw: unknown, provider: CreditProvider) {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error("invalid config: not an object");
  const entry = raw[provider];
  if (entry === undefined) return undefined;
  if (
    !isRecord(entry) ||
    typeof entry.grantUsd !== "number" ||
    !Number.isFinite(entry.grantUsd) ||
    entry.grantUsd <= 0 ||
    typeof entry.cycleDay !== "number" ||
    !Number.isInteger(entry.cycleDay) ||
    entry.cycleDay < 1 ||
    entry.cycleDay > 31
  )
    throw new Error(
      `invalid config: ${provider} needs grantUsd > 0 and cycleDay 1-31`,
    );
  return { grantUsd: entry.grantUsd, cycleDay: entry.cycleDay };
}

/** Whole UTC days covering [start, end), split into ranges of at most 31 days. */
function utcRanges(start: number, end: number): Array<[number, number]> {
  const from = Math.floor(start / DAY_MS) * DAY_MS;
  const to = Math.ceil(end / DAY_MS) * DAY_MS;
  const ranges: Array<[number, number]> = [];
  for (let s = from; s < to; s += MAX_RANGE_DAYS * DAY_MS)
    ranges.push([s, Math.min(to, s + MAX_RANGE_DAYS * DAY_MS)]);
  return ranges;
}

async function getJson(
  deps: CreditsDeps,
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const res = await deps.fetch(url.toString(), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`non-JSON response (HTTP ${res.status})`);
  }
  if (!isRecord(body)) throw new Error("unexpected response shape");
  return body;
}

async function paged(
  deps: CreditsDeps,
  base: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  onPage: (body: Record<string, unknown>) => void,
): Promise<void> {
  let page: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const url = new URL(base);
    if (page) url.searchParams.set("page", page);
    const body = await getJson(deps, url, headers, timeoutMs);
    onPage(body);
    if (body.has_more !== true) return;
    if (typeof body.next_page !== "string" || !body.next_page)
      throw new Error("has_more without next_page");
    page = body.next_page;
  }
  throw new Error(`more than ${MAX_PAGES} pages`);
}

function finiteNumber(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n))
    throw new Error("unexpected amount in response");
  return n;
}

/** Anthropic Usage and Cost Analytics API; `cost.amount` is in cents, before credits. */
async function claudeSpend(
  deps: CreditsDeps,
  key: string,
  start: number,
  now: number,
  timeoutMs: number,
): Promise<Spend> {
  const headers = {
    "x-api-key": key,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "analytics-usage-cost-2026-08-24",
  };
  let cents = 0;
  let refreshed: number | undefined;
  for (const [from, to] of utcRanges(start, now)) {
    const url = new URL(
      "https://api.anthropic.com/v1/organizations/analytics/cost",
    );
    url.searchParams.set("starting_at", new Date(from).toISOString());
    url.searchParams.set("ending_at", new Date(to).toISOString());
    url.searchParams.set("time_bucket_width", "1d");
    url.searchParams.set("limit", "1000");
    await paged(deps, url, headers, timeoutMs, (body) => {
      if (!Array.isArray(body.data))
        throw new Error("unexpected response shape");
      for (const row of body.data) {
        const cost = isRecord(row) ? row.cost : undefined;
        if (!isRecord(cost)) throw new Error("unexpected response shape");
        if (cost.currency !== undefined && cost.currency !== "USD")
          throw new Error(`unexpected currency ${String(cost.currency)}`);
        cents += finiteNumber(cost.amount);
      }
      const at =
        typeof body.data_refreshed_at === "string"
          ? Date.parse(body.data_refreshed_at)
          : NaN;
      if (Number.isFinite(at)) refreshed = Math.min(refreshed ?? at, at);
    });
  }
  return { spentUsd: cents / 100, dataAsOf: refreshed ?? now };
}

/** OpenAI organization costs; `amount.value` is in the currency unit. */
async function openaiSpend(
  deps: CreditsDeps,
  key: string,
  start: number,
  now: number,
  timeoutMs: number,
): Promise<Spend> {
  const headers = { authorization: `Bearer ${key}` };
  let usd = 0;
  for (const [from, to] of utcRanges(start, now)) {
    const url = new URL("https://api.openai.com/v1/organization/costs");
    url.searchParams.set("start_time", String(from / 1000));
    url.searchParams.set("end_time", String(to / 1000));
    url.searchParams.set("bucket_width", "1d");
    url.searchParams.set("limit", String(MAX_RANGE_DAYS));
    await paged(deps, url, headers, timeoutMs, (body) => {
      if (!Array.isArray(body.data))
        throw new Error("unexpected response shape");
      for (const bucket of body.data) {
        const results = isRecord(bucket) ? bucket.results : undefined;
        if (!Array.isArray(results))
          throw new Error("unexpected response shape");
        for (const result of results) {
          const amount = isRecord(result) ? result.amount : undefined;
          if (!isRecord(amount)) throw new Error("unexpected response shape");
          if (
            amount.currency !== undefined &&
            String(amount.currency).toLowerCase() !== "usd"
          )
            throw new Error(`unexpected currency ${String(amount.currency)}`);
          usd += finiteNumber(amount.value);
        }
      }
    });
  }
  return { spentUsd: usd, dataAsOf: now };
}

const cents = (value: number) => Math.round(value * 100) / 100;

async function runOne(
  provider: CreditProvider,
  rawConfig: unknown,
  deps: CreditsDeps,
  timeoutMs: number,
): Promise<Result> {
  let key: string | undefined;
  try {
    const config: ProviderConfig | undefined = parseConfig(rawConfig, provider);
    if (!config) return { ok: true, configured: false };
    key =
      deps.env[KEY_ENV[provider]]?.trim() ||
      deps.readKeychain(KEYCHAIN_SERVICE[provider]);
    if (!key)
      throw new Error(
        `no admin key (set ${KEY_ENV[provider]} or the Keychain item "${KEYCHAIN_SERVICE[provider]}")`,
      );
    const now = deps.now();
    const { start, end } = cycleBounds(now, config.cycleDay);
    const spend = await (provider === "claude" ? claudeSpend : openaiSpend)(
      deps,
      key,
      start,
      now,
      timeoutMs,
    );
    const spentUsd = cents(spend.spentUsd);
    return {
      ok: true,
      configured: true,
      grantUsd: config.grantUsd,
      spentUsd,
      remainingUsd: cents(Math.max(0, config.grantUsd - spend.spentUsd)),
      estimated: true,
      cycleStart: start,
      resetsAt: end,
      dataAsOf: spend.dataAsOf,
    };
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (key) message = message.split(key).join("[redacted]");
    return { ok: false, error: message };
  }
}

function money(value: number): string {
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}

function localStamp(ms: number, withTime: boolean): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  const date = `${two(d.getMonth() + 1)}/${two(d.getDate())}`;
  return withTime
    ? `${date} ${two(d.getHours())}:${two(d.getMinutes())}`
    : date;
}

function formatLine(
  provider: CreditProvider,
  result: Result,
  now: number,
  color: boolean,
): string {
  const label = LABEL[provider];
  if (!result.ok) return `${label}  error: ${result.error}\n`;
  if (!result.configured) return `${label}  not configured\n`;
  const used =
    result.grantUsd > 0 ? (result.spentUsd / result.grantUsd) * 100 : 100;
  const elapsed = elapsedPercent(result.cycleStart, result.resetsAt, now);
  const time = elapsed === null ? "time    ?" : `time ${percentText(elapsed)}`;
  return (
    `${label}  ${renderBar(used, elapsed, color)}  used ${percentText(used)}  ${time}` +
    `  $${result.remainingUsd.toFixed(2)} left of ${money(result.grantUsd)} (est.)` +
    `  spent $${result.spentUsd.toFixed(2)}` +
    `  resets ${localStamp(result.resetsAt, false)}` +
    `  data ${localStamp(result.dataAsOf, true)}\n`
  );
}

function toJson(result: Result): Record<string, unknown> {
  if (!result.ok || !result.configured) return result;
  return {
    ...result,
    cycleStart: new Date(result.cycleStart).toISOString(),
    resetsAt: new Date(result.resetsAt).toISOString(),
    dataAsOf: new Date(result.dataAsOf).toISOString(),
  };
}

export const CREDITS_HELP = `Usage: ai-usage credits [claude|openai] [options]

Estimated remaining monthly API credits included with a subscription
(Claude Max/Ultra, ChatGPT Pro). Neither vendor has a balance API, so this
prints grant - spend since the billing day, read from the Admin cost APIs.
Claude cost data can lag by up to 24 hours; "data" shows its time.

Config: ~/.config/ai-usage/credits.json (or AI_USAGE_CREDITS_CONFIG)
  { "claude": { "grantUsd": 200, "cycleDay": 21 },
    "openai": { "grantUsd": 100, "cycleDay": 3 } }
Admin keys: ANTHROPIC_ADMIN_KEY / OPENAI_ADMIN_KEY, else on macOS the
  Keychain items "ai-usage-anthropic-admin" / "ai-usage-openai-admin".

Options:
  --json              JSON: { "fetchedAt", "providers": { "<id>": ... } }
  --config <path>     Config file path
  --timeout <seconds> Per-request timeout (default: 20)
  -h, --help          Show this help

Providers without config print "not configured" and do not fail.
Exit 0 if every configured provider succeeds; 1 if any fail; 2 on bad args.
`;

export async function runCredits(
  argv: string[],
  deps: CreditsDeps = defaultDeps(),
): Promise<number> {
  const selected: CreditProvider[] = [];
  let json = false;
  let configPath: string | undefined;
  let timeoutMs = 20_000;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      deps.stdout(CREDITS_HELP);
      return 0;
    } else if (arg === "--json") json = true;
    else if (arg === "--config") {
      configPath = argv[++i];
      if (!configPath) {
        deps.stderr("--config needs a path\n");
        return 2;
      }
    } else if (arg === "--timeout") {
      const seconds = Number(argv[++i]);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        deps.stderr("--timeout needs a positive number of seconds\n");
        return 2;
      }
      timeoutMs = Math.round(seconds * 1000);
    } else if ((CREDIT_PROVIDERS as readonly string[]).includes(arg ?? ""))
      selected.push(arg as CreditProvider);
    else {
      deps.stderr(`unknown argument: ${arg}\n`);
      return 2;
    }
  }
  const providers = selected.length ? selected : [...CREDIT_PROVIDERS];

  let rawConfig: unknown;
  let configError: string | undefined;
  try {
    rawConfig = deps.readConfig(configPath);
  } catch (error) {
    configError = `invalid config: ${error instanceof Error ? error.message : String(error)}`;
  }

  const results = await Promise.all(
    providers.map(async (provider) => ({
      provider,
      result:
        configError !== undefined
          ? ({ ok: false, error: configError } as Result)
          : await runOne(provider, rawConfig, deps, timeoutMs),
    })),
  );
  const failed = results.some(({ result }) => !result.ok);

  if (json) {
    const out: Record<string, unknown> = {};
    for (const { provider, result } of results) out[provider] = toJson(result);
    deps.stdout(
      `${JSON.stringify({ fetchedAt: new Date(deps.now()).toISOString(), providers: out }, null, 2)}\n`,
    );
  } else {
    deps.stdout(
      results
        .map(({ provider, result }) =>
          formatLine(provider, result, deps.now(), deps.color ?? false),
        )
        .join(""),
    );
  }
  return failed ? 1 : 0;
}
