import { setTimeout as delay } from "node:timers/promises";
import { normalizeCurrent, toSummary, unavailable } from "./current.ts";
import { HistoryStore } from "./history.ts";
import { importSources, type ImportOptions } from "./history-sources.ts";
import {
  PROVIDERS,
  RETENTION_MS,
  type ProviderId,
  type ProviderState,
  type UsageResponse,
} from "./history-types.ts";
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

type Fetcher = (opts: FetchOpts) => Promise<Record<string, unknown>>;
type CommandDeps = {
  createStore?: (file?: string) => HistoryStore;
  fetchers?: Partial<Record<ProviderId, Fetcher>>;
};
const FETCHERS: Record<ProviderId, Fetcher> = {
  claude: fetchClaudeUsage,
  codex: fetchCodexUsage,
  cursor: fetchCursorUsage,
  "opencode-go": (opts) => fetchOpencodeGoUsage(opts),
  sarashina: (opts) => fetchSarashinaUsage(opts, SARASHINA_MODELS_URL),
  antigravity: (opts) => fetchAntigravityUsage(opts),
  muse: (opts) => fetchMuseUsage(opts),
};
export function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/invalid sarashina credential format/.test(message))
    return "invalid_sarashina_credential";
  if (/opencode-go is not configured/.test(message))
    return "opencode_go_not_configured";
  if (message === "invalid_data") return "invalid_data";
  if (
    /401|403|unauthor|permission_denied|credential|not configured|sign.in|auth/i.test(
      message,
    )
  )
    return "authentication";
  if (/timeout|timed.out|abort/i.test(message)) return "timeout";
  return "fetch_failed";
}
export async function fetchState(
  id: ProviderId,
  opts: FetchOpts,
  fetcher: Fetcher = FETCHERS[id],
  now: () => number = Date.now,
): Promise<ProviderState> {
  try {
    return normalizeCurrent(id, await fetcher(opts), now());
  } catch (error) {
    return unavailable(now(), errorCode(error), "error");
  }
}
export async function cachedCurrent(
  store: HistoryStore,
  ids: ProviderId[],
  opts: FetchOpts,
  deps: {
    clock?: () => number;
    ttlMs?: number;
    fetchers?: Partial<Record<ProviderId, Fetcher>>;
  } = {},
) {
  const clock = deps.clock ?? Date.now;
  const leaseMs = Math.max(30_000, opts.timeoutMs * 3 + 10_000);
  await Promise.all(
    ids.map(async (id) => {
      const deadline = Date.now() + leaseMs + 5000;
      while (true) {
        const claimed = store.claim(
          id,
          clock(),
          deps.ttlMs ?? 300_000,
          leaseMs,
        );
        if (claimed.cached) return;
        if (claimed.token) {
          const state = await fetchState(id, opts, deps.fetchers?.[id], clock);
          if (store.finish(id, claimed.token, state, clock())) return;
          // The lease may have been replaced while the request was in flight.
        }
        if (Date.now() > deadline) throw new Error("current_wait_timeout");
        await delay(50);
      }
    }),
  );
  return store.response(ids, clock());
}

type Args = FetchOpts &
  ImportOptions & {
    ids: ProviderId[];
    db?: string;
    since?: number;
    migrate?: string;
    summary: boolean;
  };
function parse(argv: string[]): Args {
  const result: Args = {
    ids: [],
    timeoutMs: 20_000,
    verbose: false,
    details: false,
    summary: false,
  };
  const value = (index: number): string => {
    const raw = argv[index];
    if (!raw || raw.startsWith("--")) throw new Error("missing_argument_value");
    return raw;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (PROVIDERS.includes(arg as ProviderId))
      result.ids.push(arg as ProviderId);
    else if (arg === "all" || arg === "--json") continue;
    else if (arg === "--verbose") result.verbose = true;
    else if (arg === "--details" || arg === "--usage") result.details = true;
    else if (arg?.startsWith("--timeout=")) {
      result.timeoutMs = Number(arg.slice(10)) * 1000;
      if (!Number.isFinite(result.timeoutMs) || result.timeoutMs <= 0)
        throw new Error("invalid_timeout");
    } else if (arg === "--summary") result.summary = true;
    else if (arg === "--db") result.db = value(++i);
    else if (arg === "--since") {
      result.since = Number(value(++i));
      if (!Number.isSafeInteger(result.since) || result.since < 0)
        throw new Error("invalid_since");
    } else if (arg === "--migrate-dashboard") result.migrate = value(++i);
    else if (arg === "--codex-home") result.codexHome = value(++i);
    else if (arg === "--claude-home") result.claudeHome = value(++i);
    else if (arg === "--spool-dir") result.spoolDir = value(++i);
    else if (arg === "--auth-file") result.authFile = value(++i);
    else if (arg === "--timeout") {
      result.timeoutMs = Number(value(++i)) * 1000;
      if (!Number.isFinite(result.timeoutMs) || result.timeoutMs <= 0)
        throw new Error("invalid_timeout");
    } else throw new Error("unknown_argument");
  }
  if (!result.ids.length) result.ids = [...PROVIDERS];
  result.ids = [...new Set(result.ids)];
  return result;
}

