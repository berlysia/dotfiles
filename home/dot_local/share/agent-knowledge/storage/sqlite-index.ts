import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { extractWikiLinks, lintVaultNotes } from "../core/lint.ts";
import { segmentForFts } from "../core/tokenize.ts";
import {
  KnowledgeError,
  type FreshnessPathStatus,
  type FreshnessRecordInput,
  type FreshnessStorePort,
  type IndexSyncPort,
  type ParsedNote,
} from "../core/types.ts";
import {
  assertSafeCacheFile,
  ensureSafeCacheDir,
  readSafeCacheTextFile,
  withIndexLock,
  writeSafeCacheTextFileAtomic,
  type IndexLockOptions,
} from "./index-lock.ts";
import { scanVaultNotes } from "./vault-scan.ts";

export const INDEX_SCHEMA_VERSION = 1 as const;
export const INDEX_DB_FILENAME = "knowledge.sqlite";
export const INDEX_STATE_FILENAME = "index-state.json";

const VALID_FRESHNESS_STATUSES = new Set<FreshnessPathStatus>([
  "clean",
  "dirty",
  "missing",
  "unknown",
  "unchecked",
]);

export type ReindexResult = {
  mode: "full" | "incremental" | "noop";
  dbPath: string;
  userVersion: number;
  freshnessReset: boolean;
  added: number;
  updated: number;
  removed: number;
  totalDocs: number;
};

type IndexStateFile = {
  version: 1;
  vaultDir: string;
  files: Record<string, { id: string; contentHash: string }>;
};

type StoredFreshnessRow = {
  pathStatus: FreshnessPathStatus;
  dirtyCommits: number;
  dirtyLines: number;
  refUpdatedAt: string | null;
};

type IndexedDocInput = {
  relPath: string;
  parsed: ParsedNote;
  links: readonly string[];
};

const SCHEMA_SQL = `
CREATE TABLE docs (
  id TEXT PRIMARY KEY,
  rel_path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  scope TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  decay_profile TEXT NOT NULL,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  related_targets_json TEXT NOT NULL,
  superseded_by TEXT,
  retired_reason TEXT,
  content_hash TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;

CREATE TABLE doc_paths (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  verified_commit TEXT NOT NULL,
  path_status TEXT NOT NULL DEFAULT 'unchecked'
    CHECK (path_status IN ('clean', 'dirty', 'missing', 'unknown', 'unchecked')),
  dirty_commits INTEGER NOT NULL DEFAULT 0 CHECK (dirty_commits >= 0),
  dirty_lines INTEGER NOT NULL DEFAULT 0 CHECK (dirty_lines >= 0),
  ref_updated_at TEXT,
  PRIMARY KEY (doc_id, repo_id, repo_path)
) STRICT;

CREATE INDEX idx_doc_paths_lookup ON doc_paths(repo_path, repo_id);

CREATE TABLE doc_links (
  from_doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  to_doc_id TEXT NOT NULL,
  PRIMARY KEY (from_doc_id, to_doc_id)
) STRICT;

CREATE INDEX idx_doc_links_to ON doc_links(to_doc_id);

CREATE VIRTUAL TABLE docs_fts USING fts5(
  id UNINDEXED,
  title_seg,
  tags_seg,
  body_seg,
  tokenize='unicode61 remove_diacritics 2'
);

PRAGMA user_version = 1;
`;

function loadSqlite(): typeof import("node:sqlite") {
  const mod = process.getBuiltinModule("node:sqlite");
  if (mod === undefined) {
    throw new KnowledgeError(
      2,
      "sqlite-unavailable",
      "node:sqlite is unavailable",
    );
  }
  return mod;
}

function applyReadWritePragmas(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 1000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA journal_mode = DELETE;");
}

function parseIndexState(raw: string | null): IndexStateFile | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1 || typeof obj.vaultDir !== "string") return null;
    if (
      typeof obj.files !== "object" ||
      obj.files === null ||
      Array.isArray(obj.files)
    ) {
      return null;
    }
    const files: Record<string, { id: string; contentHash: string }> = {};
    for (const [k, v] of Object.entries(obj.files as Record<string, unknown>)) {
      if (typeof v !== "object" || v === null || Array.isArray(v)) {
        return null;
      }
      const entry = v as Record<string, unknown>;
      if (
        typeof entry.id !== "string" ||
        typeof entry.contentHash !== "string"
      ) {
        return null;
      }
      files[k] = { id: entry.id, contentHash: entry.contentHash };
    }
    return {
      version: 1,
      vaultDir: obj.vaultDir,
      files,
    };
  } catch {
    return null;
  }
}

