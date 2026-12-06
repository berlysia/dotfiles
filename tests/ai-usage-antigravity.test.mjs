import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { HistoryStore } from "../home/dot_local/share/ai-usage/history.ts";
import { compactUsage } from "./lib/ai-usage-text.mjs";

const main = new URL(
  "../home/dot_local/share/ai-usage/main.ts",
  import.meta.url,
).pathname;
const stub = new URL("./fixtures/ai-usage-agy-stub.mjs", import.meta.url)
  .pathname;

const FAILURE = "Antigravity usage failed: agy did not return usage";
const SECRET = "agy-body-secret";
const EPOCH = "1970-01-01T00:00:00Z";

// Captured from agy 1.5.21 `agy -p /usage --output-format json`. Kept verbatim
// so a hand-made stub cannot drift from what agy really prints.
const REAL_AGY_OUTPUT =
  '{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t57%\\t2099-12-08T06:03:55Z\\nGemini Models\\tFive Hour Limit Remaining\\t35%\\t2099-12-02T05:49:42Z\\nClaude and GPT models\\tWeekly Limit Remaining\\t100%\\t1970-01-01T00:00:00Z\\nClaude and GPT models\\tFive Hour Limit Remaining\\t100%\\t1970-01-01T00:00:00Z\\n","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit and a 5-hour limit.","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini 4 Neon, Gemini 4 Carbon","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit.","window":"weekly","remaining_fraction":0.569026529788971,"reset_time":"2099-12-08T06:03:55Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","description":"You have used some of your 5-hour limit.","window":"5h","remaining_fraction":0.3457193374633789,"reset_time":"2099-12-02T05:49:42Z"}]},{"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5, Claude Sonnet 5.5","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}\n';

const bucket = (window, remaining, reset = EPOCH) => ({
  id: `b-${window}`,
  name: window,
  window,
  remaining_fraction: remaining,
  reset_time: reset,
});
const group = (name, buckets) => ({ name, description: "", buckets });
const usage = (groups, overrides = {}) => ({
  conversation_id: "",
  status: "SUCCESS",
  response: SECRET,
  command: { name: "usage", data: { description: "", groups } },
  ...overrides,
});

const GEMINI_5H_RESET = "2099-12-02T05:49:42Z";
const GEMINI_WEEK_RESET = "2099-12-08T06:03:55Z";
const standard = usage([
  group("Gemini Models", [
    bucket("weekly", 0.569026529788971, GEMINI_WEEK_RESET),
    bucket("5h", 0.3457193374633789, GEMINI_5H_RESET),
  ]),
  group("Claude and GPT models", [bucket("weekly", 1), bucket("5h", 1)]),
]);

