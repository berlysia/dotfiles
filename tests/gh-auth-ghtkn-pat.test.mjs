import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  opts,
  flow,
  runAsync,
  assertNoPassphrase,
} from "./gh-auth-ghtkn-fixture.mjs";
describe(
  "PAT loading on every successful mine exit",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    const rows = [
      { name: "already unlocked", init: { agent: "unlocked" } },
      {
        name: "1Password passphrase",
        env: { FAKE_UNLOCK_MODE: "accept" },
        items: ["item-pp", "pat-item"],
      },
      { name: "manual", args: ["--manual"] },
      { name: "passphrase item unset", init: { item: "" } },
      { name: "first unlock without a key", init: { key: false } },
      {
        name: "pty cannot start and falls back",
        env: { FAKE_UNLOCK_MODE: "early-once" },
        items: ["item-pp", "pat-item"],
      },
      {
        name: "untypable passphrase falls back",
        init: { value: "line one\nline two" },
        items: ["item-pp", "pat-item"],
      },
    ];
    for (const row of rows)
      test(row.name, opts, () =>
        flow({ pat: true, ...row.init }, async (ctx) => {
          const result = await runAsync(ctx, {
            args: row.args,
            extraEnv: { FAKE_OP_REQUIRE_SIGNIN: "1", ...row.env },
          });
          assert.equal(result.status, 0, result.out);
          assert.equal(
            ctx.opCalls().filter((args) => args[0] === "signin").length,
            1,
          );
          assert.deepEqual(
            ctx.itemGets().map((args) => args[2]),
            row.items ?? ["pat-item"],
          );
          assert.equal(
            ctx.patRequests.filter((request) => request.op === "load").length,
            1,
          );
          assert.equal(
            ctx.log().filter((line) => line === "restart gh-pat-agent.service")
              .length,
            1,
          );
          assertNoPassphrase(ctx, result.out);
        }),
      );

    test("an open PAT requires neither op nor a restart", opts, () =>
      flow({ pat: true, patOpen: true, agent: "unlocked" }, async (ctx) => {
        const result = await runAsync(ctx);
        assert.equal(result.status, 0, result.out);
        assert.deepEqual(ctx.opCalls(), []);
        assert.deepEqual(ctx.log(), []);
        assert.deepEqual(ctx.patRequests, [{ op: "get", kind: "pat" }]);
      }),
    );

    for (const agent of ["unlocked", "locked"])
      test(`failed sign-in is not retried (${agent})`, opts, () =>
        flow({ pat: true, agent }, async (ctx) => {
          const result = await runAsync(ctx, {
            extraEnv: { FAKE_OP_REQUIRE_SIGNIN: "1", FAKE_OP_SIGNIN_FAIL: "1" },
          });
          assert.equal(result.status, 0, result.out);
          assert.equal(
            ctx.opCalls().filter((args) => args[0] === "signin").length,
            1,
          );
          assert.match(
            result.out,
            /ghk unlock mine: the pat agent was not loaded \(1Password could not be opened\);/,
          );
          assert.equal(
            ctx.patRequests.some((request) => request.op === "load"),
            false,
          );
          assert.equal(
            ctx.log().includes("restart gh-pat-agent.service"),
            false,
          );
        }),
      );

    test("ghtkn exit 6 never queries or loads the PAT", opts, () =>
      flow({ pat: true }, async (ctx) => {
        const result = await runAsync(ctx, {
          args: ["--manual"],
          extraEnv: { FAKE_UNLOCK_EXIT: "6" },
        });
        assert.equal(result.status, 6, result.out);
        assert.deepEqual(ctx.patRequests, []);
        assert.deepEqual(ctx.opCalls(), []);
      }),
    );

    test(
      "an expired PAT preserves ghtkn success and prints one diagnostic",
      opts,
      () =>
        flow(
          { pat: true, patExpired: true, agent: "unlocked" },
          async (ctx) => {
            const result = await runAsync(ctx, {
              extraEnv: { FAKE_OP_REQUIRE_SIGNIN: "1", TZ: "UTC" },
            });
            assert.equal(result.status, 0, result.out);
            assert.match(
              result.out,
              /the pat agent was not loaded \(the PAT expired at 2000-01-01 00:00 UTC\); create a new public_repo PAT/,
            );
            assert.equal(
              result.out
                .split(/\r?\n/)
                .filter((line) => line.includes("the pat agent was not loaded"))
                .length,
              1,
            );
            assert.equal(
              ctx.patRequests.some((request) => request.op === "load"),
              false,
            );
          },
        ),
    );
  },
);
