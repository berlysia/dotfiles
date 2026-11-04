import os from "node:os";
import path from "node:path";
import { readCodexSessions } from "./history-codex.ts";
import { readClaudeSpool } from "./history-spool.ts";
import { readClaudeModStore } from "./history-mod.ts";
import { fromLegacy, type HistoryStore } from "./history.ts";
import {
  RETENTION_MS,
  type ProviderId,
  type ProviderState,
} from "./history-types.ts";

export type ImportOptions = {
  codexHome?: string;
  claudeHome?: string;
  spoolDir?: string;
  maxScanBytes?: number;
};
const pending = new Map<
  string,
  Promise<{ diagnostics: Record<string, number>; importPending: boolean }>
>();
export async function importSources(
  store: HistoryStore,
  now: number,
  options: ImportOptions = {},
) {
  const preceding = pending.get(store.file);
  if (preceding) {
    await preceding;
    return importSources(store, now, options);
  }
  const run = (async () => {
    store.db.exec("BEGIN IMMEDIATE");
    try {
      const codexCursors = store.cursors("codex");
      const claudeCursors = store.cursors("claude");
      const fingerprints = store.cursors("mod");
      const codex = await readCodexSessions(
        options.codexHome ??
          process.env.CODEX_HOME ??
          path.join(os.homedir(), ".codex"),
        {
          cursors: codexCursors,
          since: now - RETENTION_MS,
          ...(options.maxScanBytes
            ? { maxScanBytes: options.maxScanBytes }
            : {}),
        },
      );
      const claude = readClaudeModStore(
        options.claudeHome ??
          process.env.CLAUDE_CONFIG_DIR ??
          path.join(os.homedir(), ".claude"),
        fingerprints,
      );
      if (options.spoolDir) {
        const spool = readClaudeSpool(options.spoolDir, {
          cursors: claudeCursors,
        });
        claude.samples.push(...spool.samples);
        for (const [key, value] of Object.entries(spool.skipped))
          claude.skipped[key] = (claude.skipped[key] ?? 0) + value;
      }
      const diagnostics: Record<string, number> = {};
      let importPending = false;
      for (const [provider, result] of [
        ["claude", claude],
        ["codex", codex],
      ] as const) {
        const rows = result.samples
          .filter((row) => row.sampledAt <= now)
          .map(fromLegacy);
        store.insert(rows);
        for (const [key, value] of Object.entries(result.skipped)) {
          if (key === "scan_pending") importPending = true;
          else if (key !== "other_limit")
            diagnostics[`${provider}:${key}`] = value;
        }
        const lastAt = Math.max(0, ...rows.map((row) => row.sampledAt));
        const prior = store.state(provider as ProviderId, "log");
        if (rows.length && lastAt >= (prior?.checkedAt ?? 0)) {
          // Mod samples are change-only records, not complete account snapshots.
          const byWindow = new Map(
            (prior?.windows ?? []).map((row) => [row.id, row]),
          );
          for (const row of rows) {
            const previous = byWindow.get(row.id);
            if (!previous || row.sampledAt >= previous.sampledAt)
              byWindow.set(row.id, row);
          }
          const windows = [...byWindow.values()];
          const state: ProviderState = {
            checkedAt: lastAt,
            status: "supported",
            reason: "local_observation",
            activeWindows: windows.map((w) => w.id),
            windows,
            exhausted: windows.some((w) => w.usedPercent >= 100),
          };
          store.putState(provider, state, "log");
        }
      }
      store.saveCursors("codex", codexCursors);
      store.saveCursors("claude", claudeCursors);
      store.saveCursors("mod", fingerprints);
      store.prune(now - RETENTION_MS);
      store.db.exec("COMMIT");
      return { diagnostics, importPending };
    } catch (error) {
      store.db.exec("ROLLBACK");
      throw error;
    }
  })();
  pending.set(store.file, run);
  try {
    return await run;
  } finally {
    pending.delete(store.file);
  }
}
