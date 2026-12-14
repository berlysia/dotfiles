import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  fetchMuseUsage,
  MUSE_PARTICIPANT_ID,
} from "../home/dot_local/share/ai-usage/providers/muse.ts";
import { normalizeCurrent } from "../home/dot_local/share/ai-usage/current.ts";
import { HistoryStore } from "../home/dot_local/share/ai-usage/history.ts";
import { cachedCurrent } from "../home/dot_local/share/ai-usage/history-command.ts";
import { maxWindowAgeMs } from "../home/dot_local/share/ai-usage/history-types.ts";
import { formatHuman } from "../home/dot_local/share/ai-usage/human.ts";
import { compactUsage } from "./lib/ai-usage-text.mjs";
import { summarizeMuse } from "../home/dot_local/share/ai-usage/summary.ts";

const main = new URL(
  "../home/dot_local/share/ai-usage/main.ts",
  import.meta.url,
).pathname;
const stub = new URL("./fixtures/ai-usage-torifune-stub.mjs", import.meta.url)
  .pathname;

// Every case works in its own sandbox directory, so they run side by side:
// each one launches node processes, and one after another the file would
// exceed the 3 s per-file budget.
const cases = [];
const test = (name, fn) => cases.push([name, fn]);

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-11T10:00:00+09:00");
const MARK = "LEAK-MARKER-7f3a";
const SENT = (id) =>
  `${JSON.stringify({ type: "sent", id, seq: 70, ts: "x" })}\n`;

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ai-usage-muse-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "profile.json");
  const script = join(root, "script.json");
  const log = join(root, "calls.log");
  writeFileSync(config, JSON.stringify({ script, log }));
  writeFileSync(script, JSON.stringify({ steps: {} }));
  const stateDir = join(root, "state");
  const box = {
    root,
    script,
    log,
    stateDir,
    museDir: join(stateDir, "muse"),
    dbPath: join(stateDir, "usage.db"),
    env: {
      HOME: join(root, "home"),
      XDG_STATE_HOME: join(root, "xdg-state"),
      XDG_CONFIG_HOME: join(root, "xdg-config"),
      AI_USAGE_DB: join(stateDir, "usage.db"),
      PATH: "/usr/bin:/bin",
      TORIFUNE_CONFIG: config,
      AI_USAGE_TORIFUNE_CLIENT: stub,
    },
  };
  mkdirSync(box.museDir, { recursive: true, mode: 0o700 });
  mkdirSync(box.env.HOME, { recursive: true });
  return box;
}

const setSteps = (box, steps) =>
  writeFileSync(box.script, JSON.stringify({ steps }));
const calls = (box) =>
  existsSync(box.log)
    ? readFileSync(box.log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const keys = (box) => calls(box).map((call) => call.key);
const queryPath = (box) => join(box.museDir, "query.json");
const readQuery = (box) => JSON.parse(readFileSync(queryPath(box), "utf8"));

function queryState(overrides = {}) {
  return {
    v: 1,
    sessionId: "s1",
    queries: [{ id: "q1", seq: 60, sentAt: NOW - 3 * HOUR }],
    attemptedAt: NOW - 3 * HOUR,
    polledAt: null,
    unanswered: 1,
    unansweredSince: NOW - 3 * HOUR,
    answered: false,
    reply: null,
    receivedAt: null,
    ...overrides,
  };
}
const writeQuery = (box, state) =>
  writeFileSync(queryPath(box), `${JSON.stringify(state)}\n`, { mode: 0o600 });

function body(overrides = {}) {
  return {
    schema: "muse-usage/v1",
    type: "usage",
    plan: "free",
    weekly: { used_percent: 9, resets_at: "2026-11-16T00:14:00+09:00" },
    additional_tokens: { used_percent: 0, remaining: "4B" },
    checked_at: "2026-11-11T01:20:00+09:00",
    ...overrides,
  };
}
function envelope({
  id = "m1",
  seq = 100,
  from = MUSE_PARTICIPANT_ID,
  replyTo = "q1",
  text = JSON.stringify(body()),
} = {}) {
  return `${JSON.stringify({ seq, id, from_id: from, reply_to: replyTo, text, session_id: "s1" })}\n`;
}

const opts = { timeoutMs: 5000, verbose: false, details: false };
const run = (box, now = NOW, o = opts) =>
  fetchMuseUsage(o, { now: () => now, env: box.env });

test("no query yet: creates a session, sends once, and reports a pending query", async (t) => {
  const box = sandbox(t);
  setSteps(box, {
    "session create": { stdout: '{"id":"s1"}\n', touchStore: true },
    send: { stdout: SENT("q1") },
  });
  const result = await run(box);
  assert.deepEqual(keys(box), ["session create", "send"]);
  const send = calls(box)[1];
  assert.deepEqual(send.args.slice(0, 6), [
    "send",
    "--session",
    "s1",
    "--wait",
    "0",
    "muse",
  ]);
  assert.equal(send.args[6], '{"schema":"muse-usage/v1","type":"query"}');
  assert.equal(result.reply, null);
  assert.equal(result.pending, true);
  assert.equal(result.unanswered, 1);
  const state = readQuery(box);
  assert.equal(state.queries[0].id, "q1");
  assert.equal(state.attemptedAt, NOW);
  // The session store torifune wrote is made private afterwards.
  assert.equal(
    statSync(join(box.museDir, "sessions.json")).mode & 0o777,
    0o600,
  );
  assert.equal(statSync(queryPath(box)).mode & 0o777, 0o600);
});

test("a matching reply is accepted, acknowledged, and not followed by a send", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  setSteps(box, { inbox: { stdout: envelope() }, ack: { stdout: "{}\n" } });
  const result = await run(box);
  assert.equal(result.reply.weekly.usedPercent, 9);
  assert.equal(result.reply.weekly.resetsAt, "2026-11-15T15:14:00.000Z");
  assert.equal(result.reply.plan, "free");
  assert.equal(result.pending, false);
  assert.equal(result.unanswered, 0);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack"]);
  assert.deepEqual(calls(box)[2].args, ["ack", "--session", "s1", "m1"]);
  assert.equal(readQuery(box).answered, true);
});

