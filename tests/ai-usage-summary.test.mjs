import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  summarizeClaude,
  summarizeCodex,
  summarizeCursor,
  summarizeSarashina,
  summarizeAntigravity,
} from "../home/dot_local/share/ai-usage/summary.ts";

const main = new URL(
  "../home/dot_local/share/ai-usage/main.ts",
  import.meta.url,
).pathname;

test("claude: utilization and resets_at map to both windows", () => {
  const summary = summarizeClaude({
    five_hour: { utilization: 12, resets_at: "2026-10-27T20:00:00+00:00" },
    seven_day: { utilization: 96, resets_at: "2026-10-29T00:00:00+00:00" },
  });
  assert.deepEqual(summary, {
    fiveHour: { usedPercent: 12, resetsAt: "2026-10-27T20:00:00.000Z" },
    weekly: { usedPercent: 96, resetsAt: "2026-10-29T00:00:00.000Z" },
    exhausted: false,
  });
});

test("codex: windows are matched by duration, not slot order", () => {
  const summary = summarizeCodex({
    ordinaryUsageAllowed: true,
    rateLimits: {
      primary: {
        usedPercent: 16,
        windowDurationMins: 10080,
        resetsAt: 1793705131,
      },
      secondary: {
        usedPercent: 40,
        windowDurationMins: 300,
        resetsAt: 1793118331,
      },
    },
  });
  assert.equal(summary.fiveHour?.usedPercent, 40);
  assert.equal(summary.weekly?.usedPercent, 16);
  assert.equal(
    summary.fiveHour?.resetsAt,
    new Date(1793118331 * 1000).toISOString(),
  );
  assert.equal(summary.exhausted, false);
});

test("codex: 100% in the 5-hour window -> exhausted", () => {
  const summary = summarizeCodex({
    rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 } },
  });
  assert.equal(summary.exhausted, true);
  assert.equal(summary.weekly, null);
  assert.equal(summary.fiveHour?.resetsAt, null);
});

test("codex: ordinaryUsageAllowed false -> exhausted even below 100%", () => {
  const summary = summarizeCodex({
    ordinaryUsageAllowed: false,
    rateLimits: { primary: { usedPercent: 50, windowDurationMins: 300 } },
  });
  assert.equal(summary.exhausted, true);
});

test("cursor: no 5-hour or weekly windows", () => {
  assert.deepEqual(summarizeCursor({}), {
    fiveHour: null,
    weekly: null,
    exhausted: false,
  });
});

test("entrypoint: --summary is accepted and documented", () => {
  const help = spawnSync(process.execPath, [main, "--summary", "--help"], {
    encoding: "utf8",
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--summary/);
  assert.match(help.stdout, /--json/);
  assert.doesNotMatch(help.stdout, /--human/);

  const bad = spawnSync(process.execPath, [main, "--summary", "nope"], {
    encoding: "utf8",
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown argument: nope/);
});

const cursorData = (
  used = 15.276,
  end = "1793682092690",
  period = "INCLUDED_USAGE_PERIOD_WEEKLY",
) => ({
  planInfo: { includedUsagePeriod: period },
  periodUsage: { billingCycleEnd: end, planUsage: { totalPercentUsed: used } },
});
test("cursor: weekly included usage", () => {
  assert.deepEqual(summarizeCursor(cursorData()), {
    fiveHour: null,
    weekly: { usedPercent: 15.276, resetsAt: "2026-11-03T05:01:32.690Z" },
    exhausted: false,
  });
  assert.equal(summarizeCursor(cursorData(100)).exhausted, true);
});
test("cursor: monthly and nonnumeric usage have no weekly window", () => {
  for (const data of [
    cursorData(15, undefined, "INCLUDED_USAGE_PERIOD_MONTHLY"),
    cursorData("15"),
    { planInfo: cursorData().planInfo, periodUsage: { planUsage: {} } },
    cursorData(Infinity),
  ]) {
    assert.equal(summarizeCursor(data).weekly, null);
  }
});
test("cursor: missing or invalid reset preserves weekly usage", () => {
  for (const end of [null, "abc", "1e999", "1e21"]) {
    const data = cursorData();
    if (end === null) delete data.periodUsage.billingCycleEnd;
    else data.periodUsage.billingCycleEnd = end;
    assert.deepEqual(summarizeCursor(data).weekly, {
      usedPercent: 15.276,
      resetsAt: null,
    });
  }
});

test("window length constants are exported for delegation route", async () => {
  const mod = await import("../home/dot_local/share/ai-usage/summary.ts");
  assert.equal(mod.FIVE_HOUR_MINS, 300);
  assert.equal(mod.WEEK_MINS, 10_080);
});

test("antigravity: shared quota buckets map to five-hour and weekly summary", () => {
  const fiveHourReset = "2026-11-09T13:04:00.000Z";
  const weeklyReset = "2026-11-16T13:04:00.000Z";
  const summary = summarizeAntigravity({
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { window: "5h", remainingFraction: 0.25, resetTime: fiveHourReset },
          { window: "weekly", remainingFraction: 0.9, resetTime: weeklyReset },
        ],
      },
    ],
  });
  assert.equal(summary.fiveHour.usedPercent, 75);
  assert.equal(summary.fiveHour.resetsAt, fiveHourReset);
  assert.ok(Math.abs(summary.weekly.usedPercent - 10) < 1e-9);
  assert.equal(summary.weekly.resetsAt, weeklyReset);
  assert.equal(summary.exhausted, false);
});

