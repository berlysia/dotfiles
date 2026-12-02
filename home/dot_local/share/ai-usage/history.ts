import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  DURATIONS,
  MAX_CURRENT_AGE_MS,
  maxWindowAgeMs,
  PROVIDERS,
  RETENTION_MS,
  type ImportCursor,
  type Observation,
  type ProviderId,
  type ProviderState,
  type RateLimitSample,
  type UsageResponse,
} from "./history-types.ts";
import { unavailable } from "./current.ts";

const SCHEMA = `
CREATE TABLE observations (
 provider TEXT NOT NULL, id TEXT NOT NULL, sampled_at INTEGER NOT NULL,
 duration_ms INTEGER, used_percent REAL NOT NULL CHECK(used_percent >= 0),
 resets_at INTEGER, estimated INTEGER NOT NULL CHECK(estimated IN (0,1)),
 PRIMARY KEY(provider,id,sampled_at)
) STRICT;
CREATE TABLE states (provider TEXT NOT NULL, origin TEXT NOT NULL, checked_at INTEGER NOT NULL,
 value TEXT NOT NULL, PRIMARY KEY(provider,origin)) STRICT;
CREATE TABLE cursors (source TEXT NOT NULL, file TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(source,file)) STRICT;
CREATE TABLE leases (provider TEXT PRIMARY KEY, token TEXT NOT NULL, expires_at INTEGER NOT NULL, started_at INTEGER NOT NULL) STRICT;
CREATE TABLE migrations (source TEXT PRIMARY KEY, backup TEXT NOT NULL, imported_at INTEGER NOT NULL) STRICT;
PRAGMA user_version=2;
`;

