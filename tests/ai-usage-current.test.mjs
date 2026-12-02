import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  normalizeCurrent,
  toSummary,
  unavailable,
} from "../home/dot_local/share/ai-usage/current.ts";
import { HistoryStore } from "../home/dot_local/share/ai-usage/history.ts";
import {
  cachedCurrent,
  fetchState,
} from "../home/dot_local/share/ai-usage/history-command.ts";

const now = 1_793_700_000_000;
const opts = { timeoutMs: 1000, details: false, verbose: false };

test("Go API observations preserve server resets, including zero use, without an estimate flag", () => {
  const data = {
    estimated: false,
    fiveHour: {
      usedPercent: 0,
      limited: false,
      resetsAt: new Date(now + 1000).toISOString(),
    },
    weekly: {
      usedPercent: 12,
      limited: false,
      resetsAt: new Date(now + 5000).toISOString(),
    },
    monthly: {
      usedPercent: 6,
      limited: false,
      resetsAt: new Date(now + 10000).toISOString(),
    },
  };
  const state = normalizeCurrent("opencode-go", data, now);
  assert.deepEqual(
    state.windows.map((w) => [w.usedPercent, w.resetsAt, w.estimated]),
    [
      [0, now + 1000, false],
      [12, now + 5000, false],
      [6, now + 10000, false],
    ],
  );
  assert.equal(state.exhausted, false);
  data.monthly.limited = true;
  assert.equal(normalizeCurrent("opencode-go", data, now).exhausted, true);
  // A period refusal is cleared when that window resets, not persisted as an
  // unconditional provider refusal in the history cache.
  assert.equal(normalizeCurrent("opencode-go", data, now).refused, false);
});

test("cached Go server refusals expire with their window without changing its percentage", (t) => {
  const store = fixture(t);
  const state = normalizeCurrent(
    "opencode-go",
    {
      estimated: false,
      fiveHour: {
        usedPercent: 20,
        limited: true,
        resetsAt: new Date(now + 1000).toISOString(),
      },
      weekly: {
        usedPercent: 12,
        limited: false,
        resetsAt: new Date(now + 5000).toISOString(),
      },
      monthly: {
        usedPercent: 6,
        limited: false,
        resetsAt: new Date(now + 10000).toISOString(),
      },
    },
    now,
  );
  store.transaction(() => {
    store.insert(state.windows);
    store.putState("opencode-go", state, "api");
  });
  assert.equal(
    store.response(["opencode-go"], now).providers["opencode-go"].exhausted,
    true,
  );
  assert.equal(
    store.response(["opencode-go"], now).providers["opencode-go"].windows[0]
      .usedPercent,
    20,
  );
  assert.equal(
    store.response(["opencode-go"], now + 1001).providers["opencode-go"]
      .exhausted,
    false,
  );
});

