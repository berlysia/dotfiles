import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HistoryStore } from "../home/dot_local/share/ai-usage/history.ts";
import { importSources } from "../home/dot_local/share/ai-usage/history-sources.ts";

const now = Date.now();
const modulePath = fileURLToPath(
  new URL("../home/dot_local/share/ai-usage/history.ts", import.meta.url),
);

test("change-only Mod snapshots retain a recent unchanged short window", async (t) => {
  const { root, store } = fixture(t);
  const directory = path.join(root, "claude", "plugins", "store");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "usage-line_fixture.json"),
    JSON.stringify({
      "samples:v1:test": [
        [now - 60000, 0, 20, Math.floor(now / 1000) + 1000],
        [now, 1, 40, Math.floor(now / 1000) + 100000],
      ],
    }),
  );
  await importSources(store, now, {
    claudeHome: path.join(root, "claude"),
    codexHome: path.join(root, "codex"),
  });
  assert.deepEqual(
    store.response(["claude"], now).providers.claude.activeWindows.sort(),
    ["five_hour", "seven_day"],
  );
});

test("history schema 1 upgrades its ephemeral lease without losing observations", (t) => {
  const { root } = fixture(t);
  const file = path.join(root, "v1.db");
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE leases(provider TEXT PRIMARY KEY,token TEXT,expires_at INTEGER); INSERT INTO leases VALUES('codex','old',42); CREATE TABLE preserved(value INTEGER); INSERT INTO preserved VALUES(1); PRAGMA user_version=1;",
  );
  db.close();
  const updated = new HistoryStore(file);
  try {
    assert.equal(
      updated.db.prepare("SELECT count(*) AS n FROM leases").get().n,
      0,
    );
    assert.equal(
      updated.db.prepare("SELECT value FROM preserved").get().value,
      1,
    );
  } finally {
    updated.close();
  }
});
function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "usage-history-")),
  );
  const file = path.join(root, "history.db");
  const store = new HistoryStore(file);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, file };
}
function observation(sampledAt, provider = "codex", id = "seven_day") {
  return {
    provider,
    id,
    sampledAt,
    durationMs: 604_800_000,
    usedPercent: 42,
    resetsAt: null,
    estimated: false,
  };
}
test("retention keeps 7 days and each window's single predecessor across restart", (t) => {
  const { store, file } = fixture(t);
  const day = 86_400_000;
  store.transaction(() => {
    store.insert(
      [-12, -9, -8, -3, 0].flatMap((d) => [
        observation(now + d * day),
        observation(now + d * day, "claude", "five_hour"),
      ]),
    );
    store.prune(now - 7 * day);
  });
  const reopened = new HistoryStore(file);
  try {
    assert.equal(reopened.read(now - 7 * day, now).length, 6);
    assert.equal(reopened.read(0, now).length, 6);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    reopened.close();
  }
});
test("legacy migration backs up, preserves cursor and is idempotent without declaring current values", (t) => {
  const { root, store } = fixture(t);
  const legacyPath = path.join(root, "legacy.db");
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec(`PRAGMA user_version=4; PRAGMA journal_mode=WAL;
    CREATE TABLE rate_limit_samples(service TEXT, "window" TEXT,sampled_at INTEGER,used_percent REAL,resets_at INTEGER);
    CREATE TABLE codex_import_cursors(file TEXT,identity TEXT,offset INTEGER,size INTEGER,mtime REAL,dropping INTEGER,anchor TEXT);`);
  legacy
    .prepare("INSERT INTO rate_limit_samples VALUES(?,?,?,?,?)")
    .run(
      "opencode_go",
      "seven_day",
      now - 1000,
      32,
      Math.floor(now / 1000) + 1000,
    );
  legacy
    .prepare("INSERT INTO codex_import_cursors VALUES(?,?,?,?,?,?,?)")
    .run("/test/session.jsonl", "1:2", 10, 10, now, 0, "anchor");
  const migrated = store.migrateDashboard(legacyPath, now);
  assert.equal(migrated.inserted, 1);
  assert.ok(fs.existsSync(migrated.backup));
  assert.equal(store.read(0, now)[0].estimated, true);
  assert.equal(store.cursors("codex").get("/test/session.jsonl").offset, 10);
  assert.equal(
    store.response(["opencode-go"], now).providers["opencode-go"].reason,
    "not_observed",
  );
  assert.equal(store.migrateDashboard(legacyPath, now).alreadyImported, true);
  assert.equal(
    legacy.prepare("SELECT count(*) AS n FROM rate_limit_samples").get().n,
    1,
  );
  legacy.close();
});
test("future schema and invalid migration preserve source and destination", (t) => {
  const { root, store } = fixture(t);
  const legacy = new DatabaseSync(path.join(root, "future.db"));
  legacy.exec("PRAGMA user_version=99");
  legacy.close();
  assert.throws(
    () => store.migrateDashboard(path.join(root, "future.db"), now),
    /schema_unsupported/,
  );
  assert.equal(store.read(0, now).length, 0);
});
test("import rolls observations and cursors back together, then resumes after restart", async (t) => {
  const { root, store, file } = fixture(t);
  const sessions = path.join(root, "codex", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const line = JSON.stringify({
    timestamp: new Date(now).toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        secondary: {
          used_percent: 30,
          resets_at: Math.floor(now / 1000) + 3600,
          window_minutes: 10080,
        },
      },
    },
  });
  const log = path.join(sessions, "log.jsonl");
  fs.writeFileSync(log, `${line}\n`);
  const options = {
    codexHome: path.dirname(sessions),
    claudeHome: path.join(root, "claude"),
  };
  store.db.exec(
    "CREATE TRIGGER fail_cursor BEFORE INSERT ON cursors BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  await assert.rejects(importSources(store, now, options));
  assert.equal(store.read(0, now).length, 0);
  assert.equal(store.cursors("codex").size, 0);
  store.db.exec("DROP TRIGGER fail_cursor");
  await importSources(store, now, options);
  const reopened = new HistoryStore(file);
  try {
    await importSources(reopened, now, options);
    assert.equal(reopened.read(0, now).length, 1);
    const offset = reopened.cursors("codex").get(log).offset;
    assert.equal(offset, Buffer.byteLength(line) + 1);
    fs.appendFileSync(log, line);
    await importSources(reopened, now, options);
    assert.equal(reopened.cursors("codex").get(log).offset, offset);
  } finally {
    reopened.close();
  }
});
test("independent writer processes cannot lose observations", async (t) => {
  const { file, store } = fixture(t);
  const run = (n) =>
    new Promise((resolve, reject) => {
      const code = `import { HistoryStore } from ${JSON.stringify(modulePath)}; const s = new HistoryStore(${JSON.stringify(file)}); for(let i=0;i<20;i++) s.transaction(()=>s.insert([{provider:'codex',id:'seven_day',sampledAt:${now}+${n}*100+i,durationMs:604800000,usedPercent:i,resetsAt:null,estimated:false}])); s.close();`;
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", code],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      let error = "";
      child.stderr.on("data", (data) => {
        error += data;
      });
      child.on("error", reject);
      child.on("exit", (status) =>
        status === 0 ? resolve() : reject(new Error(error)),
      );
    });
  await Promise.all([run(1), run(2)]);
  assert.equal(store.read(0, now + 1000).length, 40);
});
