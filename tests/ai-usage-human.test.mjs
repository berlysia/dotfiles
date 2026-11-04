import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatHuman } from "../home/dot_local/share/ai-usage/human.ts";

const main = new URL(
  "../home/dot_local/share/ai-usage/main.ts",
  import.meta.url,
).pathname;
const window = (usedPercent, resetsAt = null) => ({ usedPercent, resetsAt });
const summary = (fiveHour, weekly, extra = {}) => ({
  fiveHour,
  weekly,
  exhausted: false,
  ...extra,
});
// Fixed zone-independent reset: the text is built from local time, so the test
// compares against the same local conversion.
const RESET = "2026-11-09T13:04:00.000Z";
const localReset = new Date(RESET)
  .toLocaleString("sv-SE")
  .slice(5, 16)
  .replace("-", "/");

test("uses a readable name and floors the percent", () => {
  const out = formatHuman([
    {
      provider: "codex",
      ok: true,
      data: {},
      summary: summary(window(99.96, RESET), window(2)),
    },
  ]);
  assert.equal(out, `Codex  5h 99% (${localReset})  week 2%\n`);
});

test("opencode-go is marked estimated and also shows the month", () => {
  const out = formatHuman([
    {
      provider: "opencode-go",
      ok: true,
      data: {
        estimated: true,
        monthly: { usedUsd: 15, limitUsd: 60, resetsAt: RESET },
      },
      summary: summary(window(1), window(2)),
    },
  ]);
  assert.equal(
    out,
    `OpenCode Go (estimated)  5h 1%  week 2%  month 25% (${localReset})\n`,
  );
});

test("server Go usage is not labelled estimated and includes the month", () => {
  assert.equal(
    formatHuman([
      {
        provider: "opencode-go",
        ok: true,
        data: {
          estimated: false,
          monthly: { usedPercent: 6, resetsAt: RESET },
        },
        summary: summary(window(0), window(12)),
      },
    ]),
    `OpenCode Go  5h 0%  week 12%  month 6% (${localReset})\n`,
  );
});

test("exhausted, windowless, unmetered and failed rows say so", () => {
  const out = formatHuman([
    {
      provider: "codex",
      ok: true,
      data: {},
      summary: summary(window(100), window(40), { exhausted: true }),
    },
    {
      provider: "cursor",
      ok: true,
      data: {},
      summary: summary(null, null),
    },
    {
      provider: "sarashina",
      ok: true,
      data: {},
      summary: summary(null, null, { unmetered: true }),
    },
    { provider: "claude", ok: false, error: "boom" },
  ]);
  assert.deepEqual(out.trimEnd().split("\n"), [
    "Codex      5h 100%  week 40%  exhausted",
    "Cursor     no usage data",
    "Sarashina  reachable, no usage API",
    "Claude     failed: boom",
  ]);
});

function runCli(args) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ai-usage-human-")));
  try {
    return spawnSync("bun", ["run", main, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("the default output is text and keeps the failure exit code", () => {
  const run = runCli(["opencode-go"]);
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^OpenCode Go {2}failed: /);
  assert.equal(run.stderr, "");
});

test("--json keeps the failure on stderr with exit code 1", () => {
  const run = runCli(["opencode-go", "--json"]);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^ai-usage: opencode-go: /);
});

test("the removed provider name is rejected", () => {
  const run = runCli(["zai", "--summary"]);
  assert.equal(run.status, 2);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr, "unknown argument: zai\n");
});

test("--json with several providers prints the envelope", () => {
  const run = runCli(["opencode-go", "sarashina", "--json"]);
  assert.equal(run.status, 1);
  assert.deepEqual(Object.keys(JSON.parse(run.stdout).providers), [
    "opencode-go",
    "sarashina",
  ]);
});

test("help does not list the removed provider", () => {
  const run = runCli(["--help"]);
  assert.equal(run.status, 0);
  assert.doesNotMatch(run.stdout, /zai|z\.ai/i);
});

test("the removed names exit with 2", () => {
  for (const args of [["opencode"], ["--human"]]) {
    const run = runCli(args);
    assert.equal(run.status, 2, args.join(" "));
    assert.match(run.stderr, /unknown argument/);
  }
});