test("resetting a full window clears aggregate exhaustion while preserving explicit refusal", (t) => {
  const store = fixture(t);
  const state = normalizeCurrent(
    "codex",
    {
      rateLimits: {
        primary: {
          usedPercent: 100,
          resetsAt: (now + 1000) / 1000,
          windowDurationMins: 300,
        },
        secondary: {
          usedPercent: 20,
          resetsAt: (now + 86400000) / 1000,
          windowDurationMins: 10080,
        },
      },
    },
    now,
  );
  store.transaction(() => {
    store.insert(state.windows);
    store.putState("codex", state, "api");
  });
  const response = store.response(["codex"], now + 1001);
  assert.deepEqual(response.providers.codex.activeWindows, ["seven_day"]);
  assert.equal(response.providers.codex.exhausted, false);
  store.transaction(() =>
    store.putState("codex", { ...state, refused: true }, "api"),
  );
  assert.equal(
    store.response(["codex"], now + 1001).providers.codex.exhausted,
    true,
  );
});
const weekly = {
  seven_day: {
    utilization: 12,
    resets_at: new Date(now + 86_400_000).toISOString(),
  },
};
function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "usage-current-")),
  );
  const store = new HistoryStore(path.join(root, "usage.db"));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return store;
}
test("weekly-only, unknown reset and unknown duration stay distinct", () => {
  const claude = normalizeCurrent("claude", weekly, now);
  assert.deepEqual(claude.activeWindows, ["seven_day"]);
  const codex = normalizeCurrent(
    "codex",
    {
      rateLimits: {
        secondary: { usedPercent: 23, resetsAt: null, windowDurationMins: 900 },
      },
    },
    now,
  );
  assert.equal(codex.windows[0].resetsAt, null);
  assert.equal(codex.windows[0].durationMs, 900 * 60_000);
  assert.equal(codex.windows[0].id, "minutes_900");
});
test("Cursor uses explicit weekly reset", () => {
  const cursor = normalizeCurrent(
    "cursor",
    {
      planInfo: {
        includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
        includedUsageResetsAt: String(now + 1000),
      },
      periodUsage: {
        billingCycleEnd: String(now + 5000),
        planUsage: { totalPercentUsed: 10 },
      },
    },
    now,
  );
  assert.equal(cursor.windows[0].resetsAt, now + 1000);
});
test("explicit unsupported, no windows, malformed and auth failures have separate results", async () => {
  assert.equal(
    normalizeCurrent("claude", { supported: false }, now).status,
    "unsupported",
  );
  assert.equal(
    normalizeCurrent("claude", { five_hour: null, seven_day: null }, now)
      .reason,
    "no_windows",
  );
  assert.equal(
    (
      await fetchState(
        "claude",
        opts,
        async () => ({}),
        () => now,
      )
    ).reason,
    "invalid_data",
  );
  const failed = await fetchState(
    "claude",
    opts,
    async () => {
      throw new Error("401 token=private-marker");
    },
    () => now,
  );
  assert.equal(failed.reason, "authentication");
  assert.ok(!JSON.stringify(failed).includes("private-marker"));
});
test("concurrent current calls share fetches, partial failure is persisted without reviving logs", async (t) => {
  const store = fixture(t);
  let calls = 0;
  const fetchers = {
    claude: async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return weekly;
    },
    cursor: async () => {
      throw new Error("private failure");
    },
  };
  const results = await Promise.all([
    cachedCurrent(store, ["claude", "cursor"], opts, {
      fetchers,
      clock: () => now,
    }),
    cachedCurrent(store, ["claude"], opts, { fetchers, clock: () => now }),
  ]);
  assert.equal(calls, 1);
  assert.equal(results[0].providers.cursor.status, "error");
  assert.equal(results[0].providers.claude.status, "supported");
  store.transaction(() =>
    store.putState(
      "claude",
      unavailable(now + 1, "authentication", "error"),
      "api",
    ),
  );
  store.transaction(() =>
    store.putState(
      "claude",
      normalizeCurrent("claude", weekly, now + 2),
      "log",
    ),
  );
  assert.equal(
    store.response(["claude"], now + 2, 0).providers.claude.status,
    "error",
  );
  assert.equal(store.response(["claude"], now + 2, 0).observations.length, 1);
});
test("fencing rejects delayed old worker and abandoned lease recovers", (t) => {
  const store = fixture(t);
  const old = store.claim("claude", now, 0, 1000);
  const fresh = store.claim("claude", now + 1001, 0, 1000);
  assert.notEqual(old.token, fresh.token);
  assert.equal(
    store.finish(
      "claude",
      fresh.token,
      normalizeCurrent("claude", weekly, now + 1001),
      now + 1001,
    ),
    true,
  );
  assert.equal(
    store.finish(
      "claude",
      old.token,
      unavailable(now + 2000, "fetch_failed", "error"),
      now + 2000,
    ),
    false,
  );
  assert.equal(
    store.response(["claude"], now + 2000).providers.claude.status,
    "supported",
  );
});

test("different request timeouts do not steal leases, and a backwards clock can recover", async (t) => {
  const store = fixture(t);
  const first = store.claim("claude", now, 0, 70000);
  assert.deepEqual(store.claim("claude", now + 1000, 0, 34000), {});
  store.finish(
    "claude",
    first.token,
    normalizeCurrent("claude", weekly, now + 1000),
    now + 1000,
  );
  const result = await cachedCurrent(store, ["claude"], opts, {
    clock: () => now - 1000,
    fetchers: { claude: async () => weekly },
  });
  assert.equal(result.providers.claude.status, "supported");
  assert.equal(result.providers.claude.checkedAt, now - 1000);
  const backwards = store.claim("codex", now, 0, 70000);
  assert.ok(backwards.token);
  assert.ok(store.claim("codex", now - 1000, 0, 34000).token);
});
test("disappeared windows and stale state cannot return through history", (t) => {
  const store = fixture(t);
  const both = normalizeCurrent(
    "claude",
    { ...weekly, five_hour: { utilization: 30, resets_at: null } },
    now,
  );
  store.transaction(() => {
    store.insert(both.windows);
    store.putState("claude", both, "api");
  });
  const one = normalizeCurrent("claude", weekly, now + 1);
  store.transaction(() => {
    store.insert(one.windows);
    store.putState("claude", one, "api");
  });
  const response = store.response(["claude"], now + 2, 0);
  assert.deepEqual(response.providers.claude.activeWindows, ["seven_day"]);
  assert.equal(response.observations.length, 3);
  assert.equal(
    store.response(["claude"], now + 31 * 60_000).providers.claude.reason,
    "stale",
  );
});

