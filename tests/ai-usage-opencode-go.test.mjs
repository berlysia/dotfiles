import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  ERROR_ROW_USD,
  fetchOpencodeGoUsage,
} from "../home/dot_local/share/ai-usage/providers/opencode-go.ts";
import { summarizeOpencodeGo } from "../home/dot_local/share/ai-usage/summary.ts";

const main = new URL(
  "../home/dot_local/share/ai-usage/main.ts",
  import.meta.url,
).pathname;
// Low-entropy on purpose so the secret scanner does not flag the fixture.
const KEY = "fixture".repeat(3);
const OPTS = { timeoutMs: 1000, verbose: false, details: false };
const NOT_CONFIGURED = /^opencode-go is not configured/;
const UNREADABLE = "opencode-go usage unreadable";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 3, 12, 0, 0);
const clock = () => NOW;
const iso = (ms) => new Date(ms).toISOString();
const M = 1_000_000;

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

// One assistant row. `model` is the part after the provider, e.g. "glm-5.3-flash".
function row({
  at,
  provider = "opencode-go",
  model = "glm-5.3-flash",
  input = 0,
  output = 0,
  reasoning = 0,
  read = 0,
  write = 0,
  type = "assistant",
  raw,
}) {
  const data = raw ?? {
    time: { created: at },
    model: { id: model, providerID: provider },
    content: "SECRET-CONTENT-DO-NOT-PRINT",
    cost: 0,
    tokens: { input, output, reasoning, cache: { read, write } },
  };
  return {
    at,
    type,
    data: typeof data === "string" ? data : JSON.stringify(data),
  };
}

function writeDb({ rows = [], credential = true, sessionTable = true } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER)",
  );
  if (credential) {
    db.prepare(
      "INSERT INTO credential (integration_id, value, active, time_updated) VALUES (?, ?, 1, 1)",
    ).run("opencode-go", JSON.stringify({ key: KEY }));
  }
  if (sessionTable) {
    db.exec(
      'CREATE TABLE "session_message" (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)',
    );
    const insert = db.prepare(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 's', ?, ?, ?, ?, ?)",
    );
    rows.forEach((r, i) => insert.run(`m${i}`, r.type, i, r.at, r.at, r.data));
  }
  db.close();
}

const offline = async () => {
  throw new TypeError("offline");
};
const fetchAt = (now = clock) =>
  fetchOpencodeGoUsage(OPTS, { now, fetch: offline });
const summaryOf = async (rows) => {
  writeDb({ rows });
  return summarizeOpencodeGo(await fetchAt());
};
const rejection = async () => {
  try {
    await fetchAt();
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
};
const near = (actual, expected, label) =>
  assert.ok(
    Math.abs(actual - expected) < 1e-6,
    `${label}: ${actual} vs ${expected}`,
  );

const apiUsage = () => ({
  usage: {
    rolling: { status: "ok", percent: 0, resetsAt: iso(NOW + HOUR) },
    weekly: { status: "ok", percent: 12, resetsAt: iso(NOW + DAY) },
    monthly: { status: "ok", percent: 6, resetsAt: iso(NOW + 20 * DAY) },
  },
});

describe("server usage", () => {
  it("uses the Go key and server windows even without local messages", async () => {
    writeDb({ sessionTable: false });
    const data = await fetchOpencodeGoUsage(OPTS, {
      now: clock,
      fetch: async (url, init) => {
        assert.equal(url, "https://opencode.ai/zen/go/v1/usage");
        assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
        assert.equal(init.redirect, "error");
        assert.ok(init.signal instanceof AbortSignal);
        return Response.json(apiUsage());
      },
    });
    assert.equal(data.estimated, false);
    assert.equal(summarizeOpencodeGo(data).estimated, false);
    assert.deepEqual(data.fiveHour, {
      usedPercent: 0,
      limited: false,
      resetsAt: iso(NOW + HOUR),
    });
    assert.equal(data.weekly.usedPercent, 12);
    assert.equal(data.monthly.usedPercent, 6);
    assert.equal("usedUsd" in data.weekly, false);
    assert.equal(JSON.stringify(data).includes(KEY), false);
    assert.deepEqual(summarizeOpencodeGo(data), {
      estimated: false,
      fiveHour: { usedPercent: 0, resetsAt: iso(NOW + HOUR) },
      weekly: { usedPercent: 12, resetsAt: iso(NOW + DAY) },
      exhausted: false,
    });
  });

  it("a server refusal exhausts Go even if its reported percent is below 100", async () => {
    writeDb();
    const body = apiUsage();
    body.usage.monthly.status = "rate-limited";
    const data = await fetchOpencodeGoUsage(OPTS, {
      fetch: async () => Response.json(body),
    });
    assert.equal(data.monthly.limited, true);
    assert.equal(summarizeOpencodeGo(data).exhausted, true);
  });

  it("an unavailable or invalid API response falls back to a marked local estimate", async () => {
    writeDb({ rows: [row({ at: NOW - HOUR, input: M })] });
    const invalid = apiUsage();
    invalid.usage.weekly.percent = -1;
    const badDate = apiUsage();
    badDate.usage.monthly.resetsAt = "not-a-date";
    for (const mock of [
      offline,
      async () => new Response("secret", { status: 403 }),
      async () => new Response("secret", { status: 503 }),
      async () => Response.json({}),
      async () => Response.json(invalid),
      async () => Response.json(badDate),
      async () => new Response("not-json"),
      async () => new Response("x".repeat(65_537)),
    ]) {
      const data = await fetchOpencodeGoUsage(OPTS, {
        now: clock,
        fetch: mock,
      });
      assert.equal(data.estimated, true);
      assert.equal(summarizeOpencodeGo(data).estimated, true);
      assert.equal(typeof data.fallbackReason, "string");
      near(data.fiveHour.usedUsd, 0.15, "fallback cost");
      assert.doesNotMatch(JSON.stringify(data), /secret|not-a-date/);
    }
  });

  it("invalid credentials are never sent to the API", async () => {
    writeDb();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE credential SET value = ?").run(
      JSON.stringify({ key: "bad\nkey" }),
    );
    db.close();
    const data = await fetchOpencodeGoUsage(OPTS, {
      now: clock,
      fetch: async () => assert.fail("invalid key sent"),
    });
    assert.equal(data.estimated, true);
    assert.equal(data.fallbackReason, "invalid_credential");
  });
});