test("antigravity: group maxima, exhausted and invalid values follow summary rules", () => {
  const groups = [
    {
      displayName: "Gemini Models",
      buckets: [{ window: "5h", remainingFraction: 0.8 }],
    },
    {
      displayName: "Gemini Flash",
      buckets: [{ window: "5h", remainingFraction: 0.1 }],
    },
  ];
  // A busier non-Gemini group does not count.
  const claude = {
    displayName: "Claude and GPT models",
    buckets: [{ window: "5h", remainingFraction: 0 }],
  };
  assert.deepEqual(summarizeAntigravity({ groups: [claude] }), {
    fiveHour: null,
    weekly: null,
    exhausted: false,
  });
  assert.equal(
    summarizeAntigravity({ groups: [...groups, claude] }).fiveHour.usedPercent,
    90,
  );
  assert.equal(summarizeAntigravity({ groups }).fiveHour.usedPercent, 90);
  assert.equal(
    summarizeAntigravity({ groups: [...groups].reverse() }).fiveHour
      .usedPercent,
    90,
  );
  assert.equal(
    summarizeAntigravity({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [{ window: "5h", remainingFraction: 0 }],
        },
      ],
    }).exhausted,
    true,
  );
  assert.deepEqual(summarizeAntigravity({ groups: [] }), {
    fiveHour: null,
    weekly: null,
    exhausted: false,
  });
  const invalidSummary = summarizeAntigravity({
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { window: "5h", remainingFraction: "x" },
          { window: "weekly", remainingFraction: 0.9, resetTime: "bad" },
          { window: "daily", remainingFraction: "x" },
        ],
      },
    ],
  });
  assert.equal(invalidSummary.fiveHour, null);
  assert.ok(Math.abs(invalidSummary.weekly.usedPercent - 10) < 1e-9);
  assert.equal(invalidSummary.weekly.resetsAt, null);
  assert.equal(invalidSummary.exhausted, false);
  for (const payload of [null, {}, { groups: [null, { buckets: {} }] }])
    assert.doesNotThrow(() => summarizeAntigravity(payload));
});

test("sarashina: each payload maps to its row (no windows ever)", () => {
  const none = { fiveHour: null, weekly: null };
  assert.deepEqual(summarizeSarashina({ configured: false }), {
    ...none,
    exhausted: false,
  });
  assert.deepEqual(
    summarizeSarashina({ configured: true, status: 200, hasModel: true }),
    { ...none, exhausted: false, unmetered: true },
  );
  assert.deepEqual(
    summarizeSarashina({ configured: true, status: 200, hasModel: false }),
    { ...none, exhausted: false },
  );
  assert.deepEqual(
    summarizeSarashina({ configured: true, status: 429, retryAfter: 12 }),
    { ...none, exhausted: true, unmetered: true },
  );
  assert.deepEqual(summarizeSarashina({}), { ...none, exhausted: false });
});

