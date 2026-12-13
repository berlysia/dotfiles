// keys ssh unlock on a Mac registers the agent job and waits for the agent
// before op runs. The harness is in tests/lib/ssh-route-unlock-fixture.mjs.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { opts, setup } from "./lib/ssh-route-unlock-fixture.mjs";

describe("ssh-route-launchd (keys ssh on a Mac)", opts, () => {
  const firstIndex = (lines, prefix) =>
    lines.findIndex((l) => l.startsWith(prefix));

  test("ssh-route-launchd: unlock registers a missing job before op runs", async (t) => {
    const ctx = setup(t, { agent: false });
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err + r.out);
    const calls = ctx.calls();
    const bootstrap = firstIndex(calls, "launchctl bootstrap");
    const op = firstIndex(calls, "op ");
    assert.ok(bootstrap >= 0 && op > bootstrap, calls.join("\n"));
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
  });

  test("ssh-route-launchd: unlock stops with 4 before op when the agent is not available", async (t) => {
    const failing = setup(t, { agent: false });
    const a = await failing.unlock([], { FAKE_BOOTSTRAP_EXIT: "5" });
    assert.equal(a.status, 4, a.err);
    assert.ok(!failing.calls().some((l) => l.startsWith("op ")));

    const silent = setup(t, { agent: false });
    const b = await silent.unlock([], { FAKE_NO_START: "1" });
    assert.equal(b.status, 4, b.err);
    assert.ok(b.err.includes(silent.fixedSock), b.err);
    assert.ok(!silent.calls().some((l) => l.startsWith("op ")));
  });
});
