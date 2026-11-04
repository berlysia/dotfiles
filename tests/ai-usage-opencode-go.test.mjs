import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fetchOpencodeGoUsage } from "../home/dot_local/share/ai-usage/providers/opencode-go.ts";
import { summarizeOpencodeGo } from "../home/dot_local/share/ai-usage/summary.ts";

const main = new URL(
  "../home/dot_local/share/ai-usage/main.ts",
  import.meta.url,
).pathname;
const KEY = "fixture".repeat(3);
const OPTS = { timeoutMs: 1000, verbose: false, details: false };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 3, 12);
const iso = (ms) => new Date(ms).toISOString();
let fakeHome;
let dbPath;
let savedHome;
beforeEach(() => {
  savedHome = process.env.HOME;
  fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "ai-usage-go-")));
  process.env.HOME = fakeHome;
  mkdirSync(join(fakeHome, ".local", "share", "opencode"), { recursive: true });
  dbPath = join(fakeHome, ".local", "share", "opencode", "opencode.db");
});
afterEach(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});
function writeDb(credential = KEY) {
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER)",
  );
  if (credential !== null)
    db.prepare("INSERT INTO credential VALUES (?, ?, 1, 1)").run(
      "opencode-go",
      JSON.stringify({ key: credential }),
    );
  // No session_message table: usage must not depend on local conversation data.
  db.close();
}
const apiUsage = () => ({
  usage: {
    rolling: { status: "ok", percent: 0, resetsAt: iso(NOW + HOUR) },
    weekly: { status: "ok", percent: 12, resetsAt: iso(NOW + DAY) },
    monthly: { status: "ok", percent: 6, resetsAt: iso(NOW + 20 * DAY) },
  },
});
const offline = async () => {
  throw new TypeError(`offline ${KEY}`);
};

describe("Go usage API", () => {
  it("uses the saved key and server windows without reading local messages", async () => {
    writeDb();
    const data = await fetchOpencodeGoUsage(OPTS, {
      fetch: async (url, init) => {
        assert.equal(url, "https://opencode.ai/zen/go/v1/usage");
        assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
        assert.equal(init.redirect, "error");
        assert.ok(init.signal instanceof AbortSignal);
        return Response.json(apiUsage());
      },
    });
    assert.deepEqual(data.fiveHour, {
      usedPercent: 0,
      limited: false,
      resetsAt: iso(NOW + HOUR),
    });
    assert.equal(data.monthly.usedPercent, 6);
    assert.equal("estimated" in data, false);
    assert.equal("fallbackReason" in data, false);
    assert.equal(JSON.stringify(data).includes(KEY), false);
    assert.deepEqual(summarizeOpencodeGo(data), {
      fiveHour: { usedPercent: 0, resetsAt: iso(NOW + HOUR) },
      weekly: { usedPercent: 12, resetsAt: iso(NOW + DAY) },
      exhausted: false,
    });
  });
  it("a server refusal exhausts Go even below 100 percent", async () => {
    writeDb();
    for (const window of ["rolling", "weekly", "monthly"]) {
      const body = apiUsage();
      body.usage[window].status = "rate-limited";
      const data = await fetchOpencodeGoUsage(OPTS, {
        fetch: async () => Response.json(body),
      });
      assert.equal(summarizeOpencodeGo(data).exhausted, true);
    }
  });
  it("unavailable or invalid API responses fail without a local estimate or secret output", async () => {
    writeDb();
    const invalid = apiUsage();
    invalid.usage.weekly.percent = -1;
    const badDate = apiUsage();
    badDate.usage.monthly.resetsAt = "not-a-date";
    for (const fetch of [
      offline,
      async () => new Response("secret", { status: 403 }),
      async () => new Response("secret", { status: 503 }),
      async () => Response.json({}),
      async () => Response.json(invalid),
      async () => Response.json(badDate),
      async () => new Response("not-json"),
      async () => new Response("x".repeat(65_537)),
      async () => new Response("x", { headers: { "content-length": "65537" } }),
    ]) {
      await assert.rejects(fetchOpencodeGoUsage(OPTS, { fetch }), (error) => {
        assert.match(error.message, /^opencode-go usage unavailable:/);
        assert.doesNotMatch(error.message, /secret|not-a-date/);
        assert.equal(error.message.includes(KEY), false);
        assert.equal(error.cause, undefined);
        return true;
      });
    }
  });
  it("invalid credentials are not sent", async () => {
    writeDb("bad\nkey");
    await assert.rejects(
      fetchOpencodeGoUsage(OPTS, {
        fetch: async () => assert.fail("invalid key sent"),
      }),
      /invalid_credential/,
    );
  });
  it("missing credentials fail rather than reporting zero usage", async () => {
    for (const createDb of [false, true]) {
      if (createDb) writeDb(null);
      await assert.rejects(
        fetchOpencodeGoUsage(OPTS, { fetch: offline }),
        /^Error: opencode-go is not configured/,
      );
    }
  });
  it("broken credentials give a fixed error without database content", async () => {
    writeFileSync(dbPath, "not a database SECRET-CONTENT".repeat(50));
    await assert.rejects(fetchOpencodeGoUsage(OPTS, { fetch: offline }), {
      message: "opencode credential store unreadable",
    });
  });
});

describe("Go usage CLI", () => {
  const run = (args, mode) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        new URL("./fixtures/ai-usage-go-offline.mjs", import.meta.url).href,
        main,
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 10000,
        env: {
          PATH: process.env.PATH,
          HOME: fakeHome,
          XDG_CONFIG_HOME: join(fakeHome, ".config"),
          XDG_DATA_HOME: join(fakeHome, ".local", "share"),
          XDG_STATE_HOME: join(fakeHome, ".local", "state"),
          XDG_CACHE_HOME: join(fakeHome, ".cache"),
          AI_USAGE_GO_FIXTURE_MODE: mode ?? "api",
        },
      },
    );
  it("summary returns API windows without source annotations", () => {
    writeDb();
    const r = run(["opencode-go", "--summary"]);
    assert.equal(r.status, 0, r.stderr);
    const entry = JSON.parse(r.stdout).providers["opencode-go"];
    assert.equal(entry.ok, true);
    assert.equal(entry.weekly.usedPercent, 12);
    assert.equal("estimated" in entry, false);
    assert.equal(`${r.stdout}${r.stderr}`.includes(KEY), false);
  });
  it("JSON includes the API month", () => {
    writeDb();
    const r = run(["opencode-go", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).monthly.usedPercent, 6);
  });
  it("API failure exits 1 with no invented usage windows", () => {
    writeDb();
    const r = run(["opencode-go", "--summary"], "offline");
    assert.equal(r.status, 1);
    const entry = JSON.parse(r.stdout).providers["opencode-go"];
    assert.equal(entry.ok, false);
    assert.equal("fiveHour" in entry, false);
  });
  it("no credential exits 1 and does not report zero usage", () => {
    writeDb(null);
    const r = run(["opencode-go", "--summary"]);
    assert.equal(r.status, 1);
    const entry = JSON.parse(r.stdout).providers["opencode-go"];
    assert.equal(entry.ok, false);
    assert.match(entry.error, /^opencode-go is not configured/);
    assert.equal("fiveHour" in entry, false);
  });
});