test("5h absence survives summary, parsing and pace without masking errors", async () => {
  const { parseUsageSummary, paceProvider } =
    await import("../home/dot_local/share/delegation/pace.ts");
  const now = new Date("2026-11-10T00:00:00Z");
  const mins = { fiveHourMins: 300, weekMins: 10080 };
  const weekly = { utilization: 53, resets_at: "2026-11-11T00:00:00Z" };
  const pace = (entry) =>
    paceProvider(
      parseUsageSummary({ providers: { claude: { ok: true, ...entry } } })
        .claude,
      now,
      mins,
    );
  for (const raw of [
    { seven_day: weekly },
    { five_hour: null, seven_day: weekly },
  ]) {
    const summary = summarizeClaude(raw);
    assert.equal(summary.fiveHourStatus, "absent");
    assert.equal(pace(summary).fiveHour, "absent");
  }
  const full = summarizeClaude({
    five_hour: null,
    seven_day: { ...weekly, utilization: 100 },
  });
  assert.equal(pace(full).fiveHour, "absent");
  assert.equal(pace(full).weekly, "exhausted");
  for (const raw of [
    { five_hour: {}, seven_day: weekly },
    { five_hour: { utilization: "bad" }, seven_day: weekly },
  ]) {
    const summary = summarizeClaude(raw);
    assert.equal(summary.fiveHourStatus, "unknown");
    assert.equal(pace(summary).fiveHour, "unknown");
  }
  assert.equal(
    pace({
      fiveHour: null,
      weekly: { usedPercent: 53, resetsAt: weekly.resets_at },
    }).fiveHour,
    "absent",
  );
  assert.equal(
    pace({
      fiveHour: {},
      weekly: { usedPercent: 53, resetsAt: weekly.resets_at },
    }).fiveHour,
    "unknown",
  );
  assert.equal(
    pace({
      fiveHour: null,
      fiveHourStatus: "unknown",
      weekly: { usedPercent: 53, resetsAt: weekly.resets_at },
    }).fiveHour,
    "unknown",
  );
  assert.equal(
    pace({
      fiveHour: { usedPercent: 20, resetsAt: "2026-11-10T02:00:00Z" },
      fiveHourStatus: "absent",
      weekly: null,
    }).fiveHour,
    "under",
  );
  assert.equal(
    pace({
      fiveHour: null,
      fiveHourStatus: "absent",
      weekly: { usedPercent: 53, resetsAt: weekly.resets_at },
      exhausted: true,
    }).fiveHour,
    "exhausted",
  );
  assert.equal(pace({ fiveHour: null, weekly: null }).fiveHour, "unknown");
  assert.equal(
    paceProvider(
      parseUsageSummary({
        providers: { claude: { ok: false, fiveHourStatus: "absent" } },
      }).claude,
      now,
      mins,
    ).fiveHour,
    "unknown",
  );
});

test("codex: weekly-only slots distinguish absent and malformed 5h", () => {
  const week = {
    windowDurationMins: 10080,
    usedPercent: 53,
    resetsAt: 1794355200,
  };
  for (const limits of [
    { primary: week, secondary: null },
    { primary: null, secondary: week },
    { primary: week },
  ]) {
    assert.equal(
      summarizeCodex({ rateLimits: limits }).fiveHourStatus,
      "absent",
    );
  }
  for (const slot of [
    { windowDurationMins: 300, usedPercent: "bad" },
    {},
    "bad",
  ]) {
    assert.equal(
      summarizeCodex({ rateLimits: { primary: week, secondary: slot } })
        .fiveHourStatus,
      "unknown",
    );
  }
});