test("a reply to another query id is not accepted but is acknowledged", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  setSteps(box, {
    inbox: { stdout: envelope({ replyTo: "other" }) },
    ack: { stdout: "{}\n" },
  });
  const result = await run(box);
  assert.equal(result.reply, null);
  assert.equal(result.pending, true);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack"]);
});

test("a message from another participant is neither acknowledged nor echoed", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  setSteps(box, {
    inbox: {
      stdout: envelope({
        from: "p_someone_else",
        text: JSON.stringify(body({ plan: MARK })),
      }),
    },
  });
  const result = await run(box);
  assert.equal(result.pending, true);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned"]);
  assert.ok(!JSON.stringify(result).includes(MARK));
  assert.ok(!readFileSync(queryPath(box), "utf8").includes(MARK));
});

test("null weekly and a missing additional_tokens are accepted", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  const text = JSON.stringify({
    schema: "muse-usage/v1",
    type: "usage",
    plan: null,
    weekly: null,
    checked_at: null,
  });
  setSteps(box, { inbox: { stdout: envelope({ text }) }, ack: {} });
  const result = await run(box);
  assert.equal(result.reply.weekly, null);
  assert.equal(result.reply.additionalTokens, null);
  assert.equal(result.reply.checkedAt, null);
  assert.equal(result.pending, false);
});

test("over 100 percent is accepted; a negative value is invalid and keeps the previous reply", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  const over = JSON.stringify(
    body({ weekly: { used_percent: 140, resets_at: null } }),
  );
  setSteps(box, { inbox: { stdout: envelope({ text: over }) }, ack: {} });
  const accepted = await run(box);
  assert.equal(accepted.reply.weekly.usedPercent, 140);

  const previous = readQuery(box).reply;
  writeQuery(
    box,
    queryState({
      queries: [{ id: "q2", seq: 52, sentAt: NOW }],
      attemptedAt: NOW,
      polledAt: NOW - 11 * MIN,
      reply: previous,
      receivedAt: NOW,
      answered: false,
    }),
  );
  const negative = JSON.stringify(
    body({ weekly: { used_percent: -1, resets_at: null } }),
  );
  setSteps(box, {
    inbox: { stdout: envelope({ id: "m2", replyTo: "q2", text: negative }) },
    ack: {},
  });
  await assert.rejects(run(box, NOW + 12 * MIN), {
    message: "invalid_reply",
  });
  assert.deepEqual(readQuery(box).reply, previous);
});

test("replies are validated: schema, size, dates, and far-off reset times", async (t) => {
  const bad = [
    JSON.stringify({ ...body(), schema: "muse-usage/v2" }),
    JSON.stringify({ ...body(), type: "query" }),
    JSON.stringify(body({ weekly: "x" })),
    JSON.stringify(body({ checked_at: "yesterday" })),
    JSON.stringify(body({ plan: 5 })),
    JSON.stringify(
      body({ weekly: { used_percent: 1, resets_at: "2026-12-30T00:00:00Z" } }),
    ),
    JSON.stringify(body({ plan: "x".repeat(5000) })),
    "not json",
  ];
  for (const text of bad) {
    const box = sandbox(t);
    writeQuery(
      box,
      queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
    );
    setSteps(box, { inbox: { stdout: envelope({ text }) }, ack: {} });
    await assert.rejects(
      run(box),
      { message: "invalid_reply" },
      text.slice(0, 40),
    );
  }
});

test("plan and remaining lose control characters, ANSI escapes and bidi marks", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  const text = JSON.stringify(
    body({
      plan: "\u001b[31mfr\u001b]0;title\u0007ee\u202e\u0000",
      additional_tokens: { used_percent: 0, remaining: "4\u2066B\n" },
    }),
  );
  setSteps(box, { inbox: { stdout: envelope({ text }) }, ack: {} });
  const result = await run(box);
  assert.equal(result.reply.plan, "free");
  assert.equal(result.reply.additionalTokens.remaining, "4B");
});

test("after a reply, nothing is launched until 3 hours after the last send", async (t) => {
  const box = sandbox(t);
  const answered = queryState({
    answered: true,
    unanswered: 0,
    unansweredSince: null,
    attemptedAt: NOW - (3 * HOUR - MIN),
    polledAt: null,
    reply: {
      plan: "free",
      weekly: null,
      additionalTokens: null,
      checkedAt: null,
    },
    receivedAt: NOW - HOUR,
  });
  writeQuery(box, answered);
  const early = await run(box);
  assert.deepEqual(keys(box), []);
  assert.equal(early.pending, false);

  writeQuery(box, { ...answered, attemptedAt: NOW - 3 * HOUR });
  setSteps(box, { send: { stdout: SENT("q2") } });
  const late = await run(box);
  assert.deepEqual(keys(box), ["send"]);
  assert.equal(late.pending, true);
  assert.equal(late.unanswered, 1);
});