export async function runHistoryCommand(
  command: string,
  argv: string[],
  deps: CommandDeps = {},
): Promise<void> {
  let opts: Args;
  try {
    opts = parse(argv);
  } catch (error) {
    process.stderr.write(`ai-usage: ${errorCodeArg(error)}\n`);
    process.exitCode = 2;
    return;
  }
  if (command === "current" && opts.authFile) {
    if (opts.ids.length !== 1) {
      process.stderr.write("ai-usage: auth_override_needs_one_provider\n");
      process.exitCode = 2;
      return;
    }
    const id = opts.ids[0];
    if (!id) throw new Error("missing_provider");
    const state = await fetchState(id, opts, deps.fetchers?.[id]);
    process.stdout.write(
      `${JSON.stringify({ v: 1, generatedAt: Date.now(), providers: { [id]: state }, importPending: false, diagnostics: {} })}\n`,
    );
    if (state.status === "error") process.exitCode = 1;
    return;
  }
  if (opts.authFile) {
    process.stderr.write("ai-usage: auth_override_requires_current\n");
    process.exitCode = 2;
    return;
  }
  let store: HistoryStore | undefined;
  try {
    store = deps.createStore
      ? deps.createStore(opts.db)
      : new HistoryStore(opts.db);
    if (opts.migrate) {
      const result = store.migrateDashboard(opts.migrate, Date.now());
      process.stderr.write(`ai-usage: migration ${JSON.stringify(result)}\n`);
    }
    const imported =
      command === "history"
        ? await importSources(store, Date.now(), opts)
        : { diagnostics: {}, importPending: false };
    const result =
      command === "current"
        ? await cachedCurrent(
            store,
            opts.ids,
            opts,
            deps.fetchers ? { fetchers: deps.fetchers } : {},
          )
        : store.response(
            opts.ids,
            Date.now(),
            opts.since ?? Date.now() - RETENTION_MS,
          );
    Object.assign(result, imported);
    printCurrent(result, opts.summary);
    if (Object.keys(imported.diagnostics).length) {
      process.stderr.write(
        `ai-usage: import ${JSON.stringify(imported.diagnostics)}\n`,
      );
      process.exitCode = 1;
    }
  } catch (error) {
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    if (
      command === "current" &&
      !opts.migrate &&
      store === undefined &&
      (code === "EPERM" || code === "EACCES" || code === "EROFS")
    ) {
      process.stderr.write(
        `ai-usage: history_unavailable (${code}); fetching without cache\n`,
      );
      const providers = Object.fromEntries(
        await Promise.all(
          opts.ids.map(
            async (id) =>
              [id, await fetchState(id, opts, deps.fetchers?.[id])] as const,
          ),
        ),
      );
      printCurrent(
        {
          v: 1,
          generatedAt: Date.now(),
          providers,
          importPending: false,
          diagnostics: {},
        },
        opts.summary,
      );
      return;
    }
    process.stderr.write(`ai-usage: history_failed (${errorCodeArg(error)})\n`);
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}
function legacyError(reason: string): string {
  if (reason === "invalid_sarashina_credential")
    return "invalid sarashina credential format";
  if (reason === "opencode_go_not_configured")
    return "opencode-go is not configured: no active credential";
  return reason;
}
function errorCodeArg(error: unknown): string {
  const message = error instanceof Error ? error.message : "failed";
  return /^[a-z_]+$/.test(message) ? message : "storage_or_import_failed";
}

function printCurrent(result: UsageResponse, summary: boolean): void {
  if (summary) {
    const providers = Object.fromEntries(
      Object.entries(result.providers).map(([id, state]) => [
        id,
        state.status === "error"
          ? { ok: false, error: legacyError(state.reason) }
          : { ok: true, ...toSummary(state) },
      ]),
    );
    process.stdout.write(
      `${JSON.stringify({ fetchedAt: new Date(result.generatedAt).toISOString(), providers }, null, 2)}\n`,
    );
  } else process.stdout.write(`${JSON.stringify(result)}\n`);
  for (const [id, state] of Object.entries(result.providers)) {
    if (state.status === "error") {
      process.stderr.write(`ai-usage: ${id}: ${state.reason}\n`);
      process.exitCode = 1;
    }
  }
}
