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
  STOPPED_INFO,
  runGhk,
  lastLine,
} from "./gh-auth-ghk-fixture.mjs";
describe(
  "ghk lock",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    const running = (ctx) => {
      ctx.set(
        "info",
        JSON.stringify({ agent: { running: true, locked: false } }, null, 2),
      );
      ctx.set("org-active");
    };

    test(
      "closes both; ghtkn agent lock failing (1) still restarts org; exit 1",
      opts,
      async (t) => {
        const ctx = setup(t);
        running(ctx);
        const r = await runGhk(ctx, ["lock"], {
          extraEnv: { FAKE_LOCK_EXIT: "1" },
        });
        assert.equal(r.status, 1, r.out);
        assert.deepEqual(ctx.log(), [
          "ghtkn agent lock",
          "systemctl restart gh-org-agent.service",
        ]);
        assert.equal(lastLine(r.out), "ghk: mine exit 1; org ok");
      },
    );

    test(
      "both closing gives 0 and needs no human (no terminal, AI environment)",
      opts,
      async (t) => {
        const ctx = setup(t);
        running(ctx);
        const r = await runGhk(ctx, ["lock"], {
          tty: false,
          extraEnv: { CLAUDECODE: "1" },
        });
        assert.equal(r.status, 0, r.out);
        assert.equal(lastLine(r.out), "ghk: mine ok; org ok");
        // ghk is the command to type; ghtkn's own hint stays hidden.
        assert.ok(!r.out.includes("ghtkn agent unlock"), r.out);
      },
    );

    test(
      "stopped agents are 'already closed' with 0 and nothing is run",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", STOPPED_INFO);
        const mine = await runGhk(ctx, ["lock", "mine"]);
        assert.equal(mine.status, 0, mine.out);
        assert.match(mine.out, /ghk lock mine: ghtkn already closed/);
        assert.match(mine.out, /ghk lock mine: pat already closed/);
        const org = await runGhk(ctx, ["lock", "org"]);
        assert.equal(org.status, 0, org.out);
        assert.match(org.out, /ghk lock org: already closed/);
        assert.deepEqual(ctx.log(), []);
      },
    );

    for (const [target, lockFile, forbidden] of [
      ["org", "org.lock", "systemctl restart gh-org-agent.service"],
      ["mine", "ghtkn-unlock.lock", "ghtkn agent lock"],
    ]) {
      test(
        `ghk lock ${target} while an unlock holds ${lockFile} exits 9 and does not close`,
        opts,
        async (t) => {
          const ctx = setup(t);
          running(ctx);
          fs.mkdirSync(ctx.lockDir, { mode: 0o700 });
          const holder = spawn(
            realPerl,
            [
              flockHelper,
              path.join(ctx.lockDir, lockFile),
              "sh",
              "-c",
              "echo held; sleep 30",
            ],
            { stdio: ["ignore", "pipe", "ignore"], detached: true },
          );
          // The whole group: flock waits on a child that would outlive a plain kill.
          ctx.onCleanup(() => process.kill(-holder.pid, "SIGKILL"));
          await new Promise((resolve) => holder.stdout.once("data", resolve));
          const r = await runGhk(ctx, ["lock", target]);
          assert.equal(r.status, 9, r.out);
          assert.match(r.out, /an unlock is in progress/);
          assert.ok(!ctx.log().includes(forbidden), ctx.log().join("\n"));
        },
      );
    }
  },
);

test(
  "Darwin lock org reports the unavailable service operation",
  opts,
  async (t) => {
    const ctx = setup(t);
    fs.writeFileSync(
      path.join(ctx.root, "bin/uname"),
      "#!/bin/sh\necho Darwin\n",
      { mode: 0o755 },
    );
    const r = await runGhk(ctx, ["lock", "org"], { tty: false });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /not available on this OS yet/);
    assert.deepEqual(ctx.log(), []);
    assert.equal(
      fs.statSync(path.join(ctx.env.HOME, ".cache/gh-auth/run")).mode & 0o777,
      0o700,
    );
  },
);