test("separate CLI processes with different deadlines share one provider request", async (t) => {
  const store = fixture(t);
  const counter = path.join(path.dirname(store.file), "fetches.ndjson");
  const historyModule = new URL(
    "../home/dot_local/share/ai-usage/history.ts",
    import.meta.url,
  ).href;
  const currentModule = new URL(
    "../home/dot_local/share/ai-usage/history-command.ts",
    import.meta.url,
  ).href;
  const run = (timeout) =>
    new Promise((resolve, reject) => {
      const code = `import fs from 'node:fs'; import { HistoryStore } from ${JSON.stringify(historyModule)}; import { cachedCurrent } from ${JSON.stringify(currentModule)};
      const store=new HistoryStore(${JSON.stringify(store.file)});
      const result=await cachedCurrent(store,['claude'],{timeoutMs:${timeout},details:false,verbose:false},{fetchers:{claude:async()=>{fs.appendFileSync(${JSON.stringify(counter)},'fetch\\n');await new Promise(r=>setTimeout(r,150));return {seven_day:{utilization:12,resets_at:null}};}}});
      store.close();if(result.providers.claude.status!=='supported')process.exitCode=1;`;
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
  await Promise.all([run(20000), run(8000)]);
  assert.equal(fs.readFileSync(counter, "utf8"), "fetch\n");
});

test("history-backed summary CLI returns API usage without provenance annotations", (t) => {
  const store = fixture(t);
  const at = Date.now();
  const window = {
    usedPercent: 10,
    limited: false,
    resetsAt: new Date(at + 86400000).toISOString(),
  };
  const state = normalizeCurrent(
    "opencode-go",
    { fiveHour: window, weekly: window, monthly: window },
    at,
  );
  store.transaction(() => {
    store.insert(state.windows);
    store.putState("opencode-go", state, "api");
  });
  const cli = new URL(
    "../home/dot_local/share/ai-usage/main.ts",
    import.meta.url,
  ).pathname;
  const result = spawnSync(
    process.execPath,
    [cli, "current", "opencode-go", "--summary", "--db", store.file],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout).providers["opencode-go"];
  assert.equal("estimated" in summary, false);
  assert.equal(summary.fiveHour.usedPercent, 10);
  assert.equal("estimated" in toSummary(unavailable(now, "missing")), false);
});

test("legacy Go estimates are rejected and their cached state is refreshed", async (t) => {
  const oldWindow = { usedUsd: 1, limitUsd: 10, resetsAt: null };
  assert.throws(
    () =>
      normalizeCurrent(
        "opencode-go",
        {
          estimated: true,
          fiveHour: oldWindow,
          weekly: oldWindow,
          monthly: oldWindow,
        },
        now,
      ),
    /invalid_data/,
  );
  for (const succeeds of [false, true]) {
    const store = fixture(t);
    const window = {
      usedPercent: 12,
      limited: false,
      resetsAt: new Date(now + 86400000).toISOString(),
    };
    const data = { fiveHour: window, weekly: window, monthly: window };
    const old = normalizeCurrent("opencode-go", data, now);
    old.windows = old.windows.map((row) => ({ ...row, estimated: true }));
    store.transaction(() => {
      store.insert(old.windows);
      store.putState("opencode-go", old, "api");
    });
    let calls = 0;
    const result = await cachedCurrent(store, ["opencode-go"], opts, {
      clock: () => now,
      fetchers: {
        "opencode-go": async () => {
          calls++;
          if (!succeeds) throw new Error("offline");
          return data;
        },
      },
    });
    assert.equal(calls, 1);
    const actual = result.providers["opencode-go"];
    assert.equal(actual.status, succeeds ? "supported" : "error");
    assert.ok(actual.windows.every((row) => row.estimated === false));
    if (!succeeds) assert.deepEqual(actual.windows, []);
  }
});

test("Antigravity normalizes 5-hour and weekly buckets, keeping each maximum", () => {
  const fiveHourReset = new Date(now + 60_000).toISOString();
  const weeklyReset = new Date(now + 120_000).toISOString();
  const singleGroup = normalizeCurrent(
    "antigravity",
    {
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { window: "5h", remainingFraction: 0.25, resetTime: fiveHourReset },
            {
              window: "weekly",
              remainingFraction: 0.9,
              resetTime: weeklyReset,
            },
          ],
        },
      ],
    },
    now,
  );
  assert.equal(
    singleGroup.windows.find((row) => row.id === "five_hour").usedPercent,
    75,
  );
  assert.ok(
    Math.abs(
      singleGroup.windows.find((row) => row.id === "seven_day").usedPercent -
        10,
    ) < 1e-9,
  );
  assert.equal(singleGroup.windows[0].resetsAt, now + 60_000);
  assert.equal(singleGroup.windows[1].resetsAt, now + 120_000);

  const groups = [
    {
      displayName: "Gemini Models",
      buckets: [
        { window: "5h", remainingFraction: 0.8, resetTime: fiveHourReset },
        { window: "weekly", remainingFraction: 0.9, resetTime: weeklyReset },
      ],
    },
    {
      displayName: "Gemini Flash",
      buckets: [
        { window: "5h", remainingFraction: 0.1, resetTime: fiveHourReset },
      ],
    },
    // Not Gemini: its heavier use must not reach the maxima.
    {
      displayName: "Claude and GPT models",
      buckets: [
        { window: "5h", remainingFraction: 0, resetTime: fiveHourReset },
        { window: "weekly", remainingFraction: 0, resetTime: weeklyReset },
      ],
    },
  ];
  for (const ordered of [groups, [...groups].reverse()]) {
    const state = normalizeCurrent("antigravity", { groups: ordered }, now);
    const fiveHour = state.windows.find((row) => row.id === "five_hour");
    const weekly = state.windows.find((row) => row.id === "seven_day");
    assert.equal(fiveHour.usedPercent, 90);
    assert.equal(fiveHour.resetsAt, now + 60_000);
    assert.equal(fiveHour.durationMs, 5 * 60 * 60_000);
    assert.ok(Math.abs(weekly.usedPercent - 10) < 1e-9);
    assert.equal(weekly.resetsAt, now + 120_000);
    assert.equal(weekly.durationMs, 7 * 86_400_000);
  }
});

