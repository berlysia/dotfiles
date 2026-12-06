import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cycleBounds,
  runCredits,
} from "../home/dot_local/share/ai-usage/credits.ts";

const KEY = "sk-ant-admin-fixture-secret";
const OKEY = "sk-admin-openai-fixture-secret";
// 2026-12-03 12:00 local time: the tests build dates in local time, as the CLI does.
const NOW = new Date(2026, 11, 3, 12, 0).getTime();

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function harness({ config, env = {}, keychain = {}, routes }) {
  const out = [];
  const err = [];
  const calls = [];
  const deps = {
    now: () => NOW,
    env,
    readConfig: () => config,
    readKeychain: (service) => keychain[service],
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      const route = routes?.[url.hostname];
      if (!route) throw new Error(`unexpected ${url}`);
      return route(url, init, calls.length);
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
  return {
    deps,
    calls,
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

const claudeConfig = { claude: { grantUsd: 200, cycleDay: 21 } };

test("推定残量を付与額と支出から出す", async () => {
  const h = harness({
    config: claudeConfig,
    env: { ANTHROPIC_ADMIN_KEY: KEY },
    routes: {
      "api.anthropic.com": () =>
        json({
          data: [
            { cost: { amount: "1680.000000", currency: "USD" } },
            { cost: { amount: "2000.000000", currency: "USD" } },
          ],
          has_more: false,
          next_page: null,
          data_refreshed_at: "2026-12-03T01:00:00Z",
        }),
    },
  });
  const code = await runCredits(["claude", "--json"], h.deps);
  assert.equal(code, 0);
  const body = JSON.parse(h.out());
  const claude = body.providers.claude;
  assert.equal(claude.ok, true);
  assert.equal(claude.grantUsd, 200);
  assert.equal(claude.spentUsd, 36.8);
  assert.equal(claude.remainingUsd, 163.2);
  assert.equal(claude.estimated, true);
  assert.equal(claude.dataAsOf, "2026-12-03T01:00:00.000Z");
  assert.equal(claude.cycleStart, new Date(2026, 10, 21).toISOString());
  assert.equal(claude.resetsAt, new Date(2026, 11, 21).toISOString());
  const { url, init } = h.calls[0];
  assert.equal(url.pathname, "/v1/organizations/analytics/cost");
  assert.equal(url.searchParams.get("time_bucket_width"), "1d");
  assert.equal(init.headers["x-api-key"], KEY);
  assert.match(init.headers["anthropic-beta"], /analytics-usage-cost/);
});

test("text output shows remaining, grant, spend, reset and data time", async () => {
  const h = harness({
    config: claudeConfig,
    env: { ANTHROPIC_ADMIN_KEY: KEY },
    routes: {
      "api.anthropic.com": () =>
        json({
          data: [{ cost: { amount: "3680", currency: "USD" } }],
          has_more: false,
        }),
    },
  });
  const code = await runCredits(["claude"], h.deps);
  assert.equal(code, 0);
  assert.match(
    h.out(),
    /^Claude API {2}[█▏▎▍▌▋▊▉░┃]{20} {2}used {2}18% {2}time {1,3}\d+% {2}\$163\.20 left of \$200 \(est\.\) {2}spent \$36\.80 {2}resets 12\/21 {2}data 12\/03 12:00\n$/,
  );
});

test("支出が付与額を超えたら 0", async () => {
  const h = harness({
    config: { openai: { grantUsd: 100, cycleDay: 3 } },
    env: { OPENAI_ADMIN_KEY: OKEY },
    routes: {
      "api.openai.com": () =>
        json({
          data: [{ results: [{ amount: { value: 120, currency: "usd" } }] }],
          has_more: false,
          next_page: null,
        }),
    },
  });
  const code = await runCredits(["openai", "--json"], h.deps);
  assert.equal(code, 0);
  const openai = JSON.parse(h.out()).providers.openai;
  assert.equal(openai.spentUsd, 120);
  assert.equal(openai.remainingUsd, 0);
  const { url, init } = h.calls[0];
  assert.equal(url.pathname, "/v1/organization/costs");
  assert.equal(url.searchParams.get("bucket_width"), "1d");
  assert.equal(init.headers.authorization, `Bearer ${OKEY}`);
});

test("cycleDay の境界と月末の丸め", () => {
  const local = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
  const iso = (b) => [
    new Date(b.start).toISOString(),
    new Date(b.end).toISOString(),
  ];
  assert.deepEqual(iso(cycleBounds(local(2026, 12, 2), 15)), [
    new Date(2026, 10, 15).toISOString(),
    new Date(2026, 11, 15).toISOString(),
  ]);
  assert.deepEqual(iso(cycleBounds(local(2026, 12, 15, 0), 15)), [
    new Date(2026, 11, 15).toISOString(),
    new Date(2027, 0, 15).toISOString(),
  ]);
  // 31 is rounded to the last day of shorter months.
  assert.deepEqual(iso(cycleBounds(local(2027, 2, 28), 31)), [
    new Date(2027, 1, 28).toISOString(),
    new Date(2027, 2, 31).toISOString(),
  ]);
  assert.deepEqual(iso(cycleBounds(local(2027, 2, 27), 31)), [
    new Date(2027, 0, 31).toISOString(),
    new Date(2027, 1, 28).toISOString(),
  ]);
  // January cycle starting in the previous year.
  assert.deepEqual(iso(cycleBounds(local(2027, 1, 2), 3)), [
    new Date(2026, 11, 3).toISOString(),
    new Date(2027, 0, 3).toISOString(),
  ]);
});

test("ページを辿って合計する", async () => {
  const h = harness({
    config: { openai: { grantUsd: 100, cycleDay: 3 } },
    env: { OPENAI_ADMIN_KEY: OKEY },
    routes: {
      "api.openai.com": (url) =>
        url.searchParams.get("page") === "p2"
          ? json({
              data: [
                { results: [{ amount: { value: 2.5, currency: "usd" } }] },
              ],
              has_more: false,
              next_page: null,
            })
          : json({
              data: [
                {
                  results: [
                    { amount: { value: 1, currency: "usd" } },
                    { amount: { value: 0.25, currency: "usd" } },
                  ],
                },
              ],
              has_more: true,
              next_page: "p2",
            }),
    },
  });
  assert.equal(await runCredits(["openai", "--json"], h.deps), 0);
  assert.equal(JSON.parse(h.out()).providers.openai.spentUsd, 3.75);
  assert.equal(h.calls.length, 2);
});

test("a cycle longer than 31 days is fetched in chunks", async () => {
  const h = harness({
    config: { claude: { grantUsd: 200, cycleDay: 1 } },
    env: { ANTHROPIC_ADMIN_KEY: KEY },
    routes: {
      "api.anthropic.com": () =>
        json({
          data: [{ cost: { amount: "100", currency: "USD" } }],
          has_more: false,
        }),
    },
  });
  h.deps.now = () => new Date(2027, 0, 31, 23, 0).getTime();
  assert.equal(await runCredits(["claude", "--json"], h.deps), 0);
  // The request range is widened to whole UTC days, so a 31-day local cycle
  // can span 32 UTC days; every request must stay within 31 days.
  for (const { url } of h.calls) {
    const span =
      Date.parse(url.searchParams.get("ending_at")) -
      Date.parse(url.searchParams.get("starting_at"));
    assert.ok(span <= 31 * 86_400_000, `span ${span}`);
    assert.ok(span > 0);
  }
  assert.equal(
    JSON.parse(h.out()).providers.claude.spentUsd,
    h.calls.length * 1,
  );
});

test("未設定は not configured で終了コード 0", async () => {
  const h = harness({ config: undefined });
  assert.equal(await runCredits([], h.deps), 0);
  assert.equal(
    h.out(),
    "Claude API  not configured\nOpenAI API  not configured\n",
  );
  assert.equal(h.calls.length, 0);
});

test("キーが無ければエラーで終了コード 1", async () => {
  const h = harness({
    config: { claude: { grantUsd: 200, cycleDay: 21 } },
  });
  assert.equal(await runCredits(["claude"], h.deps), 1);
  assert.match(
    h.out(),
    /^Claude API {2}error: no admin key \(set ANTHROPIC_ADMIN_KEY/,
  );
  assert.equal(h.calls.length, 0);
});

test("the key is read from the Keychain when the environment has none", async () => {
  const h = harness({
    config: claudeConfig,
    keychain: { "ai-usage-anthropic-admin": KEY },
    routes: {
      "api.anthropic.com": () => json({ data: [], has_more: false }),
    },
  });
  assert.equal(await runCredits(["claude", "--json"], h.deps), 0);
  assert.equal(h.calls[0].init.headers["x-api-key"], KEY);
});

test("HTTP エラーは provider 行のエラーになる", async () => {
  const h = harness({
    config: { ...claudeConfig, openai: { grantUsd: 100, cycleDay: 3 } },
    env: { ANTHROPIC_ADMIN_KEY: KEY, OPENAI_ADMIN_KEY: OKEY },
    routes: {
      "api.anthropic.com": () =>
        json({ error: { message: `bad key ${KEY}` } }, 401),
      "api.openai.com": () =>
        json({
          data: [{ results: [{ amount: { value: 10, currency: "usd" } }] }],
          has_more: false,
        }),
    },
  });
  assert.equal(await runCredits([], h.deps), 1);
  const text = h.out();
  assert.match(text, /^Claude API {2}error: HTTP 401: /m);
  assert.match(
    text,
    /^OpenAI API {2}\S{20} {2}used {2}10% .* \$90\.00 left of \$100 \(est\.\)/m,
  );
  assert.ok(!text.includes(KEY), "key must not appear in text output");
});

test("the key never appears in JSON output", async () => {
  const h = harness({
    config: claudeConfig,
    env: { ANTHROPIC_ADMIN_KEY: KEY },
    routes: {
      "api.anthropic.com": () => json({ error: `echo ${KEY}` }, 403),
    },
  });
  assert.equal(await runCredits(["--json"], h.deps), 1);
  assert.ok(!h.out().includes(KEY));
  assert.ok(!h.err().includes(KEY));
  assert.equal(JSON.parse(h.out()).providers.claude.ok, false);
});

test("invalid config values are reported, not guessed", async () => {
  const h = harness({ config: { claude: { grantUsd: -1, cycleDay: 40 } } });
  assert.equal(await runCredits(["claude"], h.deps), 1);
  assert.match(h.out(), /^Claude API {2}error: invalid config/);
});

test("unknown arguments exit 2", async () => {
  const h = harness({ config: undefined });
  assert.equal(await runCredits(["gemini"], h.deps), 2);
  assert.match(h.err(), /unknown argument: gemini/);
});