for (const [unanswered, minutes, sends] of [
  [1, 89, false],
  [1, 90, true],
  [2, 179, false],
  [2, 180, true],
  [3, 359, false],
  [3, 360, true],
  [5, 719, false],
  [5, 720, true],
  [60, 719, false],
  [60, 720, true],
]) {
  test(`unanswered ${unanswered} at ${minutes} minutes ${sends ? "resends" : "waits"}`, async (t) => {
    const box = sandbox(t);
    writeQuery(
      box,
      queryState({
        unanswered,
        attemptedAt: NOW - minutes * MIN,
        polledAt: NOW,
      }),
    );
    setSteps(box, { send: { stdout: SENT("q9") } });
    const result = await run(box);
    assert.deepEqual(keys(box), sends ? ["send"] : []);
    assert.equal(result.unanswered, sends ? unanswered + 1 : unanswered);
  });
}

test("a reply to an earlier query after a resend resets the unanswered run", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      queries: [
        { id: "q1", seq: 51, sentAt: NOW - 5 * HOUR },
        { id: "q2", seq: 52, sentAt: NOW - 3 * HOUR },
        { id: "q3", seq: 53, sentAt: NOW - HOUR },
      ],
      unanswered: 3,
      attemptedAt: NOW - HOUR,
      polledAt: NOW - 11 * MIN,
    }),
  );
  setSteps(box, { inbox: { stdout: envelope({ replyTo: "q1" }) }, ack: {} });
  const result = await run(box);
  assert.equal(result.reply.weekly.usedPercent, 9);
  assert.equal(result.unanswered, 0);
  assert.equal(result.unansweredSince, null);
  assert.equal(result.pending, false);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack"]);
  // The next send is 3 hours after the last attempt.
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack"]);
  const later = await run(box, NOW + 119 * MIN);
  assert.equal(later.pending, false);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack"]);
  setSteps(box, { send: { stdout: SENT("q4") } });
  await run(box, NOW + 2 * HOUR);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack", "send"]);
});

test("only the last five queries are kept; an older reply is acknowledged and dropped", async (t) => {
  const box = sandbox(t);
  const queries = [2, 3, 4, 5, 6].map((n) => ({
    id: `q${n}`,
    seq: 50 + n,
    sentAt: NOW - (8 - n) * HOUR,
  }));
  writeQuery(
    box,
    queryState({
      queries,
      unanswered: 6,
      attemptedAt: NOW - HOUR,
      polledAt: NOW - 11 * MIN,
    }),
  );
  setSteps(box, { inbox: { stdout: envelope({ replyTo: "q1" }) }, ack: {} });
  const result = await run(box);
  assert.equal(result.reply, null);
  assert.equal(result.pending, true);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack"]);

  writeQuery(
    box,
    queryState({
      queries,
      unanswered: 6,
      attemptedAt: NOW - 13 * HOUR,
      polledAt: NOW,
    }),
  );
  setSteps(box, { send: { stdout: SENT("q7") } });
  await run(box);
  assert.deepEqual(
    readQuery(box).queries.map((q) => q.id),
    ["q3", "q4", "q5", "q6", "q7"],
  );
});

test("inbox is polled at most every 10 minutes", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ attemptedAt: NOW - HOUR, polledAt: NOW - 9 * MIN }),
  );
  await run(box);
  assert.deepEqual(keys(box), []);
  writeQuery(
    box,
    queryState({ attemptedAt: NOW - HOUR, polledAt: NOW - 10 * MIN }),
  );
  setSteps(box, { inbox: { stdout: "" } });
  await run(box);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned"]);
  assert.equal(readQuery(box).polledAt, NOW);
});

test("a failed send keeps the attempt time and the error carries no client output", async (t) => {
  const box = sandbox(t);
  setSteps(box, {
    "session create": { stdout: '{"id":"s1"}\n' },
    send: { code: 1, stderr: `${MARK}\n`, stdout: `${MARK}\n` },
  });
  await assert.rejects(run(box), (error) => {
    assert.equal(error.message, "torifune send exited 1");
    assert.ok(!error.message.includes(MARK));
    return true;
  });
  const state = readQuery(box);
  assert.equal(state.attemptedAt, NOW);
  assert.equal(state.unanswered, 1);
  const before = keys(box).length;
  // One minute later nothing is sent: the failure counted as an attempt.
  const result = await run(box, NOW + MIN);
  assert.equal(keys(box).length, before);
  assert.equal(result.pending, false);
});

test("a failed session create also holds the next attempt back", async (t) => {
  const box = sandbox(t);
  setSteps(box, { "session create": { code: 2 } });
  await assert.rejects(run(box), {
    message: "torifune session create exited 2",
  });
  assert.equal(readQuery(box).attemptedAt, NOW);
  const before = keys(box).length;
  await run(box, NOW + MIN);
  assert.equal(keys(box).length, before);
});