test("Antigravity exhausted, empty, unknown-window and malformed buckets stay distinct", () => {
  assert.equal(
    normalizeCurrent(
      "antigravity",
      {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [{ window: "5h", remainingFraction: 0 }],
          },
        ],
      },
      now,
    ).exhausted,
    true,
  );
  // A response without a Gemini group is unusable, not "no windows".
  for (const groups of [
    [],
    [
      {
        displayName: "Claude and GPT models",
        buckets: [{ window: "5h", remainingFraction: 0.5 }],
      },
    ],
  ])
    assert.throws(
      () => normalizeCurrent("antigravity", { groups }, now),
      /invalid_data/,
    );
  assert.deepEqual(
    normalizeCurrent(
      "antigravity",
      { groups: [{ displayName: "Gemini Models", buckets: [] }] },
      now,
    ),
    {
      checkedAt: now,
      status: "supported",
      reason: "no_windows",
      activeWindows: [],
      windows: [],
      exhausted: false,
      refused: false,
    },
  );
  assert.equal(
    normalizeCurrent(
      "antigravity",
      {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [{ window: "daily", remainingFraction: "x" }],
          },
        ],
      },
      now,
    ).reason,
    "no_windows",
  );
  assert.throws(
    () =>
      normalizeCurrent(
        "antigravity",
        {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                { window: "5h", remainingFraction: "x" },
                { window: "weekly", remainingFraction: 0.9 },
              ],
            },
          ],
        },
        now,
      ),
    /invalid_data/,
  );
  assert.throws(
    () =>
      normalizeCurrent(
        "antigravity",
        {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                { window: "5h", remainingFraction: 0.25, resetTime: "bad" },
              ],
            },
          ],
        },
        now,
      ),
    /invalid_data/,
  );
});

function deniedStoreCommand(command, code) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "usage-denied-")),
  );
  try {
    const module = new URL(
      "../home/dot_local/share/ai-usage/history-command.ts",
      import.meta.url,
    ).href;
    return spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { runHistoryCommand } from ${JSON.stringify(module)};
    await runHistoryCommand(${JSON.stringify(command)}, ["codex", "--summary", "--db", ${JSON.stringify(path.join(dir, "usage.db"))}], {
      createStore: () => { throw Object.assign(new Error("private path"), { code: ${JSON.stringify(code)} }); },
      fetchers: { codex: async () => ({ rateLimits: { primary: { usedPercent: 12, resetsAt: Math.floor(Date.now()/1000)+3600, windowDurationMins: 10080 } } }) },
    });
  `,
      ],
      { encoding: "utf8" },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("current summary fetches live usage when history storage permission is denied", () => {
  for (const code of ["EPERM", "EACCES", "EROFS"]) {
    const r = deniedStoreCommand("current", code);
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.providers.codex.weekly.usedPercent, 12);
    assert.match(r.stderr, /history_unavailable.*fetching without cache/);
    assert.doesNotMatch(r.stderr, /private path/);
  }
});

test("history and non-permission failures do not silently switch to live data", () => {
  for (const [command, code] of [
    ["history", "EPERM"],
    ["current", "EIO"],
  ]) {
    const r = deniedStoreCommand(command, code);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /history_failed/);
  }
});
