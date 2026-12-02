import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import {
  opts,
  setup,
  NO_TOKEN_ERR,
  NOT_RUNNING_ERR,
  start,
  runGhk,
  lastLine,
} from "./gh-auth-ghk-fixture.mjs";
describe(
  "no App token yet",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    const noToken = (t) => {
      const ctx = setup(t, { token: false });
      ctx.set("exec-stderr", NO_TOKEN_ERR);
      return ctx;
    };

    test(
      "y at the prompt starts ghtkn auth with core dumps off; exit 0",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const r = await runGhk(ctx, ["unlock", "mine"], { answer: "y\n" });
        assert.equal(r.status, 0, r.out);
        assert.match(
          r.out,
          /no GitHub App token yet\. Start the device flow now\? \[y\/N\]/,
        );
        assert.deepEqual(
          ctx.log().filter((l) => l.startsWith("ghtkn")),
          ["ghtkn exec", "ghtkn auth"],
        );
        assert.equal(
          fs.readFileSync(path.join(ctx.state, "auth-core"), "utf8").trim(),
          "0",
          "ulimit -c inside ghtkn auth",
        );
      },
    );

    test("N at the prompt starts no auth and exits 0", opts, async (t) => {
      const ctx = noToken(t);
      const r = await runGhk(ctx, ["unlock", "mine"], { answer: "n\n" });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /run keys gh unlock mine again when ready/);
      assert.ok(!ctx.log().includes("ghtkn auth"));
    });

    test(
      "without a target, N shows mine as skipped (no token)",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const r = await runGhk(ctx, ["unlock"], { answer: "\n" });
        assert.equal(r.status, 0, r.out);
        assert.equal(
          lastLine(r.out),
          "keys gh: mine skipped (no token); org ok",
        );
        assert.ok(!ctx.log().includes("ghtkn auth"));
      },
    );

    test(
      "no terminal counts as N: no prompt, no auth, exit 0",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const r = await runGhk(ctx, ["unlock", "mine"], { tty: false });
        assert.equal(r.status, 0, r.out);
        assert.doesNotMatch(r.out, /\[y\/N\]/);
        assert.match(r.out, /run keys gh unlock mine again when ready/);
        assert.ok(!ctx.log().includes("ghtkn auth"));
      },
    );

    test("a failing ghtkn auth exits 11", opts, async (t) => {
      const ctx = noToken(t);
      const r = await runGhk(ctx, ["unlock", "mine"], {
        answer: "y\n",
        extraEnv: { FAKE_AUTH_EXIT: "1" },
      });
      assert.equal(r.status, 11, r.out);
      assert.ok(ctx.log().includes("ghtkn auth"));
    });

    test(
      "the agent not running is exit 10, with the reason, and no auth",
      opts,
      async (t) => {
        const ctx = setup(t, { token: false });
        ctx.set("exec-stderr", NOT_RUNNING_ERR);
        const r = await runGhk(ctx, ["unlock", "mine"], { answer: "y\n" });
        assert.equal(r.status, 10, r.out);
        assert.match(
          r.out,
          /keys gh unlock mine: cannot check the GitHub App token: the ghtkn agent is not running/,
        );
        assert.doesNotMatch(r.out, /\[y\/N\]/);
        assert.ok(!ctx.log().includes("ghtkn auth"));
      },
    );

    test(
      'an error text without error="..." is exit 10 with a generic reason',
      opts,
      async (t) => {
        const ctx = setup(t, { token: false });
        ctx.set("exec-stderr", "boom\n");
        const r = await runGhk(ctx, ["unlock", "mine"]);
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /cannot check the GitHub App token: ghtkn failed/);
      },
    );

    test(
      "two keys gh unlock mine at once start ghtkn auth only once",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const first = start(ctx, ["unlock", "mine"], {
          answer: "y\n",
          extraEnv: { FAKE_AUTH_HOLD: "1" },
        });
        // The first holds the auth lock from its prompt until auth ends.
        for (let i = 0; i < 400 && !/\[y\/N\]/.test(first.out()); i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.match(first.out(), /\[y\/N\]/);
        const second = start(ctx, ["unlock", "mine"]);
        const b = await second.done;
        ctx.set("auth-release");
        const a = await first.done;
        assert.equal(a.status, 0, a.out);
        assert.equal(b.status, 9, b.out);
        assert.match(b.out, /another keys gh is checking the App token/);
        assert.equal(ctx.log().filter((l) => l === "ghtkn auth").length, 1);
      },
    );
  },
);