test("a failed send from the answered state counts as one unanswered query", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      answered: true,
      unanswered: 0,
      unansweredSince: null,
      attemptedAt: NOW - 3 * HOUR,
      reply: {
        plan: null,
        weekly: null,
        additionalTokens: null,
        checkedAt: null,
      },
      receivedAt: NOW - 2 * HOUR,
    }),
  );
  setSteps(box, { send: { code: 1 } });
  await assert.rejects(run(box), { message: "torifune send exited 1" });
  const state = readQuery(box);
  assert.equal(state.unanswered, 1);
  assert.equal(state.unansweredSince, NOW);
});

test("the reply is on disk even when the acknowledgement fails", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  setSteps(box, { inbox: { stdout: envelope() }, ack: { code: 1 } });
  await assert.rejects(run(box), { message: "torifune ack exited 1" });
  assert.equal(readQuery(box).reply.weekly.usedPercent, 9);
  assert.equal(readQuery(box).answered, true);
});

test("a fresh lock keeps torifune from being started and the stored reply is returned busy", async (t) => {
  const box = sandbox(t);
  const reply = {
    plan: "free",
    weekly: null,
    additionalTokens: null,
    checkedAt: null,
  };
  writeQuery(box, queryState({ reply, receivedAt: NOW - HOUR, unanswered: 3 }));
  writeFileSync(
    join(box.museDir, "lock"),
    JSON.stringify({ pid: 1, token: "x", createdAt: NOW - 10_000 }),
  );
  const result = await run(box);
  assert.equal(result.busy, true);
  assert.deepEqual(result.reply, reply);
  assert.equal(result.unanswered, 3);
  assert.deepEqual(keys(box), []);
  assert.ok(existsSync(join(box.museDir, "lock")));
});

test("a lock older than 3 timeouts plus 30 seconds is taken over", async (t) => {
  const box = sandbox(t);
  // The stale limit is 3 * timeoutMs + 30 s = 45 s here. A shorter timeout
  // would do for the arithmetic, but it is also the limit for each real
  // child process below, and 1 s was exceeded under load.
  const lock = join(box.museDir, "lock");
  setSteps(box, {
    "session create": { stdout: '{"id":"s1"}\n' },
    send: { stdout: SENT("q1") },
  });
  writeFileSync(
    lock,
    JSON.stringify({ pid: 1, token: "x", createdAt: NOW - 45_000 }),
  );
  const fresh = await run(box, NOW);
  assert.equal(fresh.busy, true);
  assert.deepEqual(keys(box), []);
  writeFileSync(
    lock,
    JSON.stringify({ pid: 1, token: "x", createdAt: NOW - 45_001 }),
  );
  const taken = await run(box, NOW);
  assert.equal(taken.busy, undefined);
  assert.deepEqual(keys(box), ["session create", "send"]);
  assert.ok(!existsSync(lock));
});

test("two runs taking over the same stale lock never both proceed", async (t) => {
  const box = sandbox(t);
  setSteps(box, {
    "session create": { stdout: '{"id":"s1"}\n' },
    send: { stdout: SENT("q1") },
  });
  writeFileSync(
    join(box.museDir, "lock"),
    JSON.stringify({ pid: 1, token: "x", createdAt: NOW - 10 * HOUR }),
  );
  const [first, second] = await Promise.all([run(box), run(box)]);
  assert.equal([first, second].filter((r) => r.busy === true).length, 1);
  assert.deepEqual(keys(box), ["session create", "send"]);
});

test("the whole run stops at 3 timeouts and the remaining launches become a timeout", async (t) => {
  const box = sandbox(t);
  const small = { ...opts, timeoutMs: 200 };
  writeQuery(
    box,
    queryState({
      attemptedAt: NOW - 13 * HOUR,
      unanswered: 5,
      polledAt: NOW - HOUR,
    }),
  );
  const two =
    envelope({ id: "a1", replyTo: "x" }) + envelope({ id: "a2", replyTo: "y" });
  setSteps(box, {
    inbox: { stdout: two, delayMs: 150 },
    ack: { stdout: "{}\n", delayMs: 150 },
    send: { stdout: SENT("q9"), delayMs: 150 },
  });
  // Every launch (150 ms) fits its own 200 ms limit, so only the whole-run
  // deadline can produce this rejection; a wall-clock bound would only measure
  // machine load.
  await assert.rejects(run(box, NOW, small), /timeout/);
  assert.ok(keys(box).length <= 5);
});

test("parent TORIFUNE_* variables other than the profile are not passed on", async (t) => {
  const box = sandbox(t);
  setSteps(box, {
    "session create": { stdout: '{"id":"s1"}\n' },
    send: { stdout: SENT("q1") },
  });
  const env = {
    ...box.env,
    TORIFUNE_STATE: "/x",
    TORIFUNE_REPLY_TO: "r",
    TORIFUNE_BASE: "http://x",
    TORIFUNE_KEY: "k",
    TORIFUNE_KIND: "k",
    OTHER_SECRET: "s",
  };
  await fetchMuseUsage(opts, { now: () => NOW, env });
  for (const call of calls(box)) {
    assert.deepEqual(Object.keys(call.env).sort(), [
      "TORIFUNE_CONFIG",
      "TORIFUNE_SESSIONS_STATE",
    ]);
    assert.equal(
      call.env.TORIFUNE_SESSIONS_STATE,
      join(box.museDir, "sessions.json"),
    );
    assert.ok(!call.envNames.includes("OTHER_SECRET"));
  }
});

