#!/usr/bin/env bun
/**
 * Unified usage CLI for Claude / Codex / Cursor / Z.ai (Coding Plan) / OpenCode Go (estimated) / Sarashina.
 *
 *   ai-usage                 fetch every provider as readable text (partial failures OK)
 *   ai-usage claude|codex|cursor|zai|opencode-go|sarashina
 *   claude-usage|codex-usage|…  thin wrappers that pin the provider
 */

import { formatHuman } from "./human.ts";
import { type FetchOpts } from "./lib.ts";
import { fetchClaudeUsage } from "./providers/claude.ts";
import { fetchCodexUsage } from "./providers/codex.ts";
import { fetchCursorUsage } from "./providers/cursor.ts";
import { fetchOpencodeGoUsage } from "./providers/opencode-go.ts";
import {
  fetchSarashinaUsage,
  SARASHINA_MODELS_URL,
} from "./providers/sarashina.ts";
import { fetchZaiUsage } from "./providers/zai.ts";
import {
  type ProviderSummary,
  summarizeClaude,
  summarizeCodex,
  summarizeCursor,
  summarizeOpencodeGo,
  summarizeSarashina,
  summarizeZai,
} from "./summary.ts";

export const PROVIDERS = [
  "claude",
  "codex",
  "cursor",
  "zai",
  "opencode-go",
  "sarashina",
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
  zai: fetchZaiUsage,
  "opencode-go": (opts) => fetchOpencodeGoUsage(opts),
  sarashina: (opts) => fetchSarashinaUsage(opts, SARASHINA_MODELS_URL),
};

const SUMMARIZERS: Record<
  ProviderId,
  (data: Record<string, unknown>) => ProviderSummary
> = {
  claude: summarizeClaude,
  codex: summarizeCodex,
  cursor: summarizeCursor,
  zai: summarizeZai,
  "opencode-go": summarizeOpencodeGo,
  sarashina: summarizeSarashina,
};

function printHelp(): void {
  process.stdout.write(`Usage: ai-usage [provider...] [options]

Fetch account usage for Claude, Codex, Cursor, Z.ai, OpenCode Go, and/or Sarashina.
By default, prints one readable line per provider.

Providers (default: all):
  claude     Anthropic OAuth /usage (5h + weekly)
  codex      Codex app-server account/rateLimits/read
  cursor     Cursor DashboardService period usage
  zai        Z.ai Coding Plan quota (via OpenCode auth)
  opencode-go  OpenCode Go (ESTIMATED from local opencode.db token counts: 5h $12,
             weekly $30, monthly $60; other machines and Console use are not seen)
  sarashina  Reachability of api.sarashina.ai (key stored by opencode auth login); no
             usage API exists, and the chat RPM is not observed

Options:
  --json               JSON instead of text (payload for one provider, envelope for several)
  --summary            JSON in the same shape for every provider (see below)
  --details            JSON only. Codex: also token activity; Z.ai: also 24h model/tool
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
Cursor has neither window, so both are null. Sarashina has neither window
either; it adds "unmetered": true when /v1/models lists the model (or answers
429, which also sets exhausted). Without a stored sarashina key it is ok with no
windows and no "unmetered".
OpenCode Go is estimated; its month ($60) is only in the --json payload and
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

  const ids: ProviderId[] =
    opts.providers === "all" ? [...PROVIDERS] : opts.providers;
  const fetchOpts: FetchOpts = {
    timeoutMs: opts.timeoutMs,
    verbose: opts.verbose,
    details: opts.details,
    ...(opts.authFile !== undefined ? { authFile: opts.authFile } : {}),
  };

  const results = await Promise.all(ids.map((id) => fetchOne(id, fetchOpts)));

  if (!opts.summary && !opts.json) {
    process.stdout.write(
      formatHuman(
        results.map((result) =>
          result.ok
            ? {
                ...result,
                summary: SUMMARIZERS[result.provider](result.data),
              }
            : result,
        ),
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