describe("cost estimate", () => {
  it("glm-5.3-flash input 1M costs $0.15 = 1.25% of the 5h window", async () => {
    const data = await (async () => {
      writeDb({ rows: [row({ at: NOW - HOUR, input: M })] });
      return fetchAt();
    })();
    near(data.fiveHour.usedUsd, 0.15, "usedUsd");
    near(summarizeOpencodeGo(data).fiveHour.usedPercent, 1.25, "percent");
  });

  it("output and reasoning are added separately", async () => {
    writeDb({ rows: [row({ at: NOW - HOUR, output: M, reasoning: M })] });
    near((await fetchAt()).fiveHour.usedUsd, 1.0, "usedUsd");
  });

  it("kimi-k2.7-code input 1M costs $0.95", async () => {
    writeDb({
      rows: [row({ at: NOW - HOUR, model: "kimi-k2.7-code", input: M })],
    });
    near((await fetchAt()).fiveHour.usedUsd, 0.95, "usedUsd");
  });

  it("kimi-k2.7-code output and cache read use their own prices", async () => {
    writeDb({
      rows: [
        row({ at: NOW - HOUR, model: "kimi-k2.7-code", output: M, read: M }),
      ],
    });
    near((await fetchAt()).fiveHour.usedUsd, 4.19, "usedUsd");
  });

  it("glm-5.3-flash input 1 + output 20 + cache.read 12 is 10.51 per 1M", async () => {
    writeDb({
      rows: [row({ at: NOW - HOUR, input: 1, output: 20, read: 12 })],
    });
    near((await fetchAt()).fiveHour.usedUsd, 10.51 / M, "usedUsd");
  });

  it("gpt-6-luna uses its listed prices at the heaviest weight: output 1M is $2", async () => {
    writeDb({
      rows: [row({ at: NOW - HOUR, model: "gpt-6-luna", output: M })],
    });
    // $0.5 per 1M output, scaled by 60 / 15
    near((await fetchAt()).fiveHour.usedUsd, 2, "usedUsd");
  });

  it("cache.write falls back to the input price when no write price exists", async () => {
    writeDb({ rows: [row({ at: NOW - HOUR, write: M })] });
    near((await fetchAt()).fiveHour.usedUsd, 0.15, "usedUsd");
  });

  it("an unknown model is counted at the heaviest weight: cache.write 1M is $12 (100%)", async () => {
    writeDb({ rows: [row({ at: NOW - HOUR, model: "mystery-9", write: M })] });
    const summary = summarizeOpencodeGo(await fetchAt());
    near((await fetchAt()).fiveHour.usedUsd, 12, "usedUsd");
    near(summary.fiveHour.usedPercent, 100, "percent");
    assert.equal(summary.exhausted, true);
  });

  it("rows of another provider are not counted", async () => {
    writeDb({
      rows: [row({ at: NOW - HOUR, provider: "sarashina", input: 100 * M })],
    });
    const data = await fetchAt();
    assert.equal(data.fiveHour.usedUsd, 0);
    assert.equal(data.weekly.usedUsd, 0);
    assert.equal(data.monthly.usedUsd, 0);
  });

  it("non-assistant rows are not counted", async () => {
    writeDb({ rows: [row({ at: NOW - HOUR, input: 100 * M, type: "user" })] });
    assert.equal((await fetchAt()).fiveHour.usedUsd, 0);
  });
});