test("without a client or a profile torifune is not started", async (t) => {
  const box = sandbox(t);
  const missing = await fetchMuseUsage(opts, {
    now: () => NOW,
    env: { ...box.env, AI_USAGE_TORIFUNE_CLIENT: join(box.root, "none.ts") },
  });
  assert.deepEqual(missing, { configured: false });
  const directory = await fetchMuseUsage(opts, {
    now: () => NOW,
    env: { ...box.env, AI_USAGE_TORIFUNE_CLIENT: box.root },
  });
  assert.deepEqual(directory, { configured: false });
  const noProfile = await fetchMuseUsage(opts, {
    now: () => NOW,
    env: { ...box.env, TORIFUNE_CONFIG: join(box.root, "absent.json") },
  });
  assert.deepEqual(noProfile, { configured: false });
  assert.deepEqual(keys(box), []);
});

test("a null checked_at keeps one observation time, and a far-future one does not pin latest", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  const unknown = JSON.stringify(body({ checked_at: null }));
  setSteps(box, { inbox: { stdout: envelope({ text: unknown }) }, ack: {} });
  const first = await run(box);
  assert.equal(first.receivedAt, NOW);
  assert.equal(first.reply.checkedAt, null);
  await run(box, NOW + 5 * MIN);
  assert.equal(readQuery(box).receivedAt, NOW);

  // A reply claiming the year 2099 counts as unknown, so it cannot block later ones.
  writeQuery(
    box,
    queryState({
      queries: [{ id: "q2", seq: 52, sentAt: NOW }],
      attemptedAt: NOW,
      polledAt: NOW - 11 * MIN,
      reply: first.reply,
      receivedAt: NOW,
    }),
  );
  const future = JSON.stringify(body({ checked_at: "2099-01-01T00:00:00Z" }));
  setSteps(box, {
    inbox: { stdout: envelope({ id: "m2", replyTo: "q2", text: future }) },
    ack: {},
  });
  const second = await run(box, NOW + HOUR);
  assert.equal(second.reply.checkedAt, null);
  assert.equal(second.receivedAt, NOW + HOUR);

  const good = JSON.stringify(
    body({ checked_at: new Date(NOW + 90 * MIN).toISOString() }),
  );
  writeQuery(
    box,
    queryState({
      queries: [{ id: "q3", seq: 53, sentAt: NOW + HOUR }],
      attemptedAt: NOW + HOUR,
      polledAt: NOW,
      reply: second.reply,
      receivedAt: second.receivedAt,
    }),
  );
  setSteps(box, {
    inbox: { stdout: envelope({ id: "m3", replyTo: "q3", text: good }) },
    ack: {},
  });
  const third = await run(box, NOW + 2 * HOUR);
  assert.equal(third.reply.checkedAt, new Date(NOW + 90 * MIN).toISOString());
  assert.equal(third.receivedAt, NOW + 2 * HOUR);
});

test("an older reply does not replace a newer one but still ends the wait", async (t) => {
  const box = sandbox(t);
  const newer = {
    plan: "free",
    weekly: { usedPercent: 50, resetsAt: null },
    additionalTokens: null,
    checkedAt: new Date(NOW - 10 * MIN).toISOString(),
  };
  writeQuery(
    box,
    queryState({
      reply: newer,
      receivedAt: NOW - 5 * MIN,
      polledAt: NOW - 11 * MIN,
      attemptedAt: NOW - HOUR,
    }),
  );
  setSteps(box, { inbox: { stdout: envelope() }, ack: {} });
  const result = await run(box);
  assert.equal(result.reply.weekly.usedPercent, 50);
  assert.equal(result.pending, false);
});

test("a broken inbox line yields a fixed error without its contents", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({ polledAt: NOW - 11 * MIN, attemptedAt: NOW - HOUR }),
  );
  setSteps(box, { inbox: { stdout: `{"id": ${MARK}\n` } });
  await assert.rejects(run(box), (error) => {
    assert.equal(error.message, "invalid_envelope");
    return true;
  });
});

test("state files that are symlinks are refused", async (t) => {
  const box = sandbox(t);
  const target = join(box.root, "elsewhere.json");
  writeFileSync(target, "{}");
  symlinkSync(target, queryPath(box));
  await assert.rejects(run(box), { message: "muse_state_unsafe" });
  rmSync(queryPath(box));
  symlinkSync(target, join(box.museDir, "sessions.json"));
  await assert.rejects(run(box), { message: "muse_state_unsafe" });
  assert.deepEqual(keys(box), []);
});

test("a damaged query.json is ignored but its mtime still holds back the send", async (t) => {
  for (const content of [
    "{ not json",
    JSON.stringify({ v: 1, queries: "x" }),
  ]) {
    const box = sandbox(t);
    writeFileSync(queryPath(box), content, { mode: 0o600 });
    const now = Date.now();
    const result = await run(box, now);
    assert.deepEqual(keys(box), []);
    assert.equal(result.reply, null);
    const old = new Date(now - 4 * HOUR);
    utimesSync(queryPath(box), old, old);
    setSteps(box, {
      "session create": { stdout: '{"id":"s1"}\n' },
      send: { stdout: SENT("q1") },
    });
    await run(box, now);
    assert.deepEqual(keys(box), ["session create", "send"]);
  }
});

