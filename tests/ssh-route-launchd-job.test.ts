// The launchd job of the fixed agent on a Mac: registering it, restarting it,
// and waiting for it to answer. launchctl is always an injected fake that
// answers from a queue; the clock moves only when the code sleeps, so nothing
// here waits for real.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ensureRegistered,
  restartJob,
  waitForAgent,
  type LaunchdOptions,
} from "../home/dot_local/share/ssh-route/lib/launchd.ts";

const LABEL = "com.berlysia.ssh-route.agent";
const TARGET = `user/501/${LABEL}`;
const PLIST = `/home/test/Library/LaunchAgents/${LABEL}.plist`;

type Answer = number | "timeout";

// Each launchctl call is answered from its queue; the last answer repeats.
function fakeLaunchctl(
  answers: Record<string, Answer[]>,
  { plist = true }: { plist?: boolean } = {},
) {
  const calls: string[] = [];
  const timeouts: number[] = [];
  let clock = 0;
  const options: LaunchdOptions = {
    env: { HOME: "/home/test" },
    uid: 501,
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
    exists: () => plist,
    run: (file, args, timeoutMs) => {
      assert.equal(file, "launchctl");
      timeouts.push(timeoutMs);
      const call = args.join(" ");
      calls.push(call);
      const queue = answers[call];
      assert.ok(queue, `unexpected call: launchctl ${call}`);
      const answer = queue.length > 1 ? queue.shift() : queue[0];
      return answer === "timeout"
        ? { status: null, stdout: "", timedOut: true }
        : { status: answer ?? null, stdout: "" };
    },
  };
  return { calls, timeouts, options, elapsed: () => clock };
}

test("ssh-route-launchd: a missing job is bootstrapped from the plist", () => {
  for (const absent of [113, 125]) {
    const f = fakeLaunchctl({
      [`print ${TARGET}`]: [absent],
      [`bootstrap user/501 ${PLIST}`]: [0],
    });
    assert.deepEqual(ensureRegistered(f.options), { ok: true });
    assert.deepEqual(f.calls, [
      `print ${TARGET}`,
      `bootstrap user/501 ${PLIST}`,
    ]);
    // One launchctl call may take 5 seconds at most.
    assert.ok(
      f.timeouts.every((ms) => ms === 5000),
      String(f.timeouts),
    );
  }
  const registered = fakeLaunchctl({ [`print ${TARGET}`]: [0] });
  assert.deepEqual(ensureRegistered(registered.options), { ok: true });
  assert.deepEqual(registered.calls, [`print ${TARGET}`]);
});

test("ssh-route-launchd: bootstrap that races with chezmoi apply is accepted", () => {
  const raced = fakeLaunchctl({
    [`print ${TARGET}`]: [113, 0],
    [`bootstrap user/501 ${PLIST}`]: [5],
  });
  assert.deepEqual(ensureRegistered(raced.options), { ok: true });
  assert.deepEqual(raced.calls, [
    `print ${TARGET}`,
    `bootstrap user/501 ${PLIST}`,
    `print ${TARGET}`,
  ]);
  const lost = fakeLaunchctl({
    [`print ${TARGET}`]: [113],
    [`bootstrap user/501 ${PLIST}`]: [5],
  });
  const result = ensureRegistered(lost.options);
  assert.ok(!result.ok);
  assert.match(result.reason, /\b5\b/);
});

test("ssh-route-launchd: a missing plist, a timeout or an unexpected print fails", () => {
  const noPlist = fakeLaunchctl(
    { [`print ${TARGET}`]: [113] },
    { plist: false },
  );
  const missing = ensureRegistered(noPlist.options);
  assert.ok(!missing.ok);
  assert.match(missing.reason, /chezmoi apply/);
  const slow = fakeLaunchctl({ [`print ${TARGET}`]: ["timeout"] });
  assert.ok(!ensureRegistered(slow.options).ok);
  const odd = fakeLaunchctl({ [`print ${TARGET}`]: [1] });
  assert.ok(!ensureRegistered(odd.options).ok);
  for (const f of [noPlist, slow, odd]) {
    assert.ok(
      !f.calls.some((call) => call.startsWith("bootstrap")),
      f.calls.join("\n"),
    );
  }
});

test("ssh-route-launchd: restart kicks a registered job and registers a missing one", () => {
  const registered = fakeLaunchctl({
    [`print ${TARGET}`]: [0],
    [`kickstart -k ${TARGET}`]: [0],
  });
  assert.deepEqual(restartJob(registered.options), { ok: true });
  assert.deepEqual(registered.calls, [
    `print ${TARGET}`,
    `kickstart -k ${TARGET}`,
  ]);
  const missing = fakeLaunchctl({
    [`print ${TARGET}`]: [113],
    [`bootstrap user/501 ${PLIST}`]: [0],
  });
  assert.deepEqual(restartJob(missing.options), { ok: true });
  assert.ok(!missing.calls.some((call) => call.startsWith("kickstart")));
  assert.ok(missing.calls.includes(`bootstrap user/501 ${PLIST}`));
  const failing = fakeLaunchctl({
    [`print ${TARGET}`]: [0],
    [`kickstart -k ${TARGET}`]: [3],
  });
  const result = restartJob(failing.options);
  assert.ok(!result.ok);
  assert.match(result.reason, /\b3\b/);
});

test("ssh-route-launchd: waiting for the agent ends on the first answer or the cap", () => {
  let clock = 0;
  let asked = 0;
  const first = waitForAgent(() => ++asked > 3, {
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
  });
  assert.deepEqual(first, { ok: true });
  assert.equal(asked, 4);
  assert.equal(clock, 600, "three 200 ms sleeps");

  clock = 0;
  const never = waitForAgent(() => false, {
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
  });
  assert.ok(!never.ok);
  assert.equal(clock, 10_000);

  clock = 0;
  const short = waitForAgent(() => false, {
    env: { SSHK_AGENT_WAIT_SECONDS: "1" },
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
  });
  assert.ok(!short.ok);
  assert.equal(clock, 1000);
});

test("ssh-route-launchd: a bad SSHK_AGENT_WAIT_SECONDS falls back to the default cap", () => {
  for (const bad of ["0", "-1", "x", ""]) {
    let clock = 0;
    const result = waitForAgent(() => false, {
      env: { SSHK_AGENT_WAIT_SECONDS: bad },
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
      },
    });
    assert.ok(!result.ok);
    assert.equal(clock, 10_000, bad);
  }
});
