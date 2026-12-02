import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { CallerFacts } from "../home/dot_local/share/agent-knowledge/core/caller.ts";
import {
  KnowledgeError,
  type FreshnessPathStatus,
  type RunGit,
} from "../home/dot_local/share/agent-knowledge/core/types.ts";
import { checkFreshness } from "../home/dot_local/share/agent-knowledge/storage/freshness.ts";
import {
  isIndexLockStale,
  withIndexLock,
} from "../home/dot_local/share/agent-knowledge/storage/index-lock.ts";
import {
  createSqliteFreshnessStorePort,
  createSqliteIndexSyncPort,
  ensureIndexReady,
  INDEX_DB_FILENAME,
  INDEX_STATE_FILENAME,
  openIndexReadOnly,
  reindexVault,
} from "../home/dot_local/share/agent-knowledge/storage/sqlite-index.ts";
import { writeNote } from "../home/dot_local/share/agent-knowledge/storage/vault-mutations.ts";
import { initVault } from "../home/dot_local/share/agent-knowledge/storage/vault-scan.ts";

const HUMAN_CLI: CallerFacts = {
  channel: "cli",
  stdinIsTty: true,
  stdoutIsTty: true,
  envNames: ["HOME", "PATH"],
  processChain: {
    ok: true,
    entries: [
      { pid: 100, comm: "node", ppid: 50 },
      { pid: 50, comm: "zsh", ppid: 1 },
      { pid: 1, comm: "systemd", ppid: 0 },
    ],
    pid1Comm: "systemd",
  },
  platform: "linux",
};

function makeFakeVaultGit(vaultDir: string): {
  runGit: RunGit;
  setTargetRepo: (repoDir: string, sha1: string, sha2: string) => void;
} {
  let seq = 0;
  const commits: string[] = [];
  const nextSha = () => (++seq).toString(16).padStart(40, "b");
  let targetRepo: { dir: string; sha1: string; sha2: string } | null = null;

  const runGit: RunGit = (args, cwd) => {
    if (args[0] === "init") {
      mkdirSync(join(vaultDir, ".git"), { recursive: true });
      return { ok: true, stdout: "" };
    }
    if (targetRepo !== null && args[0] === "-C" && args[1] === targetRepo.dir) {
      if (args[2] === "rev-parse") return { ok: true, stdout: targetRepo.sha2 };
      if (args[2] === "log") {
        return { ok: true, stdout: "2026-11-30T12:00:00+09:00\n" };
      }
      if (args[2] === "cat-file" && args[3] === "-e") {
        return { ok: true, stdout: "" };
      }
      if (args[2] === "cat-file" && args[3] === "-t") {
        return { ok: true, stdout: "commit\n" };
      }
      if (args[2] === "rev-list") return { ok: true, stdout: "2\n" };
      if (args[2] === "diff") {
        return {
          ok: true,
          stdout: " 1 file changed, 3 insertions(+), 1 deletion(-)\n",
        };
      }
    }

    const workTreeIdx = args.indexOf("--work-tree");
    const sub = workTreeIdx !== -1 ? args.slice(workTreeIdx + 2) : args;
    if (sub[0] === "rev-parse") {
      if (commits.length === 0) return { ok: false, status: 128 };
      return { ok: true, stdout: commits[commits.length - 1] ?? "" };
    }
    if (sub[0] === "status") {
      return { ok: true, stdout: commits.length === 0 ? "?? AGENTS.md" : "" };
    }
    if (sub[0] === "add") return { ok: true, stdout: "" };
    if (sub[0] === "mv") {
      const dd = sub.indexOf("--");
      const from = sub[dd + 1] ?? "";
      const to = sub[dd + 2] ?? "";
      const toAbs = join(vaultDir, to);
      mkdirSync(dirname(toAbs), { recursive: true });
      renameSync(join(vaultDir, from), toAbs);
      return { ok: true, stdout: "" };
    }
    if (sub.includes("commit")) {
      commits.push(nextSha());
      return { ok: true, stdout: "" };
    }
    void cwd;
    return { ok: false, status: 1 };
  };

  return {
    runGit,
    setTargetRepo: (dir, sha1, sha2) => {
      targetRepo = { dir, sha1, sha2 };
    },
  };
}