// ---- integration (T2) ------------------------------------------------------

const payload = (checkedAt, receivedAt, extra = {}) => ({
  configured: true,
  reply: {
    plan: "free",
    weekly: {
      usedPercent: 9,
      resetsAt: new Date(checkedAt + 5 * 86_400_000).toISOString(),
    },
    additionalTokens: null,
    checkedAt: new Date(checkedAt).toISOString(),
  },
  receivedAt,
  pending: false,
  unanswered: 0,
  unansweredSince: null,
  ...extra,
});

test("normalizeCurrent maps the muse payload to one weekly window", () => {
  const checked = NOW - 30 * MIN;
  const state = normalizeCurrent("muse", payload(checked, NOW - 20 * MIN), NOW);
  assert.equal(state.status, "supported");
  assert.equal(state.windows.length, 1);
  const [window] = state.windows;
  assert.equal(window.id, "seven_day");
  assert.equal(window.usedPercent, 9);
  assert.equal(window.sampledAt, checked);
  assert.equal(window.durationMs, 7 * 86_400_000);
  assert.equal(window.resetsAt, checked + 5 * 86_400_000);
  // Muse's clock ahead of the receipt time: the receipt time is used.
  const ahead = normalizeCurrent(
    "muse",
    payload(NOW + HOUR, NOW - 20 * MIN),
    NOW,
  );
  assert.equal(ahead.windows[0].sampledAt, NOW - 20 * MIN);
  const exhausted = normalizeCurrent(
    "muse",
    {
      ...payload(checked, NOW),
      reply: {
        ...payload(checked, NOW).reply,
        weekly: { usedPercent: 100, resetsAt: null },
      },
    },
    NOW,
  );
  assert.equal(exhausted.exhausted, true);
  const none = normalizeCurrent(
    "muse",
    { ...payload(checked, NOW), reply: { weekly: null, checkedAt: null } },
    NOW,
  );
  assert.equal(none.status, "supported");
  assert.deepEqual(none.windows, []);
  assert.equal(
    normalizeCurrent("muse", { configured: false }, NOW).reason,
    "not_configured",
  );
  assert.equal(
    normalizeCurrent("muse", { configured: true, reply: null }, NOW).reason,
    "awaiting_reply",
  );
});

test("summarizeMuse reports only the weekly window", () => {
  const summary = summarizeMuse(payload(NOW, NOW));
  assert.equal(summary.fiveHour, null);
  assert.equal(summary.weekly.usedPercent, 9);
  assert.deepEqual(summarizeMuse({ configured: true, reply: null }), {
    fiveHour: null,
    weekly: null,
    exhausted: false,
  });
});

test("a muse window stays current for 4 hours; every other provider keeps 30 minutes", async (t) => {
  assert.equal(maxWindowAgeMs("muse"), 4 * HOUR);
  assert.equal(maxWindowAgeMs("claude"), 30 * MIN);
  const box = sandbox(t);
  const store = new HistoryStore(box.dbPath);
  t.after(() => store.close());
  const checked = NOW - 3 * HOUR - 59 * MIN;
  const fetchers = { muse: async () => payload(checked, checked + MIN) };
  const fresh = await cachedCurrent(store, ["muse"], opts, {
    clock: () => NOW,
    fetchers,
  });
  assert.equal(fresh.providers.muse.windows.length, 1);
  const stale = await cachedCurrent(store, ["muse"], opts, {
    clock: () => NOW + 2 * MIN,
    ttlMs: 0,
    fetchers,
  });
  assert.equal(stale.providers.muse.windows.length, 0);

  const window = (provider, sampledAt) => ({
    provider,
    id: "seven_day",
    durationMs: 7 * 86_400_000,
    sampledAt,
    usedPercent: 10,
    resetsAt: NOW + 86_400_000,
    estimated: false,
  });
  const state = (provider) => ({
    checkedAt: NOW,
    status: "supported",
    reason: "observed",
    activeWindows: ["seven_day"],
    windows: [window(provider, NOW - 30 * MIN - 1000)],
    exhausted: false,
  });
  store.putState("claude", state("claude"), "api", true);
  store.putState("muse", state("muse"), "api", true);
  const response = store.response(["claude", "muse"], NOW);
  assert.equal(response.providers.claude.windows.length, 0);
  assert.equal(response.providers.muse.windows.length, 1);
});

test("the text row shows the week, the check time, and the wait", () => {
  const checked = new Date("2026-11-11T01:20:00+09:00").getTime();
  const row = (extra) => ({
    provider: "muse",
    ok: true,
    data: payload(checked, checked, extra),
    summary: summarizeMuse(payload(checked, checked, extra)),
  });
  const line = compactUsage(formatHuman([row({})]));
  assert.match(
    line,
    /^Muse  week 9% \(\d\d\/\d\d \d\d:\d\d\) {2}checked \d\d\/\d\d \d\d:\d\d\n$/,
  );
  assert.match(formatHuman([row({ pending: true })]), / {2}awaiting reply\n$/);
  const waiting = {
    provider: "muse",
    ok: true,
    data: { configured: true, reply: null, pending: true },
    summary: summarizeMuse({ configured: true, reply: null }),
  };
  assert.equal(formatHuman([waiting]), "Muse  awaiting reply\n");
  assert.equal(
    formatHuman([
      { ...waiting, data: { configured: false }, summary: summarizeMuse({}) },
    ]),
    "Muse  not configured\n",
  );
  const since = new Date(NOW - 5 * HOUR).toISOString();
  assert.match(
    formatHuman([row({ unanswered: 3, unansweredSince: since })]),
    / {2}warning: 3 queries unanswered since \d\d\/\d\d \d\d:\d\d\n$/,
  );
  assert.doesNotMatch(
    formatHuman([row({ unanswered: 2, unansweredSince: since })]),
    /warning/,
  );
});

