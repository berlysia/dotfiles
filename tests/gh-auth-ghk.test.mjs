import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  opts,
  setup,
  NO_TOKEN_ERR,
  runGhk,
  entries,
  lastLine,
} from "./gh-auth-ghk-fixture.mjs";
describe(
  "ghk unlock",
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
        assert.equal(lastLine(r.out), "ghk: mine ok; org ok");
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
        assert.equal(lastLine(r.out), "ghk: mine exit 3; org ok");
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
        assert.equal(lastLine(r.out), "ghk: mine exit 6; org exit 6");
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
        assert.equal(lastLine(r.out), "ghk: mine ok; org exit 7");
      },
    );

    test(
      "an AI environment is refused with 5 by both stages; no exec, no auth",
      opts,
      async (t) => {
        const ctx = setup(t, { token: false });
        ctx.set("exec-stderr", NO_TOKEN_ERR);
        const r = await runGhk(ctx, ["unlock"], {
          extraEnv: { FAKE_BUN_STUB: "0", CLAUDECODE: "1" },
        });
        assert.equal(r.status, 5, r.out);
        assert.equal(lastLine(r.out), "ghk: mine exit 5; org exit 5");
        assert.deepEqual(ctx.log(), []);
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
  "ghk login-org reaches only the login entry, with core dumps off",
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
