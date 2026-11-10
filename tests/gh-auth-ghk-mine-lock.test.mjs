import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import {
  realPerl,
  flockHelper,
  opts,
  setup,
  LOCKED_INFO,
  STOPPED_INFO,
  start,
  runGhk,
} from "./gh-auth-ghk-fixture.mjs";
describe(
  "mine lock closes ghtkn and pat under one lock",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    for (const [name, running, mineExit, patExit, expected] of [
      ["ghtkn stopped", false, 0, 0, 0],
      ["ghtkn lock failed", true, 6, 0, 6],
      ["pat restart failed", true, 0, 7, 7],
      ["both failed", true, 6, 7, 6],
    ]) {
      test(name, opts, async (t) => {
        const ctx = setup(t);
        ctx.set("info", running ? LOCKED_INFO : STOPPED_INFO);
        ctx.set("pat-active");
        const result = await runGhk(ctx, ["lock", "mine"], {
          tty: false,
          extraEnv: {
            FAKE_LOCK_EXIT: String(mineExit),
            FAKE_PAT_RESTART_EXIT: String(patExit),
          },
        });
        assert.equal(result.status, expected, result.out);
        assert.deepEqual(ctx.log(), [
          ...(running ? ["ghtkn agent lock"] : []),
          "systemctl restart gh-pat-agent.service",
        ]);
        assert.match(result.out, /ghk lock mine: ghtkn/);
        assert.match(result.out, /ghk lock mine: pat/);
        if (!running) assert.match(result.out, /ghtkn already closed/);
        if (mineExit) assert.match(result.out, /ghtkn could not lock/);
        if (patExit) assert.match(result.out, /pat could not close/);
      });
    }

    test(
      "an inactive pat is not restarted even when ghtkn is running",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", LOCKED_INFO);
        const result = await runGhk(ctx, ["lock", "mine"]);
        assert.equal(result.status, 0, result.out);
        assert.deepEqual(ctx.log(), ["ghtkn agent lock"]);
        assert.match(result.out, /pat already closed/);
      },
    );

    test(
      "one 0.2 second wait, no operations on timeout even if ghtkn is stopped",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", STOPPED_INFO);
        ctx.set("pat-active");
        fs.mkdirSync(ctx.lockDir, { mode: 0o700 });
        const holder = spawn(
          realPerl,
          [
            flockHelper,
            path.join(ctx.lockDir, "ghtkn-unlock.lock"),
            "sh",
            "-c",
            "echo held; sleep 30",
          ],
          {
            stdio: ["ignore", "pipe", "ignore"],
            detached: true,
          },
        );
        ctx.onCleanup(() => process.kill(-holder.pid, "SIGKILL"));
        await new Promise((resolve) => holder.stdout.once("data", resolve));
        const result = await runGhk(ctx, ["lock", "mine"], {
          tty: false,
          extraEnv: { GH_AUTH_LOCK_WAIT_SECONDS: "0.2" },
        });
        assert.equal(result.status, 9, result.out);
        assert.deepEqual(ctx.log(), []);
        // One flock call with the injected wait proves a single wait; a
        // wall-clock bound failed under a loaded full run (spawn alone > 1 s).
        assert.deepEqual(
          fs
            .readFileSync(path.join(ctx.state, "flock-log"), "utf8")
            .trim()
            .split("\n"),
          ["-w 0.2 -E 209 9"],
        );
      },
    );

    test(
      "lock waits for unlock's PAT load, then closes both",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", LOCKED_INFO);
        ctx.set("pat-active");
        const unlock = start(ctx, ["unlock", "mine"], {
          tty: false,
          extraEnv: { STUB_PAT_LOAD: "1" },
        });
        const deadline = Date.now() + 3000;
        while (!fs.existsSync(path.join(ctx.state, "pat-read-started"))) {
          assert.ok(Date.now() < deadline, "unlock did not take its lock");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const lock = start(ctx, ["lock", "mine"], {
          tty: false,
          extraEnv: { GH_AUTH_LOCK_WAIT_SECONDS: "2" },
        });
        const [unlocked, locked] = await Promise.all([unlock.done, lock.done]);
        assert.equal(unlocked.status, 0, unlocked.out);
        assert.equal(locked.status, 0, locked.out);
        assert.deepEqual(
          ctx
            .log()
            .filter(
              (line) =>
                line === "pat load" ||
                line === "ghtkn agent lock" ||
                line.startsWith("systemctl restart"),
            ),
          [
            "pat load",
            "ghtkn agent lock",
            "systemctl restart gh-pat-agent.service",
          ],
        );
      },
    );

    test("untargeted lock closes all three agents", opts, async (t) => {
      const ctx = setup(t);
      ctx.set("info", LOCKED_INFO);
      ctx.set("pat-active");
      ctx.set("org-active");
      const result = await runGhk(ctx, ["lock"], { tty: false });
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(ctx.log(), [
        "ghtkn agent lock",
        "systemctl restart gh-pat-agent.service",
        "systemctl restart gh-org-agent.service",
      ]);
    });

    test("help describes three agents", opts, async (t) => {
      const ctx = setup(t);
      const result = await runGhk(ctx, ["--help"]);
      assert.match(result.out, /three agents/);
      assert.match(result.out, /mine.*ghtkn.*PAT/i);
    });
  },
);

test(
  "two mine locks serialize; the one-second waiter exits 9",
  opts,
  async (t) => {
    const ctx = setup(t);
    ctx.set("info", LOCKED_INFO);
    const first = start(ctx, ["lock", "mine"], {
      tty: false,
      extraEnv: { FAKE_LOCK_SLEEP: "2" },
    });
    const deadline = Date.now() + 5000;
    while (!ctx.log().includes("ghtkn agent lock") && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      ctx.log().includes("ghtkn agent lock"),
      "first lock did not start",
    );
    const second = await runGhk(ctx, ["lock", "mine"], {
      tty: false,
      extraEnv: { GH_AUTH_LOCK_WAIT_SECONDS: "1" },
    });
    const firstResult = await first.done;
    assert.equal(firstResult.status, 0, firstResult.out);
    assert.equal(second.status, 9, second.out);
    assert.match(second.out, /an unlock is in progress/);
    assert.equal(
      ctx.log().filter((line) => line === "ghtkn agent lock").length,
      1,
    );
  },
);