// Why not spawnSync: it stops the event loop, so the 5 s timers of the tests
// running concurrently expire although their children have already finished.
function runMain(box, args = ["muse"]) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [main, ...args],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...box.env, CLAUDE_ACCESS_TOKEN: "" },
      },
      (error, stdout, stderr) =>
        resolve({ status: error ? error.code : 0, stdout, stderr }),
    );
  });
}
const museRows = (box) => {
  const db = new DatabaseSync(box.dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT id, used_percent FROM observations WHERE provider='muse'",
      )
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};

test("ai-usage muse prints the reply once, records one observation, and stays quiet until the next send", async (t) => {
  const box = sandbox(t);
  const now = Date.now();
  writeQuery(
    box,
    queryState({
      queries: [{ id: "q1", seq: 51, sentAt: now - HOUR }],
      attemptedAt: now - HOUR,
      polledAt: now - 20 * MIN,
    }),
  );
  const text = JSON.stringify(
    body({
      checked_at: new Date(now - 30 * MIN).toISOString(),
      weekly: {
        used_percent: 9,
        resets_at: new Date(now + 5 * 86_400_000).toISOString(),
      },
    }),
  );
  setSteps(box, { inbox: { stdout: envelope({ text }) }, ack: {} });
  const first = await runMain(box);
  assert.equal(first.status, 0, first.stderr);
  assert.match(
    compactUsage(first.stdout),
    /^Muse  week 9% \(.*\) {2}checked \d\d\/\d\d \d\d:\d\d\n$/,
  );
  assert.deepEqual(museRows(box), [{ id: "seven_day", used_percent: 9 }]);
  const launched = keys(box).length;

  const second = await runMain(box);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);
  assert.equal(keys(box).length, launched);
  assert.equal(museRows(box).length, 1);
});

test("a warning for three unanswered queries keeps the exit code at 0", async (t) => {
  const box = sandbox(t);
  const now = Date.now();
  writeQuery(
    box,
    queryState({
      unanswered: 3,
      unansweredSince: now - 6 * HOUR,
      attemptedAt: now - HOUR,
      polledAt: now,
    }),
  );
  const result = await runMain(box);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^Muse  awaiting reply {2}warning: 3 queries unanswered since /,
  );
  writeQuery(
    box,
    queryState({ unanswered: 2, attemptedAt: now - HOUR, polledAt: now }),
  );
  assert.doesNotMatch((await runMain(box)).stdout, /warning/);
});

test("messages from others never reach stdout, stderr or the history database", async (t) => {
  const box = sandbox(t);
  const now = Date.now();
  writeQuery(
    box,
    queryState({ polledAt: now - 20 * MIN, attemptedAt: now - HOUR }),
  );
  setSteps(box, {
    inbox: {
      stdout: envelope({
        from: "p_other",
        text: JSON.stringify(body({ plan: MARK })),
      }),
    },
  });
  const result = await runMain(box);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(MARK));
  assert.ok(!readFileSync(box.dbPath).includes(MARK));
});

test("without the client ai-usage says not configured and exits 0", async (t) => {
  const box = sandbox(t);
  box.env.AI_USAGE_TORIFUNE_CLIENT = join(box.root, "missing.ts");
  const result = await runMain(box);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Muse  not configured\n");
  assert.deepEqual(keys(box), []);
});

test("a failing client shows on the muse row and exits 1", async (t) => {
  const box = sandbox(t);
  setSteps(box, { "session create": { code: 3, stderr: MARK } });
  const result = await runMain(box);
  assert.equal(result.status, 1);
  assert.match(
    result.stdout,
    /^Muse  failed: torifune session create exited 3\n$/,
  );
  assert.ok(!`${result.stdout}${result.stderr}`.includes(MARK));
});

test("the state directory is made private", async (t) => {
  const box = sandbox(t);
  setSteps(box, {
    "session create": { stdout: '{"id":"s1"}\n' },
    send: { stdout: SENT("q1") },
  });
  chmodSync(box.museDir, 0o755);
  await run(box);
  assert.equal(statSync(box.museDir).mode & 0o777, 0o700);
});

const REAL_BODY =
  '{"schema":"muse-usage/v1","type":"usage","plan":"free","weekly":{"used_percent":11,"resets_at":"2026-11-16T00:14:00+09:00"},"additional_tokens":{"used_percent":0,"remaining":"4B"},"checked_at":"2026-11-11T11:04:33+09:00"}';
const NOW_LATE = Date.parse("2026-11-11T11:10:00+09:00");

