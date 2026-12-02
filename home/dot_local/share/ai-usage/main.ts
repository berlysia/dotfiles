#!/usr/bin/env bun
/**
 * Unified usage CLI for Claude / Codex / Cursor / OpenCode Go / Sarashina / Antigravity / Muse.
 *
 *   ai-usage                 fetch every provider as readable text (partial failures OK)
 *   ai-usage claude|codex|cursor|opencode-go|sarashina|antigravity|muse
 *   claude-usage|codex-usage|…  thin wrappers that pin the provider
 */

import { formatHuman } from "./human.ts";
import { type FetchOpts } from "./lib.ts";
import { fetchClaudeUsage } from "./providers/claude.ts";
import { fetchAntigravityUsage } from "./providers/antigravity.ts";
import { fetchCodexUsage } from "./providers/codex.ts";
import { fetchCursorUsage } from "./providers/cursor.ts";
import { fetchMuseUsage } from "./providers/muse.ts";
import { fetchOpencodeGoUsage } from "./providers/opencode-go.ts";
import {
  fetchSarashinaUsage,
  SARASHINA_MODELS_URL,
} from "./providers/sarashina.ts";
import {
  type ProviderSummary,
  summarizeClaude,
  summarizeAntigravity,
  summarizeCodex,
  summarizeCursor,
  summarizeMuse,
  summarizeOpencodeGo,
  summarizeSarashina,
} from "./summary.ts";
import { RETENTION_MS, type Observation } from "./history-types.ts";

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

type CliOptions = FetchOpts & {
  help: boolean;
  summary: boolean;
  json: boolean;
  providers: ProviderId[] | "all";
};

const FETCHERS: Record<
  ProviderId,
  (opts: FetchOpts) => Promise<Record<string, unknown>>
> = {
  claude: fetchClaudeUsage,
  codex: fetchCodexUsage,
  cursor: fetchCursorUsage,
  "opencode-go": (opts) => fetchOpencodeGoUsage(opts),
  sarashina: (opts) => fetchSarashinaUsage(opts, SARASHINA_MODELS_URL),
  antigravity: (opts) => fetchAntigravityUsage(opts),
  muse: (opts) => fetchMuseUsage(opts),
};

const SUMMARIZERS: Record<
  ProviderId,
  (data: Record<string, unknown>) => ProviderSummary
> = {
  claude: summarizeClaude,
  codex: summarizeCodex,
  cursor: summarizeCursor,
  "opencode-go": summarizeOpencodeGo,
  sarashina: summarizeSarashina,
  antigravity: summarizeAntigravity,
  muse: summarizeMuse,
};