function localTime(iso) {
  const date = new Date(iso);
  const two = (value) => String(value).padStart(2, "0");
  return `${two(date.getMonth() + 1)}/${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * A sandboxed run of the real CLI against the agy stub. HOME, XDG, TMPDIR and
 * AI_USAGE_DB point into a temporary directory, so neither the real agy nor
 * the real usage database can be reached.
 */
function makeBox(t, config) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-usage-test-")));
  const box = {
    root,
    dbPath: join(root, "state", "usage.db"),
    tmp: join(root, "tmp"),
    logFile: join(root, "stub.log"),
    pidFile: join(root, "grandchild.pid"),
  };
  mkdirSync(box.tmp);
  writeFileSync(box.logFile, "");
  // The CLI only launches agy once agy has a sign-in token on disk.
  box.tokenFile = join(
    root,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  mkdirSync(dirname(box.tokenFile), { recursive: true });
  writeFileSync(box.tokenFile, "{}");
  const configFile = join(root, "stub.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      log: box.logFile,
      grandchildPidFile: box.pidFile,
      ...config,
    }),
  );
  // agy's own arguments follow the config path the stub expects first.
  const wrapper = join(root, "agy");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${stub}" "${configFile}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  box.agy = wrapper;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  box.calls = () =>
    readFileSync(box.logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  box.run = (args, extraEnv = {}) =>
    run(box, args, {
      HOME: root,
      AI_USAGE_DB: box.dbPath,
      XDG_STATE_HOME: join(root, "xdg-state"),
      XDG_CONFIG_HOME: join(root, "xdg-config"),
      TMPDIR: box.tmp,
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      AI_USAGE_AGY: wrapper,
      AI_USAGE_SECRET_PROBE: "must-not-reach-agy",
      ...extraEnv,
    });
  return box;
}

function run(box, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [main, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const started = performance.now();
    const guard = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("CLI did not finish within 15 s"));
    }, 15_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => {
      clearTimeout(guard);
      resolve({
        status,
        stdout,
        stderr,
        elapsedMs: performance.now() - started,
      });
    });
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function assertGone(pid) {
  for (let i = 0; i < 20 && alive(pid); i++)
    await new Promise((done) => setTimeout(done, 50));
  assert.equal(alive(pid), false, `process ${pid} is still running`);
}

function assertFixedFailure(result) {
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stdout.includes(`failed: ${FAILURE}`),
    `stdout: ${result.stdout}`,
  );
  assert.ok(!result.stdout.includes(SECRET), "agy output leaked to stdout");
  assert.ok(!result.stderr.includes(SECRET), "agy output leaked to stderr");
}

const summaryOf = async (box, extra = []) => {
  const result = await box.run(["antigravity", "--summary", ...extra]);
  return { result, entry: JSON.parse(result.stdout).providers.antigravity };
};

describe("antigravity via agy /usage", { concurrency: true }, () => {
  it("shows Gemini 5h and week in text and leaves the idle Claude and GPT group out", async (t) => {
    const box = makeBox(t, { payload: standard });
    const result = await box.run(["antigravity"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      compactUsage(result.stdout),
      `Antigravity  Gemini 5h 65% (${localTime(GEMINI_5H_RESET)})  Gemini week 43% (${localTime(GEMINI_WEEK_RESET)})\n`,
    );
  });

  it("reports Gemini values in --summary and in current", async (t) => {
    const box = makeBox(t, { payload: standard });
    const { result, entry } = await summaryOf(box);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(entry.ok, true);
    assert.ok(Math.abs(entry.fiveHour.usedPercent - 65.42806625366211) < 1e-6);
    assert.equal(entry.fiveHour.resetsAt, "2099-12-02T05:49:42.000Z");
    assert.ok(Math.abs(entry.weekly.usedPercent - 43.0973470211029) < 1e-6);
    assert.equal(entry.weekly.resetsAt, "2099-12-08T06:03:55.000Z");
    assert.equal(entry.exhausted, false);

    const current = await box.run(["current", "antigravity"]);
    assert.equal(current.status, 0, current.stderr);
    const state = JSON.parse(current.stdout).providers.antigravity;
    const byId = Object.fromEntries(state.windows.map((w) => [w.id, w]));
    assert.ok(Math.abs(byId.five_hour.usedPercent - 65.42806625366211) < 1e-6);
    assert.ok(Math.abs(byId.seven_day.usedPercent - 43.0973470211029) < 1e-6);
  });

  it("parses the real agy 1.5.21 output unchanged", async (t) => {
    const box = makeBox(t, { raw: REAL_AGY_OUTPUT });
    const result = await box.run(["antigravity"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      compactUsage(result.stdout),
      /Gemini 5h 65% \(.*\)  Gemini week 43% \(.*\)\n$/,
    );
    assert.doesNotMatch(result.stdout, /Claude/);
  });

  it("uses the Gemini group for summary even when Claude and GPT is busier, and lists it after", async (t) => {
    const busy = usage([
      group("Claude and GPT models", [bucket("5h", 0.2, GEMINI_5H_RESET)]),
      group("Gemini Models", [bucket("5h", 0.9, GEMINI_5H_RESET)]),
    ]);
    const box = makeBox(t, { payload: busy });
    const { entry } = await summaryOf(box);
    assert.ok(Math.abs(entry.fiveHour.usedPercent - 10) < 1e-9);
    const text = await box.run(["antigravity"]);
    assert.equal(
      compactUsage(text.stdout),
      `Antigravity  Gemini 5h 10% (${localTime(GEMINI_5H_RESET)})  Claude and GPT 5h 80% (${localTime(GEMINI_5H_RESET)})\n`,
    );
  });

  it("shows only the Claude and GPT windows that are in use", async (t) => {
    const box = makeBox(t, {
      payload: usage([
        group("Gemini Models", [bucket("5h", 0.5)]),
        group("Claude and GPT models", [
          bucket("5h", 0.2),
          bucket("weekly", 1),
        ]),
      ]),
    });
    const result = await box.run(["antigravity"]);
    assert.equal(
      compactUsage(result.stdout),
      "Antigravity  Gemini 5h 50%  Claude and GPT 5h 80%\n",
    );
  });

  it("fails a response that has only the Claude and GPT group", async (t) => {
    const box = makeBox(t, {
      payload: usage([
        group("Claude and GPT models", [
          bucket("5h", 0.5),
          bucket("weekly", 0.5),
        ]),
      ]),
    });
    const { result, entry } = await summaryOf(box);
    assert.equal(result.status, 1);
    assert.equal(entry.ok, false);
    assert.match(result.stderr, /ai-usage: antigravity: /);
    const current = await box.run(["current", "antigravity"]);
    assert.equal(current.status, 1);
    const state = JSON.parse(current.stdout).providers.antigravity;
    assert.equal(state.status, "error");
    assert.equal(state.reason, "invalid_data");
  });

  it("keeps a missing Gemini window null instead of 0%", async (t) => {
    const box = makeBox(t, {
      payload: usage([
        group("Gemini Models", [
          bucket("weekly", 0.569026529788971, GEMINI_WEEK_RESET),
        ]),
      ]),
    });
    const text = await box.run(["antigravity"]);
    assert.equal(text.status, 0, text.stderr);
    assert.equal(
      compactUsage(text.stdout),
      `Antigravity  Gemini week 43% (${localTime(GEMINI_WEEK_RESET)})\n`,
    );
    const { entry } = await summaryOf(box);
    assert.equal(entry.ok, true);
    assert.equal(entry.fiveHour, null);
    assert.ok(Math.abs(entry.weekly.usedPercent - 43.0973470211029) < 1e-6);
  });

  it("takes the highest usage per window across several Gemini groups", async (t) => {
    const box = makeBox(t, {
      payload: usage([
        group("Gemini Models", [bucket("5h", 0.5), bucket("weekly", 0.9)]),
        group("gemini flash", [bucket("5h", 0.2)]),
      ]),
    });
    const { entry } = await summaryOf(box);
    assert.ok(Math.abs(entry.fiveHour.usedPercent - 80) < 1e-9);
    assert.ok(Math.abs(entry.weekly.usedPercent - 10) < 1e-9);
  });

  it("treats an unused Gemini group (remaining 1, reset epoch 0) as 0% without a reset time", async (t) => {
    const box = makeBox(t, {
      payload: usage([
        group("Gemini Models", [bucket("5h", 1), bucket("weekly", 1)]),
      ]),
    });
    const result = await box.run(["antigravity"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      compactUsage(result.stdout),
      "Antigravity  Gemini 5h 0%  Gemini week 0%\n",
    );
    const { entry } = await summaryOf(box);
    assert.equal(entry.fiveHour.resetsAt, null);
  });

  it("passes the print arguments, a closed stdin, a fixed cwd and a minimal environment to agy", async (t) => {
    const box = makeBox(t, { payload: standard });
    const result = await box.run(["antigravity"]);
    assert.equal(result.status, 0, result.stderr);
    const [call, ...rest] = box.calls();
    assert.equal(rest.length, 0);
    assert.deepEqual(call.args, [
      "-p",
      "/usage",
      "--output-format",
      "json",
      "--print-timeout",
      "19s",
    ]);
    assert.equal(call.stdin, "");
    assert.equal(call.cwd, box.tmp);
    const allowed =
      /^(PATH|HOME|LANG|LC_[A-Z_]+|XDG_[A-Z_]+|DBUS_SESSION_BUS_ADDRESS|PWD|OLDPWD|SHLVL|_)$/;
    for (const name of call.envNames)
      assert.match(name, allowed, `unexpected variable ${name}`);
    assert.ok(call.envNames.includes("HOME"));

    const short = makeBox(t, { payload: standard });
    await short.run(["antigravity", "--timeout", "1"]);
    assert.equal(short.calls()[0].args.at(-1), "1s");
  });

  it("does not call agy and fails with a fixed message for --auth-file", async (t) => {
    const box = makeBox(t, { payload: standard });
    const result = await box.run(["antigravity", "--auth-file", "/x"]);
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /failed: --auth-file is not supported for antigravity/,
    );
    assert.equal(box.calls().length, 0);
  });

  for (const [name, config] of [
    ["a non-zero exit", { raw: SECRET, stderr: SECRET, code: 3 }],
    ["invalid JSON", { raw: `${SECRET} {not json` }],
    ["status ERROR", { payload: { ...standard, status: "ERROR" } }],
    [
      "another command name",
      { payload: { ...standard, command: { name: "help", data: {} } } },
    ],
    [
      "a remaining_fraction above 1",
      {
        payload: usage([group("Gemini Models", [bucket("5h", 1.5)])]),
      },
    ],
    [
      "a negative remaining_fraction",
      {
        payload: usage([group("Gemini Models", [bucket("5h", -0.1)])]),
      },
    ],
    [
      "a non-numeric remaining_fraction",
      {
        payload: usage([group("Gemini Models", [bucket("5h", "0.5")])]),
      },
    ],
  ]) {
    it(`fails with a fixed message on ${name}`, async (t) => {
      const box = makeBox(t, config);
      assertFixedFailure(await box.run(["antigravity"]));
    });
  }

  it("fails with a fixed message when agy is not installed", async (t) => {
    const box = makeBox(t, { payload: standard });
    const result = await box.run(["antigravity"], {
      AI_USAGE_AGY: join(box.root, "no-such-agy"),
    });
    assertFixedFailure(result);
  });

  it("does not launch agy without a sign-in token, so no login window opens", async (t) => {
    const box = makeBox(t, { payload: standard });
    rmSync(box.tokenFile);
    const result = await box.run(["antigravity"]);
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /Antigravity is not signed in; run agy to sign in/,
    );
    assert.deepEqual(box.calls(), []);
  });

  it("stops a silent agy and its child at --timeout", async (t) => {
    const box = makeBox(t, { hang: true });
    const result = await box.run(["antigravity", "--timeout", "1"]);
    assertFixedFailure(result);
    // Not 5 s: the cases in this suite run concurrently, and process start-up
    // on a loaded CI runner can exceed 5 s. 10 s still separates "stopped at
    // --timeout" from a hang, which hits the 15 s guard in run().
    assert.ok(result.elapsedMs < 10_000, `took ${result.elapsedMs} ms`);
    const [call] = box.calls();
    await assertGone(Number(readFileSync(box.pidFile, "utf8")));
    await assertGone(call.pid);
  });

  it("fails a reply that arrives after the timeout and leaves no process", async (t) => {
    const box = makeBox(t, { payload: standard, delayMs: 1200 });
    const result = await box.run(["antigravity", "--timeout", "1"]);
    assertFixedFailure(result);
    // Not 5 s: the cases in this suite run concurrently, and process start-up
    // on a loaded CI runner can exceed 5 s. 10 s still separates "stopped at
    // --timeout" from a hang, which hits the 15 s guard in run().
    assert.ok(result.elapsedMs < 10_000, `took ${result.elapsedMs} ms`);
    await assertGone(Number(readFileSync(box.pidFile, "utf8")));
    await assertGone(box.calls()[0].pid);
  });

  it("stops agy that prints more than 2 MiB", async (t) => {
    const box = makeBox(t, { bytes: 3 * 1024 * 1024, hang: true });
    const result = await box.run(["antigravity"]);
    assertFixedFailure(result);
    assert.ok(result.elapsedMs < 8000, `took ${result.elapsedMs} ms`);
    await assertGone(Number(readFileSync(box.pidFile, "utf8")));
    await assertGone(box.calls()[0].pid);
  });

  it("appends the last stored values to a failed line", async (t) => {
    const box = makeBox(t, { raw: "not json", code: 1 });
    const now = Date.now();
    const store = new HistoryStore(box.dbPath);
    try {
      store.insert([
        {
          provider: "antigravity",
          id: "five_hour",
          durationMs: 5 * 60 * 60_000,
          sampledAt: now - 5_000,
          usedPercent: 12,
          resetsAt: now - 20_000,
          estimated: false,
        },
        {
          provider: "antigravity",
          id: "seven_day",
          durationMs: 7 * 86_400_000,
          sampledAt: now - 1_000,
          usedPercent: 30,
          resetsAt: now - 10_000,
          estimated: false,
        },
      ]);
    } finally {
      store.close();
    }
    const result = await box.run(["antigravity"]);
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes(`failed: ${FAILURE}; last `));
    assert.match(
      result.stdout,
      /; last \d\d\/\d\d \d\d:\d\d: 5h 12% \(.*\)  week 30% \(.*\)\n$/,
    );
  });

  it("records Gemini values in history and starts agy once per cache window", async (t) => {
    const box = makeBox(t, { payload: standard });
    const first = await box.run(["current", "antigravity"]);
    assert.equal(first.status, 0, first.stderr);
    const second = await box.run(["current", "antigravity"]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(box.calls().length, 1);
    const history = await box.run(["history", "antigravity"]);
    assert.equal(history.status, 0, history.stderr);
    const rows = JSON.parse(history.stdout).providers.antigravity;
    assert.ok(existsSync(box.dbPath));
    const text = JSON.stringify(rows);
    assert.match(text, /five_hour/);
    assert.match(text, /seven_day/);
  });

  it("lists AI_USAGE_AGY in --help", async (t) => {
    const box = makeBox(t, { payload: standard });
    const help = await box.run(["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /AI_USAGE_AGY/);
    assert.equal(box.calls().length, 0);
  });
});