function freshnessKey(
  docId: string,
  repoId: string,
  repoPath: string,
  verifiedCommit: string,
): string {
  return `${docId}\0${repoId}\0${repoPath}\0${verifiedCommit}`;
}

function readExistingHealthyFreshness(
  dbPath: string,
):
  | { healthy: true; freshness: Map<string, StoredFreshnessRow> }
  | { healthy: false } {
  const { DatabaseSync } = loadSqlite();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000;");
    const uvRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: unknown }
      | undefined;
    if (Number(uvRow?.user_version) !== INDEX_SCHEMA_VERSION) {
      return { healthy: false };
    }
    const qcRows = db.prepare("PRAGMA quick_check").all() as Array<{
      quick_check?: unknown;
    }>;
    if (qcRows.length !== 1 || qcRows[0]?.quick_check !== "ok") {
      return { healthy: false };
    }

    const freshness = new Map<string, StoredFreshnessRow>();
    const rows = db
      .prepare(
        "SELECT doc_id, repo_id, repo_path, verified_commit, path_status, dirty_commits, dirty_lines, ref_updated_at FROM doc_paths",
      )
      .all() as Array<{
      doc_id: string;
      repo_id: string;
      repo_path: string;
      verified_commit: string;
      path_status: string;
      dirty_commits: number;
      dirty_lines: number;
      ref_updated_at: string | null;
    }>;

    for (const r of rows) {
      const status = VALID_FRESHNESS_STATUSES.has(
        r.path_status as FreshnessPathStatus,
      )
        ? (r.path_status as FreshnessPathStatus)
        : "unchecked";
      freshness.set(
        freshnessKey(r.doc_id, r.repo_id, r.repo_path, r.verified_commit),
        {
          pathStatus: status,
          dirtyCommits: Number(r.dirty_commits),
          dirtyLines: Number(r.dirty_lines),
          refUpdatedAt: r.ref_updated_at,
        },
      );
    }
    return { healthy: true, freshness };
  } catch {
    return { healthy: false };
  } finally {
    db?.close();
  }
}

function insertDocumentIntoDb(
  db: DatabaseSync,
  doc: IndexedDocInput,
  preservedFreshness: ReadonlyMap<string, StoredFreshnessRow>,
): void {
  const fm = doc.parsed.frontmatter;
  db.prepare(
    `INSERT INTO docs (
      id, rel_path, title, scope, category, status, decay_profile,
      created, updated, verified_at, tags_json, related_targets_json,
      superseded_by, retired_reason, content_hash, body
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    fm.id,
    doc.relPath,
    fm.title,
    fm.scope,
    fm.category,
    fm.status,
    fm.decay_profile,
    fm.created,
    fm.updated,
    fm.verified_at,
    JSON.stringify(fm.tags),
    JSON.stringify(fm.related_targets),
    fm.superseded_by ?? null,
    fm.retired_reason ?? null,
    doc.parsed.contentHash,
    doc.parsed.body,
  );

  // Deduplicate (repo_id, repo_path) pairs cleanly before inserting
  const seenPaths = new Map<
    string,
    { repoId: string; repoPath: string; verifiedCommit: string }
  >();
  for (const target of fm.related_targets) {
    for (const repoPath of target.paths) {
      seenPaths.set(`${target.repo}\0${repoPath}`, {
        repoId: target.repo,
        repoPath,
        verifiedCommit: target.verified_commit,
      });
    }
  }

  const insertPathStmt = db.prepare(
    `INSERT INTO doc_paths (
      doc_id, repo_id, repo_path, verified_commit,
      path_status, dirty_commits, dirty_lines, ref_updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const entry of seenPaths.values()) {
    const prev = preservedFreshness.get(
      freshnessKey(fm.id, entry.repoId, entry.repoPath, entry.verifiedCommit),
    );
    insertPathStmt.run(
      fm.id,
      entry.repoId,
      entry.repoPath,
      entry.verifiedCommit,
      prev?.pathStatus ?? "unchecked",
      prev?.dirtyCommits ?? 0,
      prev?.dirtyLines ?? 0,
      prev?.refUpdatedAt ?? null,
    );
  }

  const insertLinkStmt = db.prepare(
    "INSERT INTO doc_links (from_doc_id, to_doc_id) VALUES (?, ?)",
  );
  for (const targetId of doc.links) {
    insertLinkStmt.run(fm.id, targetId);
  }

  db.prepare(
    "INSERT INTO docs_fts (id, title_seg, tags_seg, body_seg) VALUES (?, ?, ?, ?)",
  ).run(
    fm.id,
    segmentForFts(fm.title),
    segmentForFts(fm.tags.join(" ")),
    segmentForFts(doc.parsed.body),
  );
}

function buildFilesMap(
  docs: readonly IndexedDocInput[],
): Record<string, { id: string; contentHash: string }> {
  const files: Record<string, { id: string; contentHash: string }> = {};
  for (const doc of docs) {
    files[doc.relPath] = {
      id: doc.parsed.frontmatter.id,
      contentHash: doc.parsed.contentHash,
    };
  }
  return files;
}

export function openIndexReadOnly(cacheDir: string): {
  db: DatabaseSync;
  dbPath: string;
} {
  const cacheDirReal = ensureSafeCacheDir(cacheDir);
  const dbPath = join(cacheDirReal, INDEX_DB_FILENAME);
  const { exists } = assertSafeCacheFile(dbPath);
  if (!exists) {
    throw new KnowledgeError(
      2,
      "index-missing",
      `SQLite index does not exist: ${dbPath}`,
    );
  }
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000;");
    return { db, dbPath };
  } catch (error) {
    db.close();
    throw error;
  }
}

