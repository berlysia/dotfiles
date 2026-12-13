// keys ssh lock, status and wait on a Mac use the fixed agent, and lock restarts
// an agent that does not answer. The harness is in
// tests/lib/ssh-route-unlock-fixture.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";
import { opts, realBun, setup } from "./lib/ssh-route-unlock-fixture.mjs";

describe("ssh-route-launchd (keys ssh lock and status on a Mac)", opts, () => {
  test("ssh-route-launchd: lock restarts an unreachable running agent", async (t) => {
    const reachable = setup(t);
    spawnSync("/usr/bin/ssh-add", [reachable.key.file], {
      env: { SSH_AUTH_SOCK: reachable.fixedSock },
    });
    const a = await reachable.keys("lock");
    assert.equal(a.status, 0, a.err);
    assert.ok(!reachable.calls().some((l) => l.startsWith("launchctl")));
    assert.deepEqual(reachable.heldIds(), []);

    const dead = setup(t);
    dead.stopAgent();
    const b = await dead.keys("lock");
    assert.equal(b.status, 0, b.err);
    assert.ok(
      dead
        .calls()
        .some((l) =>
          /^launchctl kickstart -k user\/\d+\/com\.berlysia\.ssh-route\.agent$/.test(
            l,
          ),
        ),
    );
    assert.deepEqual(dead.heldIds(), []);

    // An agent that never answers may hold keys: ssh-add is killed on its
    // time limit and has no exit status.
    const hung = setup(t);
    const h = await hung.keys("lock", [], { FAKE_ADD_HANG: "1" });
    assert.equal(h.status, 0, h.err);
    assert.ok(hung.calls().some((l) => l.startsWith("launchctl kickstart -k")));

    for (const env of [{ FAKE_KICK_EXIT: "3" }, { FAKE_NO_START: "1" }]) {
      const ctx = setup(t);
      ctx.stopAgent();
      const r = await ctx.keys("lock", [], env);
      assert.equal(r.status, 4, JSON.stringify(env) + r.err);
    }

    const absent = setup(t, { agent: false });
    const c = await absent.keys("lock");
    assert.equal(c.status, 0, c.err);
    assert.ok(
      !absent.calls().some((l) => /^launchctl (kickstart|bootstrap)/.test(l)),
    );
  });

  test("ssh-route-launchd: status and wait use the fixed agent on a Mac", async (t) => {
    const ctx = setup(t);
    const noXdg = { XDG_RUNTIME_DIR: undefined };
    const empty = await ctx.keys("status", [], noXdg);
    assert.match(empty.out, /agent running, no keys/);
    const add = () =>
      spawnSync("/usr/bin/ssh-add", [ctx.key.file], {
        env: { SSH_AUTH_SOCK: ctx.fixedSock },
      });
    const waiting = ctx.keys("wait", ["--timeout", "1"], {
      ...noXdg,
      SSHK_WAIT_INTERVAL_MS: "50",
    });
    setTimeout(add, 300);
    const done = await waiting;
    assert.equal(done.status, 0, done.err);
    const held = await ctx.keys("status", [], noXdg);
    assert.match(held.out, /agent running, 1 key/);
    assert.ok(
      ctx.log("ssh-add.log").length > 0,
      "ssh-add of OPENSSH_DIR was used",
    );

    // An empty HOME names HOME as the cause (keys-ssh.sh itself needs HOME,
    // so the TypeScript entry runs directly).
    for (const sub of ["status", "wait"]) {
      const r = spawnSync(
        realBun,
        [
          "--config=/dev/null",
          "--no-env-file",
          "run",
          path.join(ctx.share, "sshk.ts"),
          sub,
        ],
        {
          // bun puts its cache under a relative path when HOME is empty.
          cwd: ctx.root,
          env: { PATH: ctx.env.PATH, HOME: "", FAKE_STATE: ctx.state },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      if (sub === "wait") {
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /HOME/);
        assert.doesNotMatch(r.stderr, /XDG_RUNTIME_DIR/);
      } else {
        assert.match(r.stdout, /HOME/);
        assert.doesNotMatch(r.stdout, /XDG_RUNTIME_DIR/);
      }
    }
  });
});