export function defaultHistoryPath(): string {
  const state = process.env.XDG_STATE_HOME;
  return path.join(
    state && path.isAbsolute(state)
      ? state
      : path.join(os.homedir(), ".local", "state"),
    "ai-usage",
    "usage.db",
  );
}
function secureDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(
    directory,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (process.getuid && stat.uid !== process.getuid())
      throw new Error("history_directory_owner");
    if ((stat.mode & 0o777) !== 0o700)
      throw new Error("history_directory_permissions");
  } finally {
    fs.closeSync(fd);
  }
}
export function validObservation(row: Observation): boolean {
  return (
    PROVIDERS.includes(row.provider) &&
    /^(five_hour|seven_day|monthly|minutes_[1-9]\d*)$/.test(row.id) &&
    Number.isSafeInteger(row.sampledAt) &&
    row.sampledAt > 0 &&
    Number.isFinite(row.usedPercent) &&
    row.usedPercent >= 0 &&
    (row.durationMs === null ||
      (Number.isSafeInteger(row.durationMs) && row.durationMs > 0)) &&
    (row.resetsAt === null ||
      (Number.isSafeInteger(row.resetsAt) &&
        row.resetsAt > 0 &&
        row.resetsAt <= 8_640_000_000_000_000)) &&
    typeof row.estimated === "boolean" &&
    (row.limited === undefined || typeof row.limited === "boolean")
  );
}
export function fromLegacy(row: RateLimitSample): Observation {
  return {
    provider: row.service === "claude_code" ? "claude" : row.service,
    id: row.window,
    sampledAt: row.sampledAt,
    usedPercent: row.usedPercent,
    durationMs: DURATIONS[row.window],
    resetsAt: row.resetsAt * 1000,
    estimated: false,
  };
}
export class HistoryStore {
  readonly db: DatabaseSync;
  readonly file: string;
  constructor(file = process.env.AI_USAGE_DB || defaultHistoryPath()) {
    this.file = path.resolve(file);
    secureDirectory(path.dirname(this.file));
    const fd = fs.openSync(
      this.file,
      fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()))
        throw new Error("history_file_owner");
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    this.db = new DatabaseSync(this.file);
    try {
      const version = Number(
        this.db.prepare("PRAGMA user_version").get()?.user_version,
      );
      if (version > 2) throw new Error("history_schema_newer");
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
      this.transaction(() => {
        const current = Number(
          this.db.prepare("PRAGMA user_version").get()?.user_version,
        );
        if (current === 0) this.db.exec(SCHEMA);
        else if (current === 1)
          this.db.exec(
            "ALTER TABLE leases ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0; DELETE FROM leases; PRAGMA user_version=2;",
          );
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  insert(rows: Observation[]): number {
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO observations VALUES(?,?,?,?,?,?,?)",
    );
    let inserted = 0;
    for (const row of rows) {
      if (!validObservation(row)) throw new Error("invalid_observation");
      inserted += Number(
        stmt.run(
          row.provider,
          row.id,
          row.sampledAt,
          row.durationMs,
          row.usedPercent,
          row.resetsAt,
          Number(row.estimated),
        ).changes,
      );
    }
    return inserted;
  }
  read(since: number, now: number): Observation[] {
    return (
      this.db
        .prepare(`SELECT provider, id, sampled_at AS sampledAt, duration_ms AS durationMs,
      used_percent AS usedPercent, resets_at AS resetsAt, estimated FROM observations AS o
      WHERE sampled_at <= ? AND (sampled_at >= ? OR sampled_at =
       (SELECT MAX(sampled_at) FROM observations WHERE provider=o.provider AND id=o.id AND sampled_at < ?))
      ORDER BY sampled_at,provider,id`)
        .all(now, since, since) as Array<
        Omit<Observation, "estimated" | "limited"> & { estimated: number }
      >
    ).map((row) => ({ ...row, estimated: row.estimated === 1 }));
  }
  prune(since: number): void {
    this.db
      .prepare(`DELETE FROM observations AS o WHERE sampled_at < ? AND sampled_at <
      (SELECT MAX(sampled_at) FROM observations WHERE provider=o.provider AND id=o.id AND sampled_at < ?)`)
      .run(since, since);
  }
  state(
    provider: ProviderId,
    origin: "api" | "log",
  ): ProviderState | undefined {
    const row = this.db
      .prepare("SELECT value FROM states WHERE provider=? AND origin=?")
      .get(provider, origin);
    return row ? (JSON.parse(String(row.value)) as ProviderState) : undefined;
  }
  putState(
    provider: ProviderId,
    state: ProviderState,
    origin: "api" | "log",
    fenced = false,
  ): void {
    this.db
      .prepare(`INSERT INTO states VALUES(?,?,?,?) ON CONFLICT(provider,origin) DO UPDATE
      SET checked_at=excluded.checked_at,value=excluded.value WHERE ? OR excluded.checked_at >= states.checked_at`)
      .run(
        provider,
        origin,
        state.checkedAt,
        JSON.stringify(state),
        Number(fenced),
      );
  }
  claim(
    provider: ProviderId,
    now: number,
    ttlMs: number,
    leaseMs: number,
  ): { token?: string; cached?: ProviderState } {
    return this.transaction(() => {
      const state = this.state(provider, "api");
      if (state && state.checkedAt <= now && now - state.checkedAt < ttlMs)
        return { cached: state };
      const lease = this.db
        .prepare("SELECT expires_at,started_at FROM leases WHERE provider=?")
        .get(provider);
      if (
        lease &&
        Number(lease.expires_at) > now &&
        Number(lease.started_at) <= now
      )
        return {};
      const token = randomUUID();
      this.db
        .prepare(
          "INSERT OR REPLACE INTO leases(provider,token,expires_at,started_at) VALUES(?,?,?,?)",
        )
        .run(provider, token, now + leaseMs, now);
      return { token };
    });
  }
  finish(
    provider: ProviderId,
    token: string,
    state: ProviderState,
    now: number,
  ): boolean {
    return this.transaction(() => {
      const lease = this.db
        .prepare("SELECT token,expires_at FROM leases WHERE provider=?")
        .get(provider);
      if (!lease || lease.token !== token || Number(lease.expires_at) < now)
        return false;
      this.insert(state.windows);
      this.putState(provider, state, "api", true);
      this.db
        .prepare("DELETE FROM leases WHERE provider=? AND token=?")
        .run(provider, token);
      this.prune(now - RETENTION_MS);
      return true;
    });
  }
  cursors(source: string): Map<string, ImportCursor> {
    const rows = this.db
      .prepare("SELECT file,value FROM cursors WHERE source=?")
      .all(source);
    return new Map(
      rows.map((row) => [
        String(row.file),
        JSON.parse(String(row.value)) as ImportCursor,
      ]),
    );
  }
  saveCursors(source: string, cursors: Map<string, ImportCursor>): void {
    this.db.prepare("DELETE FROM cursors WHERE source=?").run(source);
    const insert = this.db.prepare("INSERT INTO cursors VALUES(?,?,?)");
    for (const [file, cursor] of cursors)
      insert.run(source, file, JSON.stringify(cursor));
  }
  response(ids: ProviderId[], now: number, since?: number): UsageResponse {
    const providers: UsageResponse["providers"] = {};
    for (const id of ids) {
      const api = this.state(id, "api");
      const logged = this.state(id, "log");
      // A failed API check is authoritative; an old log cannot make it successful.
      const state = api ?? logged;
      if (!state) {
        providers[id] = unavailable(now, "not_observed");
        continue;
      }
      if (state.checkedAt > now || now - state.checkedAt > MAX_CURRENT_AGE_MS) {
        providers[id] = unavailable(state.checkedAt, "stale");
        continue;
      }
      const windows = state.windows.filter(
        (w) =>
          w.sampledAt <= now &&
          now - w.sampledAt <= maxWindowAgeMs(id) &&
          (w.resetsAt === null || w.resetsAt > now),
      );
      providers[id] = {
        ...state,
        windows,
        activeWindows: windows.map((w) => w.id),
        exhausted:
          (state.refused ??
            (state.exhausted &&
              !state.windows.some((w) => w.usedPercent >= 100))) ||
          windows.some((w) => w.limited || w.usedPercent >= 100),
      };
    }
    return {
      v: 1,
      generatedAt: now,
      providers,
      ...(since === undefined
        ? {}
        : {
            observations: this.read(since, now).filter((row) =>
              ids.includes(row.provider),
            ),
          }),
      importPending: false,
      diagnostics: {},
    };
  }
  migrateDashboard(
    sourceFile: string,
    now: number,
  ): { inserted: number; backup: string; alreadyImported: boolean } {
    const source = path.resolve(sourceFile);
    const previous = this.db
      .prepare("SELECT backup FROM migrations WHERE source=?")
      .get(source);
    if (previous)
      return {
        inserted: 0,
        backup: String(previous.backup),
        alreadyImported: true,
      };
    if (source === this.file || fs.lstatSync(source).isSymbolicLink())
      throw new Error("migration_source_invalid");
    const legacy = new DatabaseSync(source, { readOnly: true });
    let backup = "";
    try {
      const version = Number(
        legacy.prepare("PRAGMA user_version").get()?.user_version,
      );
      if (![1, 2, 3, 4].includes(version))
        throw new Error("migration_schema_unsupported");
      backup = path.join(
        path.dirname(this.file),
        `dashboard-backup-${now}-${randomUUID()}.db`,
      );
      fs.closeSync(fs.openSync(backup, "wx", 0o600));
      legacy.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    } finally {
      legacy.close();
    }
    const snapshot = new DatabaseSync(backup, { readOnly: true });
    try {
      const rows = snapshot
        .prepare(`SELECT service,"window" AS window,sampled_at AS sampledAt,
        used_percent AS usedPercent,resets_at AS resetsAt FROM rate_limit_samples`)
        .all() as Array<Omit<RateLimitSample, "service"> & { service: string }>;
      // Rows of a retired provider (opencode_go) are dropped before validation
      // so the remaining rows still migrate.
      const normalized = rows
        .filter((row) => row.service !== "opencode_go")
        .map((row) => fromLegacy(row as RateLimitSample));
      if (normalized.some((row) => !validObservation(row)))
        throw new Error("migration_invalid_observation");
      return this.transaction(() => {
        const done = this.db
          .prepare("SELECT backup FROM migrations WHERE source=?")
          .get(source);
        if (done)
          return {
            inserted: 0,
            backup: String(done.backup),
            alreadyImported: true,
          };
        const inserted = this.insert(normalized);
        for (const [service, table] of [
          ["codex", "codex_import_cursors"],
          ["claude", "claude_import_cursors"],
        ] as const) {
          const exists = snapshot
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
            )
            .get(table);
          if (!exists) continue;
          const cursorRows = snapshot
            .prepare(`SELECT * FROM ${table}`)
            .all() as Array<
            Omit<ImportCursor, "dropping"> & { file: string; dropping: number }
          >;
          const current = this.cursors(service);
          for (const { file, ...cursor } of cursorRows) {
            if (!current.has(file))
              current.set(file, { ...cursor, dropping: cursor.dropping === 1 });
          }
          this.saveCursors(service, current);
        }
        this.db
          .prepare("INSERT INTO migrations VALUES(?,?,?)")
          .run(source, backup, now);
        // Migration does not assert that historical data are current observations.
        this.prune(now - RETENTION_MS);
        return { inserted, backup, alreadyImported: false };
      });
    } finally {
      snapshot.close();
    }
  }
}