const O_EXISTING_DIR_NOFOLLOW =
  constants.O_RDONLY |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

/**
 * Inspect and open an existing SQLite index in read-only mode WITHOUT creating
 * `cacheDir` when absent. Same-UID kernel TOCTOU between `assertSafeCacheFile`
 * and `DatabaseSync(dbPath)` is an accepted local boundary matching
 * `storage/fs-safe.ts` and ADR-0101.
 */
export function openExistingIndexReadOnly(cacheDir: string): {
  db: DatabaseSync;
  dbPath: string;
} | null {
  if (!cacheDir || cacheDir.trim() === "") return null;

  let dirStat;
  try {
    dirStat = lstatSync(cacheDir);
  } catch {
    return null;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return null;
  }

  let fd: number;
  try {
    fd = openSync(cacheDir, O_EXISTING_DIR_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isDirectory()) return null;
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && fdStat.uid !== currentUid) return null;
    if ((fdStat.mode & 0o077) !== 0) return null;
  } finally {
    closeSync(fd);
  }

  let cacheDirReal: string;
  try {
    cacheDirReal = realpathSync(cacheDir);
  } catch {
    return null;
  }

  const dbPath = join(cacheDirReal, INDEX_DB_FILENAME);
  try {
    const { exists } = assertSafeCacheFile(dbPath);
    if (!exists) return null;
  } catch {
    return null;
  }

  const { DatabaseSync } = loadSqlite();
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    db.exec("PRAGMA busy_timeout = 1000;");
    const uvRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: unknown }
      | undefined;
    if (Number(uvRow?.user_version ?? -1) !== INDEX_SCHEMA_VERSION) {
      db.close();
      return null;
    }
    return { db, dbPath };
  } catch {
    db.close();
    return null;
  }
}