test("a reply left unassigned with the query seq as reply_to is assigned, acked and accepted", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      polledAt: NOW_LATE - 20 * MIN,
      attemptedAt: NOW_LATE - 30 * MIN,
    }),
  );
  setSteps(box, {
    inbox: { stdout: "" },
    "inbox --unassigned": {
      stdout: envelope({ id: "m63", replyTo: "60", text: REAL_BODY }),
    },
    assign: { stdout: '{"type":"assign","id":"m63","session_id":"s1"}\n' },
    ack: { stdout: "{}\n" },
  });
  const result = await run(box, NOW_LATE);
  assert.equal(result.reply.weekly.usedPercent, 11);
  assert.equal(result.pending, false);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "assign", "ack"]);
  const assign = calls(box)[2];
  assert.deepEqual(assign.args, ["assign", "--session", "s1", "m63"]);
  assert.deepEqual(calls(box)[3].args, ["ack", "--session", "s1", "m63"]);
  assert.equal(readQuery(box).answered, true);
});

test("unassigned messages that are not ours are never assigned, acked or read", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      polledAt: NOW_LATE - 20 * MIN,
      attemptedAt: NOW_LATE - 30 * MIN,
    }),
  );
  setSteps(box, {
    inbox: { stdout: "" },
    "inbox --unassigned": {
      stdout:
        envelope({
          id: "n1",
          replyTo: null,
          text: JSON.stringify(body({ plan: MARK })),
        }) +
        envelope({
          id: "n2",
          from: "p_other",
          replyTo: "60",
          text: JSON.stringify(body({ plan: MARK })),
        }) +
        envelope({ id: "n3", replyTo: "999", text: MARK }),
    },
  });
  const result = await run(box, NOW_LATE);
  assert.equal(result.reply, null);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned"]);
  assert.ok(!JSON.stringify(result).includes(MARK));
  assert.ok(!readFileSync(queryPath(box), "utf8").includes(MARK));
});

test("250 unrelated unassigned messages before the match do not hide it", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      polledAt: NOW_LATE - 20 * MIN,
      attemptedAt: NOW_LATE - 30 * MIN,
    }),
  );
  const noise = Array.from({ length: 250 }, (_, index) =>
    envelope({ id: `x${index}`, from: "p_other", replyTo: null, text: "n" }),
  ).join("");
  setSteps(box, {
    inbox: { stdout: "" },
    "inbox --unassigned": {
      stdout: noise + envelope({ id: "m63", replyTo: "60", text: REAL_BODY }),
    },
    assign: { stdout: "{}\n" },
    ack: { stdout: "{}\n" },
  });
  const result = await run(box, NOW_LATE);
  assert.equal(result.reply.weekly.usedPercent, 11);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "assign", "ack"]);
});

test("an unassigned listing over the byte cap is an overflow, not an empty result", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      polledAt: NOW_LATE - 20 * MIN,
      attemptedAt: NOW_LATE - 30 * MIN,
    }),
  );
  setSteps(box, {
    inbox: { stdout: "" },
    "inbox --unassigned": {
      stdout: envelope({ id: "m63", replyTo: "60", text: REAL_BODY }),
    },
    assign: { stdout: "{}\n" },
    ack: { stdout: "{}\n" },
  });
  await assert.rejects(
    fetchMuseUsage(opts, {
      now: () => NOW_LATE,
      env: box.env,
      unassignedMaxBytes: 100,
    }),
    /unassigned_overflow/,
  );
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned"]);
});

test("a reply whose seq is not above the query seq is not accepted", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      polledAt: NOW_LATE - 20 * MIN,
      attemptedAt: NOW_LATE - 30 * MIN,
    }),
  );
  setSteps(box, {
    inbox: { stdout: "" },
    "inbox --unassigned": {
      stdout:
        envelope({ id: "old1", seq: 60, replyTo: "60", text: REAL_BODY }) +
        envelope({ id: "old2", seq: 12, replyTo: "q1", text: REAL_BODY }),
    },
  });
  const result = await run(box, NOW_LATE);
  assert.equal(result.reply, null);
  assert.equal(result.pending, true);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned"]);
});

test("a session-routed reply with an older seq is acked and dropped", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      polledAt: NOW_LATE - 20 * MIN,
      attemptedAt: NOW_LATE - 30 * MIN,
    }),
  );
  setSteps(box, {
    inbox: {
      stdout: envelope({ id: "old", seq: 12, replyTo: "q1", text: REAL_BODY }),
    },
    ack: { stdout: "{}\n" },
  });
  const result = await run(box, NOW_LATE);
  assert.equal(result.reply, null);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "ack"]);
});

test("an invalid unassigned match is still assigned and acked, then reported", async (t) => {
  const box = sandbox(t);
  writeQuery(
    box,
    queryState({
      polledAt: NOW_LATE - 20 * MIN,
      attemptedAt: NOW_LATE - 30 * MIN,
    }),
  );
  setSteps(box, {
    inbox: { stdout: "" },
    "inbox --unassigned": {
      stdout: envelope({ id: "bad", replyTo: "60", text: "not json" }),
    },
    assign: { stdout: "{}\n" },
    ack: { stdout: "{}\n" },
  });
  await assert.rejects(run(box, NOW_LATE), /invalid_reply/);
  assert.deepEqual(keys(box), ["inbox", "inbox --unassigned", "assign", "ack"]);
});

describe("ai-usage muse", { concurrency: 8 }, () => {
  for (const [name, fn] of cases) it(name, fn);
});