function localTime(timestamp: number): string | null {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getMonth() + 1)}/${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function lastAntigravityUsage(
  observations: readonly Observation[],
  now: number,
  since: number,
): string | null {
  const latest = new Map<"five_hour" | "seven_day", Observation>();
  for (const row of observations) {
    if (
      row.provider !== "antigravity" ||
      row.sampledAt < since ||
      row.sampledAt > now ||
      (row.id !== "five_hour" && row.id !== "seven_day") ||
      !Number.isFinite(row.usedPercent)
    )
      continue;
    const previous = latest.get(row.id);
    if (!previous || row.sampledAt > previous.sampledAt)
      latest.set(row.id, row);
  }
  const rows = [...latest.values()];
  if (!rows.length) return null;
  const observedTime = localTime(Math.max(...rows.map((row) => row.sampledAt)));
  if (!observedTime) return null;
  const parts: string[] = [];
  for (const [id, label] of [
    ["five_hour", "5h"],
    ["seven_day", "week"],
  ] as const) {
    const row = latest.get(id);
    if (!row) continue;
    const resetTime = row.resetsAt === null ? null : localTime(row.resetsAt);
    parts.push(
      `${label} ${Math.floor(row.usedPercent)}%${resetTime ? ` (${resetTime})` : ""}`,
    );
  }
  return parts.length ? `; last ${observedTime}: ${parts.join("  ")}` : null;
}

function printHelp(): void {
  process.stdout.write(`Usage: ai-usage [provider...] [options]

Fetch account usage for Claude, Codex, Cursor, OpenCode Go, Sarashina, Antigravity, and Muse.
By default, prints one readable line per provider.

Providers (default: all):
  claude     Anthropic OAuth /usage (5h + weekly)
  codex      Codex app-server account/rateLimits/read
  cursor     Cursor DashboardService period usage
  opencode-go  OpenCode Go usage API (5h, weekly, monthly); falls back to an
             ESTIMATED local token count when the API is unavailable
  sarashina  Reachability of api.sarashina.ai (key stored by opencode auth login); no
             usage API exists, and the chat RPM is not observed
  antigravity  Gemini 5h and weekly quotas, read from "agy -p /usage"; the Claude and
             GPT group is listed only while in use. The agy command is taken from
             AI_USAGE_AGY (default: agy on PATH), so it runs whatever that names
  muse       Weekly usage of the Muse agent, asked over torifune (muse-usage/v1). The
             reply arrives up to ~30 minutes later, so a run shows the latest reply
             received; "awaiting reply" before the first one. Needs the torifune
             client (AI_USAGE_TORIFUNE_CLIENT) and profile, else "not configured"

Options:
  current [provider...]  Normalized current values (shared 5 minute cache)
  history [provider...]  Normalized history and current support states; no network
    --db <path>         Override AI_USAGE_DB / XDG_STATE_HOME/ai-usage/usage.db
    --since <epoch-ms>  History range (default: 7 days, plus preceding observations)
    --migrate-dashboard <path>  Back up and import a legacy Dashboard usage.db once
    --spool-dir <path>  Incrementally import a legacy Claude spool directory
  --json               JSON instead of text (payload for one provider, envelope for several)
  --summary            JSON in the same shape for every provider (see below)
  --details            JSON only. Codex: also token activity
  --timeout <seconds>  Per-request timeout (default: 20)
  --verbose            JSON only. Codex: keep app-server stderr
  --auth-file <path>   Override credentials path for the selected provider
  -h, --help           Show this help

With --json, when one provider is selected, stdout is that provider's payload.
With --json, when several (or all) are selected, stdout is:
  { "fetchedAt", "providers": { "<id>": { "ok": true, "data": ... }
                              | { "ok": false, "error": "..." } } }
With --summary (JSON), stdout always uses that envelope (even for one provider),
and each successful entry is
  { "ok": true,
    "fiveHour": { "usedPercent", "resetsAt" } | null,
    "weekly":   { "usedPercent", "resetsAt" } | null,
    "exhausted": true when a window is at 100% or the provider refuses use }
Cursor reports the weekly window when its plan identifies it. Sarashina has
neither window; it adds "unmetered": true when /v1/models lists the model (or answers
429, which also sets exhausted). Without a stored sarashina key it is ok with no
windows and no "unmetered".
OpenCode Go uses server percentages and reset times. The month is in the --json payload and
sets "exhausted" in the summary. Without an active opencode-go credential it fails
(not configured) rather than reporting 0%.
Failures are written on the provider's line in text and on stderr in JSON.
Exit 0 if every selected provider succeeds; 1 if any fail; 2 on bad args.
`);
}

function isProviderId(value: string): value is ProviderId {
  return (PROVIDERS as readonly string[]).includes(value);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    timeoutMs: 20_000,
    verbose: false,
    details: false,
    help: false,
    summary: false,
    json: false,
    providers: "all",
  };
  const selected: ProviderId[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--details" || arg === "--usage") {
      // --usage kept as alias for former codex-usage flag
      opts.details = true;
    } else if (arg === "--summary") {
      opts.summary = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--verbose") {
      opts.verbose = true;
    } else if (arg === "--auth-file") {
      const path = argv[++i];
      if (!path) throw new Error("--auth-file needs a path");
      opts.authFile = path;
    } else if (arg.startsWith("--auth-file=")) {
      opts.authFile = arg.slice("--auth-file=".length);
    } else if (arg === "--timeout") {
      const raw = argv[++i];
      const seconds = Number(raw);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error(
          `--timeout needs a positive number of seconds, got ${raw}`,
        );
      }
      opts.timeoutMs = Math.round(seconds * 1000);
    } else if (arg.startsWith("--timeout=")) {
      const seconds = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error(
          `--timeout needs a positive number of seconds, got ${arg}`,
        );
      }
      opts.timeoutMs = Math.round(seconds * 1000);
    } else if (arg === "all") {
      opts.providers = "all";
    } else if (isProviderId(arg)) {
      selected.push(arg);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (selected.length > 0) opts.providers = selected;
  return opts;
}

