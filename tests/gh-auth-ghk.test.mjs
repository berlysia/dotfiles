import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import {
  opts,
  setup,
  NO_TOKEN_ERR,
  runGhk,
  entries,
  lastLine,
} from "./gh-auth-ghk-fixture.mjs";

for (const state of ["running", "waiting", "absent"]) {
  for (const target of ["org", "mine"]) {
    describe(
      `Darwin lock ${target} uses launchctl and treats ${state} jobs correctly`,
      opts,
      () => {
        let ctx;
        const cleanups = [];
        before(() => {
          ctx = setup({ after: (fn) => cleanups.push(fn) });
          const bin = path.join(ctx.root, "bin");
          ctx.env.FAKE_LAUNCHD_STATE = state;
          writeFakeBin(path.join(bin, "uname"), "#!/bin/sh\necho Darwin\n");
          writeFakeBin(
            path.join(bin, "launchctl"),
            `#!/bin/sh
echo "launchctl $*" >> "$FAKE_STATE/log"
if [ "$1" = print ]; then
  echo "state = $FAKE_LAUNCHD_STATE"
  [ "$FAKE_LAUNCHD_STATE" != absent ]; exit $?
fi
[ "$1" = kickstart ] && [ "$2" = -k ]
`,
          );
        });
        after(() => {
          for (const cleanup of cleanups.reverse()) cleanup();
        });
        test("checks state and restarts only a running job", async () => {
          const result = await runGhk(ctx, ["lock", target], { tty: false });
          assert.equal(result.status, 0, result.out);
          if (target === "org") {
            const label = `gui/${process.getuid()}/com.berlysia.gh-auth.org-agent`;
            const calls = [`launchctl print ${label}`];
            if (state === "running") {
              calls.push(`launchctl kickstart -k ${label}`);
            } else {
              assert.match(result.out, /keys gh lock org: already closed/);
            }
            assert.deepEqual(ctx.log(), calls);
            assert.equal(
              fs.statSync(path.join(ctx.env.HOME, ".cache/gh-auth/run")).mode &
                0o777,
              0o700,
            );
            return;
          }
          const kickstarts = ctx
            .log()
            .filter((line) => line.startsWith("launchctl kickstart"));
          assert.equal(kickstarts.length, state === "running" ? 1 : 0);
          if (state === "running") {
            assert.match(
              kickstarts[0],
              new RegExp(
                `kickstart -k gui/\\d+/com\\.berlysia\\.gh-auth\\.pat-agent$`,
              ),
            );
          } else assert.match(result.out, /pat already closed/);
        });
      },
    );
  }
}
describe(
  "keys gh unlock",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    test(
      "without a target unlocks mine then org; both 0 gives 0",
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, ["unlock"]);
        assert.equal(r.status, 0, r.out);
        assert.deepEqual(entries(ctx), [
          "entry mine  op= core=0",
          "entry org  op= core=0",
        ]);
        assert.equal(lastLine(r.out), "keys gh: mine ok; org ok");
      },
    );

    test(
      "mine 3 and org 0: both are tried, exit 3, the last line says which",
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, ["unlock"], {
          extraEnv: { STUB_MINE_EXIT: "3" },
        });
        assert.equal(r.status, 3, r.out);
        assert.equal(entries(ctx).length, 2);
        assert.equal(lastLine(r.out), "keys gh: mine exit 3; org ok");
        // A failed unlock goes no further: the App token is not checked.
        assert.ok(!ctx.log().includes("ghtkn exec"));
      },
    );

    test(
      "mine 6 and org 6: the last line tells the two stages apart",
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, ["unlock"], {
          extraEnv: { STUB_MINE_EXIT: "6", STUB_ORG_EXIT: "6" },
        });
        assert.equal(r.status, 6, r.out);
        assert.equal(lastLine(r.out), "keys gh: mine exit 6; org exit 6");
      },
    );

    test(
      "the first failing stage decides the exit code (org 7 after mine 0)",
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, ["unlock"], {
          extraEnv: { STUB_ORG_EXIT: "7" },
        });
        assert.equal(r.status, 7, r.out);
        assert.equal(lastLine(r.out), "keys gh: mine ok; org exit 7");
      },
    );

    test(
      "an AI environment is refused with 5 by both stages; no exec, no auth",
      opts,
      async (t) => {
        const ctx = setup(t, { token: false });
        ctx.set("exec-stderr", NO_TOKEN_ERR);
        const r = await runGhk(ctx, ["unlock"], {
          tty: true,
          extraEnv: { FAKE_BUN_STUB: "0", CLAUDECODE: "1" },
        });
        assert.equal(r.status, 5, r.out);
        assert.equal(lastLine(r.out), "keys gh: mine exit 5; org exit 5");
        assert.deepEqual(ctx.log(), []);
      },
    );

    test(
      "unlock mine without a terminal is refused with 5 and says only a human unlocks",
      opts,
      async (t) => {
        const ctx = setup(t, { token: false });
        const r = await runGhk(ctx, ["unlock", "mine"], {
          tty: false,
          extraEnv: { FAKE_BUN_STUB: "0" },
        });
        assert.equal(r.status, 5, r.out);
        assert.match(r.out, /only a human at a terminal unlocks the agent/);
      },
    );

    test(
      "the App token check passing asks nothing and starts no auth",
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, ["unlock", "mine"]);
        assert.equal(r.status, 0, r.out);
        assert.doesNotMatch(r.out, /device flow|\[y\/N\]/);
        assert.deepEqual(
          ctx.log().filter((l) => l.startsWith("ghtkn")),
          ["ghtkn exec"],
        );
      },
    );

    test(
      "--manual reaches mine only; org gets no argument",
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, ["unlock", "--manual"]);
        assert.equal(r.status, 0, r.out);
        assert.deepEqual(entries(ctx), [
          "entry mine --manual op= core=0",
          "entry org  op= core=0",
        ]);
      },
    );

    test("GH_AUTH_OP reaches the org stage", opts, async (t) => {
      const ctx = setup(t);
      const r = await runGhk(ctx, ["unlock", "org"], {
        extraEnv: { GH_AUTH_OP: "op" },
      });
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(entries(ctx), ["entry org  op=op core=0"]);
    });
  },
);

test(
  "keys gh login-org reaches only the login entry, with core dumps off",
  opts,
  async (t) => {
    const ctx = setup(t);
    const r = await runGhk(ctx, ["login-org"], {
      extraEnv: { STUB_LOGIN_EXIT: "4" },
    });
    assert.equal(r.status, 4, r.out);
    assert.deepEqual(entries(ctx), ["entry login  op= core=0"]);
  },
);