describe("windows", () => {
  it("5h window drops older rows; resetsAt is first use + 5h; weekly sums both", async () => {
    // $6 = 12M output tokens, $3 = 6M output tokens on glm-5.3-flash.
    writeDb({
      rows: [
        row({ at: NOW - 6 * HOUR, output: 12 * M }),
        row({ at: NOW - HOUR, output: 6 * M }),
      ],
    });
    const data = await fetchAt();
    near(data.fiveHour.usedUsd, 3, "5h");
    near(data.weekly.usedUsd, 9, "weekly");
    const s = summarizeOpencodeGo(data);
    assert.equal(s.fiveHour.resetsAt, iso(NOW - HOUR + 5 * HOUR));
    assert.equal(s.weekly.resetsAt, iso(NOW - 6 * HOUR + 7 * DAY));
    assert.equal(s.exhausted, false);
  });

  it("no rows: 5h is 0% with null resetsAt; weekly 0% resets in 7 days", async () => {
    const s = await summaryOf([]);
    assert.deepEqual(s.fiveHour, { usedPercent: 0, resetsAt: null });
    assert.deepEqual(s.weekly, {
      usedPercent: 0,
      resetsAt: iso(NOW + 7 * DAY),
    });
    assert.equal(s.exhausted, false);
  });

  it("weekly $30 is exhausted", async () => {
    // Spread over 2 days so the 5h window stays low.
    const s = await summaryOf([row({ at: NOW - 2 * DAY, output: 60 * M })]);
    near(s.weekly.usedPercent, 100, "weekly");
    assert.equal(s.fiveHour.usedPercent, 0);
    assert.equal(s.exhausted, true);
  });

  it("monthly $60 spanning past the week is exhausted though this week is $1", async () => {
    const s = await summaryOf([
      row({ at: NOW - 20 * DAY, output: 118 * M }),
      row({ at: NOW - HOUR, output: 2 * M }),
    ]);
    near(s.weekly.usedPercent, (1 / 30) * 100, "weekly");
    assert.equal(s.exhausted, true);
  });

  it("a 31-day-old $60 is not counted: monthly $1, not exhausted", async () => {
    writeDb({
      rows: [
        row({ at: NOW - 31 * DAY, output: 120 * M }),
        row({ at: NOW - HOUR, output: 2 * M }),
      ],
    });
    const data = await fetchAt();
    near(data.monthly.usedUsd, 1, "monthly");
    assert.equal(summarizeOpencodeGo(data).exhausted, false);
  });

  it("a row exactly 5 hours old is outside the 5h window", async () => {
    writeDb({ rows: [row({ at: NOW - 5 * HOUR, output: 6 * M })] });
    const data = await fetchAt();
    assert.equal(data.fiveHour.usedUsd, 0);
    near(data.weekly.usedUsd, 3, "weekly");
  });

  it("monthly $10 appears in the JSON without --summary", async () => {
    writeDb({ rows: [row({ at: NOW - 10 * DAY, output: 20 * M })] });
    const data = await fetchAt();
    near(data.monthly.usedUsd, 10, "monthly");
    assert.equal(data.monthly.limitUsd, 60);
    assert.equal(data.monthly.resetsAt, iso(NOW - 10 * DAY + 30 * DAY));
  });

  it("the summary payload carries no month window", async () => {
    const s = await summaryOf([row({ at: NOW - HOUR, output: M })]);
    assert.deepEqual(Object.keys(s).sort(), [
      "estimated",
      "exhausted",
      "fiveHour",
      "weekly",
    ]);
  });
});