export async function reindexVault(input: {
  vaultDir: string;
  cacheDir: string;
  full?: boolean;
  lockOptions?: IndexLockOptions;
}): Promise<ReindexResult> {
  return await withIndexLock(
    input.cacheDir,
    input.lockOptions ?? {},
    (cacheDirReal) => {
      const dbPath = join(cacheDirReal, INDEX_DB_FILENAME);
      const statePath = join(cacheDirReal, INDEX_STATE_FILENAME);

      const dbStat = assertSafeCacheFile(dbPath);
      const rawState = readSafeCacheTextFile(statePath);
      const parsedState = parseIndexState(rawState);

      const { vaultDir: vaultRootReal, notes } = scanVaultNotes(input.vaultDir);
      const { parsedNotes, issues } = lintVaultNotes(notes);
      if (issues.length > 0) {
        const first = issues[0];
        throw new KnowledgeError(
          1,
          first?.code ?? "lint-failed",
          first?.message ?? "Vault lint validation failed",
        );
      }

      const docs: IndexedDocInput[] = parsedNotes.map((item) => ({
        relPath: item.relPath,
        parsed: item.parsed,
        links: extractWikiLinks(item.parsed.body),
      }));

      const health = dbStat.exists
        ? readExistingHealthyFreshness(dbPath)
        : ({ healthy: false } as const);

      const needsFull =
        Boolean(input.full) ||
        !health.healthy ||
        parsedState === null ||
        parsedState.vaultDir !== vaultRootReal;

      const { DatabaseSync } = loadSqlite();

      if (needsFull) {
        const freshnessReset = !health.healthy;
        const preservedFreshness = health.healthy
          ? health.freshness
          : new Map<string, StoredFreshnessRow>();

        const tmpDbPath = join(
          cacheDirReal,
          `${INDEX_DB_FILENAME}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
        );
        const exclFlags =
          constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          (constants.O_NOFOLLOW ?? 0);
        const createdFd = openSync(tmpDbPath, exclFlags, 0o600);
        closeSync(createdFd);

        let tmpDb: DatabaseSync | undefined;
        try {
          tmpDb = new DatabaseSync(tmpDbPath);
          applyReadWritePragmas(tmpDb);
          tmpDb.exec(SCHEMA_SQL);
          for (const doc of docs) {
            insertDocumentIntoDb(tmpDb, doc, preservedFreshness);
          }
          tmpDb.close();
          tmpDb = undefined;
          chmodSync(tmpDbPath, 0o600);
          renameSync(tmpDbPath, dbPath);
        } catch (error) {
          tmpDb?.close();
          try {
            unlinkSync(tmpDbPath);
          } catch {
            // Best-effort cleanup
          }
          throw error;
        }

        const nextState: IndexStateFile = {
          version: 1,
          vaultDir: vaultRootReal,
          files: buildFilesMap(docs),
        };
        writeSafeCacheTextFileAtomic(
          cacheDirReal,
          INDEX_STATE_FILENAME,
          `${JSON.stringify(nextState, null, 2)}\n`,
        );

        return {
          mode: "full",
          dbPath,
          userVersion: INDEX_SCHEMA_VERSION,
          freshnessReset,
          added: docs.length,
          updated: 0,
          removed: 0,
          totalDocs: docs.length,
        };
      }

      // Incremental path
      const currentFiles = buildFilesMap(docs);
      const prevFiles = parsedState.files;
      const docsByRelPath = new Map(docs.map((d) => [d.relPath, d]));

      const removedEntries: Array<{ relPath: string; id: string }> = [];
      for (const [relPath, prevEntry] of Object.entries(prevFiles)) {
        const nextEntry = currentFiles[relPath];
        if (!nextEntry) {
          removedEntries.push({ relPath, id: prevEntry.id });
        }
      }

      const addedDocs: IndexedDocInput[] = [];
      const updatedDocs: Array<{ doc: IndexedDocInput; oldId: string }> = [];
      for (const doc of docs) {
        const prevEntry = prevFiles[doc.relPath];
        if (!prevEntry) {
          addedDocs.push(doc);
        } else if (
          prevEntry.contentHash !== doc.parsed.contentHash ||
          prevEntry.id !== doc.parsed.frontmatter.id
        ) {
          updatedDocs.push({ doc, oldId: prevEntry.id });
        }
      }

      if (
        removedEntries.length === 0 &&
        addedDocs.length === 0 &&
        updatedDocs.length === 0
      ) {
        return {
          mode: "noop",
          dbPath,
          userVersion: INDEX_SCHEMA_VERSION,
          freshnessReset: false,
          added: 0,
          updated: 0,
          removed: 0,
          totalDocs: docs.length,
        };
      }

      const db = new DatabaseSync(dbPath);
      try {
        applyReadWritePragmas(db);
        db.exec("BEGIN IMMEDIATE;");
        try {
          const idsToDelete = new Set<string>();
          for (const rem of removedEntries) idsToDelete.add(rem.id);
          for (const upd of updatedDocs) {
            idsToDelete.add(upd.oldId);
            idsToDelete.add(upd.doc.parsed.frontmatter.id);
          }
          for (const add of addedDocs) {
            idsToDelete.add(add.parsed.frontmatter.id);
          }

          const deleteDocStmt = db.prepare("DELETE FROM docs WHERE id = ?");
          const deleteFtsStmt = db.prepare("DELETE FROM docs_fts WHERE id = ?");
          for (const id of idsToDelete) {
            deleteFtsStmt.run(id);
            deleteDocStmt.run(id);
          }

          for (const { doc } of updatedDocs) {
            insertDocumentIntoDb(db, doc, health.freshness);
          }
          for (const doc of addedDocs) {
            const current = docsByRelPath.get(doc.relPath);
            if (current) {
              insertDocumentIntoDb(db, current, health.freshness);
            }
          }

          db.exec("COMMIT;");
        } catch (error) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // Ignore rollback error
          }
          throw error;
        }
      } finally {
        db.close();
      }

      chmodSync(dbPath, 0o600);

      const nextState: IndexStateFile = {
        version: 1,
        vaultDir: vaultRootReal,
        files: currentFiles,
      };
      writeSafeCacheTextFileAtomic(
        cacheDirReal,
        INDEX_STATE_FILENAME,
        `${JSON.stringify(nextState, null, 2)}\n`,
      );

      return {
        mode: "incremental",
        dbPath,
        userVersion: INDEX_SCHEMA_VERSION,
        freshnessReset: false,
        added: addedDocs.length,
        updated: updatedDocs.length,
        removed: removedEntries.length,
        totalDocs: docs.length,
      };
    },
  );
}

export async function ensureIndexReady(input: {
  vaultDir: string;
  cacheDir: string;
  lockOptions?: IndexLockOptions;
}): Promise<{ dbPath: string; rebuilt: boolean }> {
  const cacheDirReal = ensureSafeCacheDir(input.cacheDir);
  const dbPath = join(cacheDirReal, INDEX_DB_FILENAME);
  const statePath = join(cacheDirReal, INDEX_STATE_FILENAME);

  const dbStat = assertSafeCacheFile(dbPath);
  const rawState = readSafeCacheTextFile(statePath);
  const parsedState = parseIndexState(rawState);

  const { vaultDir: vaultRootReal, notes } = scanVaultNotes(input.vaultDir);

  let upToDate = false;
  if (
    dbStat.exists &&
    parsedState !== null &&
    parsedState.vaultDir === vaultRootReal
  ) {
    const stateKeys = Object.keys(parsedState.files);
    if (stateKeys.length === notes.length) {
      const lintRes = lintVaultNotes(notes);
      if (lintRes.issues.length === 0) {
        let allHashesMatch = true;
        for (const item of lintRes.parsedNotes) {
          const prev = parsedState.files[item.relPath];
          if (
            !prev ||
            prev.id !== item.parsed.frontmatter.id ||
            prev.contentHash !== item.parsed.contentHash
          ) {
            allHashesMatch = false;
            break;
          }
        }
        if (allHashesMatch) {
          const health = readExistingHealthyFreshness(dbPath);
          if (health.healthy) {
            upToDate = true;
          }
        }
      }
    }
  }

  if (upToDate) {
    return { dbPath, rebuilt: false };
  }

  await reindexVault({
    vaultDir: vaultRootReal,
    cacheDir: cacheDirReal,
    full: false,
    ...(input.lockOptions !== undefined
      ? { lockOptions: input.lockOptions }
      : {}),
  });
  return { dbPath, rebuilt: true };
}

export function createSqliteIndexSyncPort(cacheDir: string): IndexSyncPort {
  return async (vaultDir: string) => {
    try {
      await reindexVault({ vaultDir, cacheDir, full: false });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}

export function createSqliteFreshnessStorePort(
  vaultDir: string,
  cacheDir: string,
): FreshnessStorePort {
  return async (records: readonly FreshnessRecordInput[]) => {
    if (records.length === 0) {
      return { ok: true };
    }
    try {
      await ensureIndexReady({ vaultDir, cacheDir });
      await withIndexLock(cacheDir, {}, (cacheDirReal) => {
        const dbPath = join(cacheDirReal, INDEX_DB_FILENAME);
        assertSafeCacheFile(dbPath);
        const { DatabaseSync } = loadSqlite();
        const db = new DatabaseSync(dbPath);
        try {
          applyReadWritePragmas(db);
          db.exec("BEGIN IMMEDIATE;");
          try {
            const updateStmt = db.prepare(
              `UPDATE doc_paths
               SET path_status = ?, dirty_commits = ?, dirty_lines = ?, ref_updated_at = ?
               WHERE doc_id = ? AND repo_id = ? AND repo_path = ? AND verified_commit = ?`,
            );
            for (const rec of records) {
              if (!VALID_FRESHNESS_STATUSES.has(rec.pathStatus)) {
                throw new KnowledgeError(
                  1,
                  "invalid-freshness-status",
                  `Invalid pathStatus: ${String(rec.pathStatus)}`,
                );
              }
              if (
                !Number.isSafeInteger(rec.dirtyCommits) ||
                rec.dirtyCommits < 0 ||
                !Number.isSafeInteger(rec.dirtyLines) ||
                rec.dirtyLines < 0
              ) {
                throw new KnowledgeError(
                  1,
                  "invalid-freshness-counts",
                  "dirtyCommits and dirtyLines must be non-negative safe integers",
                );
              }
              updateStmt.run(
                rec.pathStatus,
                rec.dirtyCommits,
                rec.dirtyLines,
                rec.refUpdatedAt,
                rec.docId,
                rec.repoId,
                rec.repoPath,
                rec.verifiedCommit,
              );
            }
            db.exec("COMMIT;");
          } catch (error) {
            try {
              db.exec("ROLLBACK;");
            } catch {
              // Ignore rollback error
            }
            throw error;
          }
        } finally {
          db.close();
        }
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}