test("contract AK-7: reindex builds and incrementally updates Japanese FTS5 SQLite index idempotently", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-idx-ak7-")));
  try {
    const vault = join(root, "knowledge");
    const cacheDir = join(root, "cache");
    const { runGit } = makeFakeVaultGit(vault);
    initVault(vault, runGit);

    // Empty vault full build succeeds with 0 docs and NO doc_chunks table
    const emptyRes = await reindexVault({ vaultDir: vault, cacheDir });
    assert.equal(emptyRes.mode, "full");
    assert.equal(emptyRes.userVersion, 1);
    assert.equal(emptyRes.totalDocs, 0);

    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "billing-plan-change",
      title: "月途中プラン変更の課金ルール",
      scope: "group:billing",
      category: "domain",
      tags: ["billing", "plan-change"],
      body: "# 仕様\n\n月途中プラン変更では日割り差額を計算する。\n",
      caller: HUMAN_CLI,
      now: new Date("2026-12-01T00:00:00Z"),
      runGit,
    });
    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "auth-token-guide",
      title: "認証トークンの更新手順",
      scope: "global",
      category: "runbook",
      tags: ["auth"],
      body: "# 手順\n\n[[billing-plan-change]] と連携する。\n",
      caller: HUMAN_CLI,
      now: new Date("2026-12-01T00:00:00Z"),
      runGit,
    });

    const firstFull = await reindexVault({
      vaultDir: vault,
      cacheDir,
      full: true,
    });
    assert.equal(firstFull.mode, "full");
    assert.equal(firstFull.added, 2);
    assert.equal(firstFull.totalDocs, 2);

    // Idempotent second run returns noop
    const noopRes = await reindexVault({ vaultDir: vault, cacheDir });
    assert.equal(noopRes.mode, "noop");
    assert.equal(noopRes.added, 0);
    assert.equal(noopRes.updated, 0);
    assert.equal(noopRes.removed, 0);
    assert.equal(noopRes.totalDocs, 2);

    // Update one note and delete one note -> incremental
    await writeNote({
      vaultDir: vault,
      mode: "update",
      id: "billing-plan-change",
      title: "月途中プラン変更の課金計算v2",
      scope: "group:billing",
      category: "domain",
      tags: ["billing", "plan-change"],
      body: "# 仕様\n\n月末締めと日割り計算を併用する。\n",
      caller: HUMAN_CLI,
      now: new Date("2026-12-01T00:00:00Z"),
      runGit,
    });
    unlinkSync(join(vault, "global", "runbooks", "auth-token-guide.md"));

    const incRes = await reindexVault({ vaultDir: vault, cacheDir });
    assert.equal(incRes.mode, "incremental");
    assert.equal(incRes.updated, 1);
    assert.equal(incRes.removed, 1);
    assert.equal(incRes.totalDocs, 1);

    // Inspect SQLite schema, doc_chunks absence, and segmented Japanese FTS tokens
    const { db } = openIndexReadOnly(cacheDir);
    try {
      const tables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.equal(tables.includes("doc_chunks"), false);
      assert.ok(tables.includes("docs"));
      assert.ok(tables.includes("doc_paths"));
      assert.ok(tables.includes("doc_links"));
      assert.ok(tables.includes("docs_fts"));

      const ftsHit = db
        .prepare(
          'SELECT id FROM docs_fts WHERE docs_fts MATCH \'"プラン" "変更"\'',
        )
        .all() as Array<{ id: string }>;
      assert.deepEqual(
        ftsHit.map((r) => r.id),
        ["billing-plan-change"],
      );

      const deletedHit = db
        .prepare("SELECT id FROM docs WHERE id = ?")
        .get("auth-token-guide");
      assert.equal(deletedHit, undefined);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reindex self-heals deleted, corrupted, user_version=99, and post-commit failed indexSync", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-idx-heal-")));
  try {
    const vault = join(root, "knowledge");
    const cacheDir = join(root, "cache");
    const { runGit } = makeFakeVaultGit(vault);
    initVault(vault, runGit);

    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "first-note",
      title: "初期ノート",
      scope: "global",
      category: "domain",
      body: "初期本文。\n",
      caller: HUMAN_CLI,
      runGit,
      indexSync: createSqliteIndexSyncPort(cacheDir),
    });

    const dbPath = join(cacheDir, INDEX_DB_FILENAME);
    assert.equal(existsSync(dbPath), true);

    // 1. Deleted DB
    unlinkSync(dbPath);
    const healedDelete = await ensureIndexReady({ vaultDir: vault, cacheDir });
    assert.equal(healedDelete.rebuilt, true);

    // 2. Corrupted DB bytes
    writeFileSync(dbPath, "not-a-sqlite-database");
    const healedCorrupt = await reindexVault({ vaultDir: vault, cacheDir });
    assert.equal(healedCorrupt.mode, "full");
    assert.equal(healedCorrupt.freshnessReset, true);
    assert.equal(healedCorrupt.userVersion, 1);

    // 3. Unsupported user_version = 99 triggers explicit rebuild & resets freshness
    const sqliteMod = process.getBuiltinModule("node:sqlite");
    assert.ok(sqliteMod);
    const rawDb = new sqliteMod.DatabaseSync(dbPath);
    rawDb.exec("PRAGMA user_version = 99;");
    rawDb.close();
    const healedVer = await ensureIndexReady({ vaultDir: vault, cacheDir });
    assert.equal(healedVer.rebuilt, true);
    const { db } = openIndexReadOnly(cacheDir);
    try {
      const uv = db.prepare("PRAGMA user_version").get() as {
        user_version: number;
      };
      assert.equal(uv.user_version, 1);
    } finally {
      db.close();
    }

    // 4. Write succeeds on Vault while IndexSyncPort fails -> next ensureIndexReady heals it
    const writeRes = await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "self-heal-note",
      title: "遅延同期回復",
      scope: "global",
      category: "domain",
      body: "回復テスト本文。\n",
      caller: HUMAN_CLI,
      runGit,
      indexSync: async () => ({ ok: false, error: "simulated sqlite failure" }),
    });
    assert.equal(writeRes.committed, true);
    assert.equal(writeRes.indexUpdated, false);
    assert.equal(writeRes.indexError, "simulated sqlite failure");

    const healedLater = await ensureIndexReady({ vaultDir: vault, cacheDir });
    assert.equal(healedLater.rebuilt, true);
    const { db: db2 } = openIndexReadOnly(cacheDir);
    try {
      const row = db2
        .prepare("SELECT id FROM docs WHERE id = ?")
        .get("self-heal-note") as { id: string } | undefined;
      assert.equal(row?.id, "self-heal-note");
    } finally {
      db2.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cache rejects symlinks and group/other writable permissions without modifying external targets", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-idx-sec-")));
  try {
    const vault = join(root, "knowledge");
    const { runGit } = makeFakeVaultGit(vault);
    initVault(vault, runGit);

    // 1. Existing cacheDir with group/other permissions (0o755) is rejected
    const wideDir = join(root, "wide-cache");
    mkdirSync(wideDir);
    chmodSync(wideDir, 0o755);
    await assert.rejects(
      () => reindexVault({ vaultDir: vault, cacheDir: wideDir }),
      (err) =>
        err instanceof KnowledgeError &&
        err.exitCode === 2 &&
        err.code === "insecure-cache-permissions",
    );
    assert.equal(existsSync(join(wideDir, INDEX_DB_FILENAME)), false);

    // 2. Symlink cacheDir rejected without writing outside
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { mode: 0o700 });
    const symCache = join(root, "sym-cache");
    symlinkSync(outsideDir, symCache);
    await assert.rejects(
      () => reindexVault({ vaultDir: vault, cacheDir: symCache }),
      (err) =>
        err instanceof KnowledgeError &&
        err.exitCode === 2 &&
        err.code === "symlink-rejected",
    );
    assert.equal(existsSync(join(outsideDir, INDEX_DB_FILENAME)), false);

    // 3. Symlink knowledge.sqlite / index-state.json / 0o644 file rejected
    const cacheDir = join(root, "strict-cache");
    await reindexVault({ vaultDir: vault, cacheDir });

    const outsideTarget = join(root, "outside-secret.db");
    writeFileSync(outsideTarget, "ORIGINAL-DATA");
    unlinkSync(join(cacheDir, INDEX_DB_FILENAME));
    symlinkSync(outsideTarget, join(cacheDir, INDEX_DB_FILENAME));
    await assert.rejects(
      () => reindexVault({ vaultDir: vault, cacheDir }),
      (err) =>
        err instanceof KnowledgeError &&
        err.exitCode === 2 &&
        err.code === "symlink-rejected",
    );
    assert.equal(readFileSync(outsideTarget, "utf8"), "ORIGINAL-DATA");

    unlinkSync(join(cacheDir, INDEX_DB_FILENAME));
    await reindexVault({ vaultDir: vault, cacheDir, full: true });
    chmodSync(join(cacheDir, INDEX_DB_FILENAME), 0o644);
    await assert.rejects(
      () => ensureIndexReady({ vaultDir: vault, cacheDir }),
      (err) =>
        err instanceof KnowledgeError &&
        err.exitCode === 2 &&
        err.code === "insecure-cache-permissions",
    );

    chmodSync(join(cacheDir, INDEX_DB_FILENAME), 0o600);
    unlinkSync(join(cacheDir, INDEX_STATE_FILENAME));
    symlinkSync(outsideTarget, join(cacheDir, INDEX_STATE_FILENAME));
    await assert.rejects(
      () => reindexVault({ vaultDir: vault, cacheDir }),
      (err) =>
        err instanceof KnowledgeError &&
        err.exitCode === 2 &&
        err.code === "symlink-rejected",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FreshnessStorePort handles empty batch, preserves freshness across unchanged reindex, and rolls back on error", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-idx-fresh-")));
  try {
    const vault = join(root, "knowledge");
    const cacheDir = join(root, "cache");
    const appRepo = join(root, "app-repo");
    mkdirSync(join(appRepo, ".git"), { recursive: true });
    const sha1 = "1".repeat(40);
    const sha2 = "2".repeat(40);

    const { runGit, setTargetRepo } = makeFakeVaultGit(vault);
    setTargetRepo(appRepo, sha1, sha2);
    initVault(vault, runGit);

    const storePort = createSqliteFreshnessStorePort(vault, cacheDir);

    // Empty array returns ok: true without creating DB
    const emptyStore = await storePort([]);
    assert.equal(emptyStore.ok, true);
    assert.equal(existsSync(join(cacheDir, INDEX_DB_FILENAME)), false);

    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "fresh-doc",
      title: "Freshness tracked doc",
      scope: "project:github.com/my-org/app",
      category: "domain",
      relatedTargets: [
        {
          repo: "github.com/my-org/app",
          verified_commit: sha1,
          paths: ["src/a.ts"],
        },
      ],
      body: "Body.\n",
      caller: HUMAN_CLI,
      runGit,
      indexSync: createSqliteIndexSyncPort(cacheDir),
    });

    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "second-doc",
      title: "Second doc",
      scope: "global",
      category: "domain",
      body: "Initial.\n",
      caller: HUMAN_CLI,
      runGit,
      indexSync: createSqliteIndexSyncPort(cacheDir),
    });

    const freshRes = await checkFreshness({
      vaultDir: vault,
      reposConfig: {
        version: 1,
        repos: {
          "github.com/my-org/app": {
            groups: [],
            local_path: appRepo,
            default_branch: "origin/main",
          },
        },
      },
      runGit,
      freshnessStore: storePort,
    });
    assert.equal(freshRes.storeUpdated, true);

    // Mixed batch with unmatched doc_id still succeeds and ignores unmatched key
    const mixedRes = await storePort([
      ...freshRes.records,
      {
        docId: "non-existent",
        repoId: "github.com/my-org/app",
        repoPath: "src/none.ts",
        verifiedCommit: sha1,
        pathStatus: "missing",
        dirtyCommits: 0,
        dirtyLines: 0,
        refUpdatedAt: null,
      },
    ]);
    assert.equal(mixedRes.ok, true);

    // Updating an unrelated note keeps fresh-doc's dirty state preserved across incremental reindex
    await writeNote({
      vaultDir: vault,
      mode: "update",
      id: "second-doc",
      title: "Second doc updated",
      scope: "global",
      category: "domain",
      body: "Updated body.\n",
      caller: HUMAN_CLI,
      runGit,
      indexSync: createSqliteIndexSyncPort(cacheDir),
    });

    const { db } = openIndexReadOnly(cacheDir);
    try {
      const row = db
        .prepare(
          "SELECT path_status, dirty_commits, dirty_lines, ref_updated_at FROM doc_paths WHERE doc_id = ?",
        )
        .get("fresh-doc") as {
        path_status: string;
        dirty_commits: number;
        dirty_lines: number;
        ref_updated_at: string | null;
      };
      assert.equal(row.path_status, "dirty");
      assert.equal(row.dirty_commits, 2);
      assert.equal(row.dirty_lines, 4);
      assert.equal(row.ref_updated_at, "2026-11-30T12:00:00+09:00");
    } finally {
      db.close();
    }

    // Batch failure mid-way rolls back earlier record in the same transaction
    const rollbackRes = await storePort([
      {
        docId: "fresh-doc",
        repoId: "github.com/my-org/app",
        repoPath: "src/a.ts",
        verifiedCommit: sha1,
        pathStatus: "clean",
        dirtyCommits: 0,
        dirtyLines: 0,
        refUpdatedAt: null,
      },
      {
        docId: "fresh-doc",
        repoId: "github.com/my-org/app",
        repoPath: "src/a.ts",
        verifiedCommit: sha1,
        pathStatus: "invalid-status" as FreshnessPathStatus,
        dirtyCommits: 0,
        dirtyLines: 0,
        refUpdatedAt: null,
      },
    ]);
    assert.equal(rollbackRes.ok, false);

    const { db: dbAfter } = openIndexReadOnly(cacheDir);
    try {
      const rowAfter = dbAfter
        .prepare("SELECT path_status FROM doc_paths WHERE doc_id = ?")
        .get("fresh-doc") as { path_status: string };
      assert.equal(rowAfter.path_status, "dirty");
    } finally {
      dbAfter.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("index.lock never steals live PID lock on age alone and safely steals dead PID lock", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-idx-lock-")));
  try {
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { mode: 0o700 });
    const lockPath = join(cacheDir, "index.lock");
    const oldTime = Date.now() - 15 * 60_000;
    writeFileSync(lockPath, `${process.pid} ${oldTime} 0123456789abcdef`);
    const oldDate = new Date(oldTime);
    utimesSync(lockPath, oldDate, oldDate);

    assert.equal(
      isIndexLockStale(readFileSync(lockPath, "utf8"), oldTime, Date.now()),
      false,
    );
    await assert.rejects(
      () => withIndexLock(cacheDir, { waitMs: 60 }, () => "never"),
      (err) =>
        err instanceof KnowledgeError && err.code === "index-lock-timeout",
    );

    writeFileSync(lockPath, `999999 ${oldTime} fedcba9876543210`);
    const out = await withIndexLock(
      cacheDir,
      { waitMs: 100, isPidAlive: () => false },
      () => "acquired",
    );
    assert.equal(out, "acquired");
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