describe("failures", () => {
  it("no database file: not configured", async () => {
    const error = await rejection();
    assert.match(error.message, NOT_CONFIGURED);
  });

  it("no active opencode-go credential: not configured", async () => {
    writeDb({ credential: false, rows: [row({ at: NOW - HOUR, input: M })] });
    const error = await rejection();
    assert.match(error.message, NOT_CONFIGURED);
  });

  it("a broken database gives a fixed message without database content", async () => {
    writeFileGarbage(dbPath);
    const error = await rejection();
    assert.equal(error.message, "opencode credential store unreadable");
    assert.equal(error.cause, undefined);
  });

  it("a missing session_message table gives a fixed message", async () => {
    writeDb({ sessionTable: false });
    const error = await rejection();
    assert.equal(error.message, UNREADABLE);
  });

  it("a Go row with unreadable JSON is an error, not skipped", async () => {
    writeDb({
      rows: [
        row({ at: NOW - HOUR, raw: "{not json opencode-go SECRET-CONTENT" }),
      ],
    });
    const error = await rejection();
    assert.equal(error.message, UNREADABLE);
    assert.equal(error.message.includes("SECRET"), false);
  });

  it("a Go row without a token value is an error", async () => {
    for (const tokens of [
      undefined,
      { input: 1, output: 1, reasoning: 0, cache: { read: 0 } },
      { input: "1", output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      { input: -1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    ]) {
      rmSync(dbPath, { force: true });
      writeDb({
        rows: [
          row({
            at: NOW - HOUR,
            raw: {
              time: { created: NOW - HOUR },
              model: { id: "glm-5.3-flash", providerID: "opencode-go" },
              content: "SECRET-CONTENT",
              tokens,
            },
          }),
        ],
      });
      const error = await rejection();
      assert.equal(error.message, UNREADABLE, JSON.stringify(tokens));
    }
  });

  it("a Go row that ended in an error without tokens counts as one heavy run", async () => {
    writeDb({
      rows: [
        row({
          at: NOW - HOUR,
          raw: {
            time: { created: NOW - HOUR },
            model: { id: "gpt-6-luna", providerID: "opencode-go" },
            content: "SECRET-CONTENT",
            finish: "error",
            error: {},
          },
        }),
      ],
    });
    const data = await fetchAt();
    near(data.fiveHour.usedUsd, ERROR_ROW_USD, "5h");
    near(data.weekly.usedUsd, ERROR_ROW_USD, "weekly");
  });

  it("an error row that still has tokens is counted from its tokens", async () => {
    writeDb({
      rows: [
        row({
          at: NOW - HOUR,
          raw: {
            time: { created: NOW - HOUR },
            model: { id: "glm-5.3-flash", providerID: "opencode-go" },
            finish: "error",
            tokens: {
              input: M,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
        }),
      ],
    });
    near((await fetchAt()).fiveHour.usedUsd, 0.15, "5h");
  });

  it("unreadable JSON of another provider's row is ignored", async () => {
    // Cannot tell the provider of a row that does not parse, so the raw text
    // is only judged when it mentions opencode-go.
    writeDb({
      rows: [row({ at: NOW - HOUR, raw: "{garbage without the name" })],
    });
    const data = await fetchAt();
    assert.equal(data.fiveHour.usedUsd, 0);
  });
});

import { writeFileSync } from "node:fs";
function writeFileGarbage(path) {
  writeFileSync(
    path,
    "this is not a sqlite database SECRET-CONTENT".repeat(50),
  );
}

describe("ai-usage opencode-go (process)", () => {
  const run = (args) => {
    const env = {
      PATH: process.env.PATH,
      HOME: fakeHome,
      XDG_CONFIG_HOME: join(fakeHome, ".config"),
      XDG_DATA_HOME: join(fakeHome, ".local", "share"),
      XDG_STATE_HOME: join(fakeHome, ".local", "state"),
      XDG_CACHE_HOME: join(fakeHome, ".cache"),
    };
    return spawnSync(
      process.execPath,
      [
        "--import",
        new URL("./fixtures/ai-usage-go-offline.mjs", import.meta.url).href,
        main,
        ...args,
      ],
      {
        encoding: "utf8",
        env,
        timeout: 30_000,
      },
    );
  };

  it("--summary prints the windows and never the key or the content", () => {
    const now = Date.now();
    writeDb({
      rows: [
        row({ at: now - HOUR, output: 20 * M }),
        row({ at: now - 2 * DAY, output: 20 * M }),
      ],
    });
    const r = run(["opencode-go", "--summary"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    const entry = out.providers["opencode-go"];
    assert.equal(entry.ok, true);
    near(entry.fiveHour.usedPercent, (10 / 12) * 100, "5h");
    near(entry.weekly.usedPercent, (20 / 30) * 100, "weekly");
    assert.equal(entry.exhausted, false);
    assert.equal(entry.fiveHour.resetsAt, iso(now - HOUR + 5 * HOUR));
    const seen = `${r.stdout}\n${r.stderr}`;
    assert.equal(seen.includes(KEY), false);
    assert.equal(seen.includes("SECRET-CONTENT"), false);
  });

  it("with --json the month appears", () => {
    writeDb({ rows: [row({ at: Date.now() - 10 * DAY, output: 20 * M })] });
    const r = run(["opencode-go", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    near(JSON.parse(r.stdout).monthly.usedUsd, 10, "monthly");
  });

  it("no credential: exit 1, ok false, no 0% reported", () => {
    writeDb({ credential: false });
    const r = run(["opencode-go", "--summary"]);
    assert.equal(r.status, 1);
    const entry = JSON.parse(r.stdout).providers["opencode-go"];
    assert.equal(entry.ok, false);
    assert.match(entry.error, NOT_CONFIGURED);
    assert.equal("fiveHour" in entry, false);
  });
});