async function fetchOne(
  id: ProviderId,
  opts: FetchOpts,
): Promise<
  | { provider: ProviderId; ok: true; data: Record<string, unknown> }
  | { provider: ProviderId; ok: false; error: string }
> {
  try {
    const data = await FETCHERS[id](opts);
    return { provider: id, ok: true, data };
  } catch (error) {
    return {
      provider: id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (
    (command === "current" || command === "history") &&
    !process.argv.includes("--help")
  ) {
    const { runHistoryCommand } = await import("./history-command.ts");
    await runHistoryCommand(command, process.argv.slice(3));
    return;
  }
  if (
    (command === "current" || command === "history") &&
    process.argv.includes("--help")
  ) {
    printHelp();
    return;
  }
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.summary && !opts.authFile) {
    const { runHistoryCommand } = await import("./history-command.ts");
    await runHistoryCommand("current", process.argv.slice(2));
    return;
  }

  const ids: ProviderId[] =
    opts.providers === "all" ? [...PROVIDERS] : opts.providers;
  const fetchOpts: FetchOpts = {
    timeoutMs: opts.timeoutMs,
    verbose: opts.verbose,
    details: opts.details,
    ...(opts.authFile !== undefined ? { authFile: opts.authFile } : {}),
  };

  const results = await Promise.all(ids.map((id) => fetchOne(id, fetchOpts)));

  const lastUsage = new Map<ProviderId, string>();
  if (!opts.authFile) {
    const { HistoryStore } = await import("./history.ts");
    const { normalizeCurrent, unavailable } = await import("./current.ts");
    const { errorCode } = await import("./history-command.ts");
    let store: InstanceType<typeof HistoryStore> | undefined;
    try {
      store = new HistoryStore();
      const activeStore = store;
      if (
        !opts.summary &&
        !opts.json &&
        results.some(
          (result) => result.provider === "antigravity" && !result.ok,
        )
      ) {
        const now = Date.now();
        const since = now - RETENTION_MS;
        const last = lastAntigravityUsage(
          activeStore.read(since, now),
          now,
          since,
        );
        if (last) lastUsage.set("antigravity", last);
      }
      activeStore.transaction(() => {
        for (const result of results) {
          const now = Date.now();
          let state;
          try {
            state = result.ok
              ? normalizeCurrent(result.provider, result.data, now)
              : unavailable(now, errorCode(result.error), "error");
          } catch (error) {
            state = unavailable(now, errorCode(error), "error");
          }
          activeStore.insert(state.windows);
          activeStore.putState(result.provider, state, "api");
        }
      });
    } catch {
      process.stderr.write("ai-usage: history persistence failed\n");
    } finally {
      store?.close();
    }
  }

  if (!opts.summary && !opts.json) {
    process.stdout.write(
      formatHuman(
        results.map((result) => {
          const note = lastUsage.get(result.provider);
          return result.ok
            ? {
                ...result,
                summary: SUMMARIZERS[result.provider](result.data),
                ...(note === undefined ? {} : { note }),
              }
            : {
                ...result,
                error: `${result.error}${note ?? ""}`,
              };
        }),
      ),
    );
    if (results.some((result) => !result.ok)) process.exitCode = 1;
    return;
  }

  if (ids.length === 1 && !opts.summary) {
    const only = results[0];
    if (!only) {
      process.exitCode = 1;
      return;
    }
    if (!only.ok) {
      process.stderr.write(`ai-usage: ${only.provider}: ${only.error}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${JSON.stringify(only.data, null, 2)}\n`);
    return;
  }

  const providers: Record<string, unknown> = {};
  let anyFail = false;
  for (const result of results) {
    if (result.ok) {
      providers[result.provider] = opts.summary
        ? { ok: true, ...SUMMARIZERS[result.provider](result.data) }
        : { ok: true, data: result.data };
    } else {
      anyFail = true;
      providers[result.provider] = { ok: false, error: result.error };
      process.stderr.write(`ai-usage: ${result.provider}: ${result.error}\n`);
    }
  }

  process.stdout.write(
    `${JSON.stringify({ fetchedAt: new Date().toISOString(), providers }, null, 2)}\n`,
  );
  if (anyFail) process.exitCode = 1;
}

await main();
