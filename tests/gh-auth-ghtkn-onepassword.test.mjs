import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, test } from "node:test";
import {
  shareSrc,
  bunDir,
  wrapper,
  terminal,
  opts,
  PASSPHRASE,
  ACCOUNT,
  slow,
  flow,
  runAsync,
  assertNoPassphrase,
  READ_FROM_OP,
} from "./gh-auth-ghtkn-fixture.mjs";
// Only process tests need checked, warmed executables.
before(() => flow({}, async (ctx) => ctx.prepareProcess()));

describe(
  "keys gh unlock mine with a 1Password item",
  { concurrency: 1 },
  () => {
    test("types the 1Password value through a terminal and exits 0", opts, () =>
      flow({}, async (ctx) => {
        const r = await runAsync(ctx, {
          process: true,
          extraEnv: { FAKE_UNLOCK_MODE: "accept" },
        });
        assert.equal(r.status, 0, r.out);
        assert.equal(ctx.received(), `${PASSPHRASE}\n`);
        assert.deepEqual(ctx.log(), [
          "restart ghtkn-agent.service",
          "unlock --enable-refresh",
        ]);
        assert.deepEqual(ctx.opCalls(), [
          ["account", "list", "--format", "json"],
          ["whoami", ...ACCOUNT],
          [
            "item",
            "get",
            "item-pp",
            "--vault",
            "vault1",
            "--format",
            "json",
            ...ACCOUNT,
          ],
        ]);
        assertNoPassphrase(ctx, r.out);
        assert.doesNotMatch(r.out, READ_FROM_OP);
      }),
    );

    test(
      "an AI environment is refused with 5 and 1Password stays closed",
      opts,
      () =>
        flow({}, async (ctx) => {
          const r = await runAsync(ctx, { extraEnv: { CLAUDECODE: "1" } });
          assert.equal(r.status, 5, r.out);
          assert.deepEqual(ctx.opCalls(), []);
          assert.deepEqual(ctx.log(), []);
        }),
    );

    test("no terminal is refused with 5 and 1Password stays closed", opts, () =>
      flow({}, async (ctx) => {
        const r = await runAsync(ctx, {
          command: [
            "perl",
            [
              "-MPOSIX",
              "-e",
              "POSIX::setsid() >= 0 or die $!; exec @ARGV or die $!",
              "--",
              "bash",
              wrapper,
              "unlock",
              "mine",
            ],
          ],
        });
        assert.equal(r.status, 5, r.out);
        assert.deepEqual(ctx.opCalls(), []);
      }),
    );

    test("a core limit that is not 0 exits 8 before 1Password", opts, () =>
      flow({}, async (ctx) => {
        const r = await runAsync(ctx, {
          command: terminal(
            `ulimit -c unlimited 2>/dev/null || ulimit -c 1; exec bun run ${path.join(shareSrc, "ghtkn-unlock.ts")}`,
          ),
        });
        assert.equal(r.status, 8, r.out);
        assert.deepEqual(ctx.opCalls(), []);
        assert.deepEqual(ctx.log(), []);
      }),
    );

    test("a lifetime cap that differs exits 3 before 1Password", opts, () =>
      flow({ cap: "2h" }, async (ctx) => {
        const r = await runAsync(ctx);
        assert.equal(r.status, 3, r.out);
        assert.deepEqual(ctx.opCalls(), []);
        assert.ok(!ctx.log().some((l) => l.startsWith("unlock")));
      }),
    );

    test("a restart that fails exits 4 before 1Password", opts, () =>
      flow({}, async (ctx) => {
        const r = await runAsync(ctx, { extraEnv: { FAKE_RESTART_EXIT: "1" } });
        assert.equal(r.status, 4, r.out);
        assert.deepEqual(ctx.opCalls(), []);
      }),
    );

    test(
      "an agent that stays silent keeps 1Password closed while waiting",
      opts,
      () =>
        flow({}, async (ctx) => {
          fs.writeFileSync(path.join(ctx.state, "info-broken"), "");
          ctx.prepareProcess();
          ctx.hasProcess = true;
          const child = spawn(...terminal(`exec bash ${wrapper} unlock mine`), {
            env: ctx.env,
            stdio: "ignore",
            detached: true,
          });
          const infoRequested = path.join(ctx.state, "info-requested");
          const deadline = Date.now() + 5000;
          while (!fs.existsSync(infoRequested) && Date.now() < deadline)
            await new Promise((r) => setTimeout(r, 10));
          assert.ok(
            fs.existsSync(infoRequested),
            "the agent was never queried",
          );
          assert.deepEqual(ctx.log(), ["restart ghtkn-agent.service"]);
          assert.deepEqual(ctx.opCalls(), []);
          process.kill(-child.pid, "SIGKILL");
        }),
    );

    test(
      "--manual, an empty item, an empty vault or a missing key type by hand",
      opts,
      async () => {
        const cases = [
          ["--manual", {}, ["--manual"], /--manual given/],
          ["an empty item", { item: "" }, [], /no 1Password item/],
          ["an empty vault", { vault: "" }, [], /no 1Password item/],
          [
            "a config without the key",
            { omitItemKey: true },
            [],
            /no 1Password item/,
          ],
        ];
        for (const [name, init, args, reason] of cases) {
          await flow(init, async (ctx) => {
            const r = await runAsync(ctx, { args });
            assert.equal(r.status, 0, `${name}: ${r.out}`);
            assert.match(r.out, reason, name);
            assert.match(r.out, READ_FROM_OP, name);
            assert.deepEqual(ctx.log(), [
              "restart ghtkn-agent.service",
              "unlock --enable-refresh",
            ]);
            assert.deepEqual(ctx.opCalls(), [], `${name}: op was called`);
          });
        }
      },
    );

    test(
      "a missing key file types by hand and explains the first unlock",
      opts,
      () =>
        flow({ key: false }, async (ctx) => {
          const r = await runAsync(ctx);
          assert.equal(r.status, 0, r.out);
          assert.match(
            r.out,
            /first unlock: create a long random password in 1Password/,
          );
          assert.match(r.out, /ghtkn has no key file yet/);
          assert.deepEqual(ctx.opCalls(), []);
        }),
    );

    test(
      "a script that is not installed types by hand before 1Password opens",
      opts,
      () =>
        flow({}, async (ctx) => {
          // Every tool the flow needs, except `script`; the outer terminal is
          // started by the test's own PATH.
          const toolbin = path.join(ctx.root, "toolbin");
          fs.mkdirSync(toolbin);
          for (const name of [
            "bash",
            "sh",
            "perl",
            "uname",
            "mkdir",
            "chmod",
            "cat",
            "env",
            "stty",
            "sleep",
          ]) {
            const found = spawnSync("sh", ["-c", `command -v ${name}`], {
              encoding: "utf8",
            }).stdout.trim();
            fs.symlinkSync(found, path.join(toolbin, name));
          }
          const pathVar = `${path.join(ctx.root, "bin")}:${bunDir}:${toolbin}`;
          const check = spawnSync("sh", ["-c", "command -v script"], {
            env: { PATH: pathVar },
          });
          assert.notEqual(
            check.status,
            0,
            "script is still reachable on the test PATH",
          );
          const r = await runAsync(ctx, { extraEnv: { PATH: pathVar } });
          assert.equal(r.status, 0, r.out);
          assert.match(
            r.out,
            process.platform === "darwin"
              ? /`\/usr\/bin\/script` was not found/
              : /`script` \(util-linux\) is not installed/,
          );
          assert.deepEqual(ctx.opCalls(), []);
        }),
    );

    test("a failing op types by hand with the Windows hint", opts, () =>
      flow({ opExe: true }, async (ctx) => {
        const r = await runAsync(ctx, { extraEnv: { FAKE_OP_FAIL: "1" } });
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /could not be read from 1Password/);
        assert.match(
          r.out,
          /approve the 1Password prompt on Windows \(op\.exe\)/,
        );
        assert.equal(ctx.itemGets().length, 1);
      }),
    );

    test(
      "a failing op over SSH types by hand with the op signin hint",
      opts,
      () =>
        flow({}, async (ctx) => {
          const r = await runAsync(ctx, {
            extraEnv: { FAKE_OP_FAIL: "1", SSH_CONNECTION: "1 2 3 4" },
          });
          assert.equal(r.status, 0, r.out);
          assert.match(r.out, /could not be read from 1Password/);
          assert.match(
            r.out,
            /sign in to the Linux op in this terminal \(op signin\)/,
          );
          assert.doesNotMatch(r.out, /op\.exe/);
        }),
    );

    test(
      "a value that cannot be typed falls back to typing by hand",
      opts,
      () =>
        flow({ value: "line one\nline two" }, async (ctx) => {
          const r = await runAsync(ctx);
          assert.equal(r.status, 0, r.out);
          assert.match(
            r.out,
            /could not be read from 1Password \(check the item and its password field/,
          );
          assert.equal(ctx.itemGets().length, 1);
          assert.ok(!r.out.includes("line one"));
          assert.equal(ctx.received(), null);
        }),
    );

    test(
      "a ghtkn that rejects the value exits 6 and does not fall back",
      opts,
      () =>
        flow({}, async (ctx) => {
          const r = await runAsync(ctx, {
            extraEnv: { FAKE_UNLOCK_MODE: "reject" },
          });
          assert.equal(r.status, 6, r.out);
          assert.match(r.out, /did not accept the passphrase from 1Password/);
          assert.match(r.out, /keys gh unlock mine --manual/);
          assert.match(r.out, /ghtkn info/);
          assert.equal(
            ctx.log().filter((l) => l.startsWith("unlock")).length,
            1,
          );
          assertNoPassphrase(ctx, r.out);
        }),
    );

    test("after a 6, the next call reads 1Password again", opts, () =>
      flow({}, async (ctx) => {
        const extraEnv = { FAKE_UNLOCK_MODE: "reject" };
        assert.equal((await runAsync(ctx, { extraEnv })).status, 6);
        assert.equal(ctx.itemGets().length, 1);
        assert.equal((await runAsync(ctx, { extraEnv })).status, 6);
        assert.equal(ctx.itemGets().length, 2);
      }),
    );

    test(
      "a ghtkn that exits before any prompt falls back, with one op read",
      opts,
      () =>
        flow({}, async (ctx) => {
          const r = await runAsync(ctx, {
            extraEnv: { FAKE_UNLOCK_MODE: "early-once" },
          });
          assert.equal(r.status, 0, r.out);
          assert.match(r.out, /could not type through a pseudo-terminal/);
          assert.equal(ctx.itemGets().length, 1);
          assert.equal(
            ctx.log().filter((l) => l.startsWith("unlock")).length,
            2,
          );
        }),
    );

    test("by hand, ghtkn's own exit code 6 is passed through", opts, () =>
      flow({}, async (ctx) => {
        const r = await runAsync(ctx, {
          args: ["--manual"],
          extraEnv: { FAKE_UNLOCK_EXIT: "6" },
        });
        assert.equal(r.status, 6, r.out);
        assert.deepEqual(ctx.opCalls(), []);
      }),
    );

    test("--help names --manual and the exit codes 6-8", opts, () => {
      const r = spawnSync("bash", [wrapper, "unlock", "mine", "--help"], {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: process.platform === "darwin" ? "/tmp" : os.tmpdir(),
        },
      });
      assert.equal(r.status, 0);
      assert.match(r.stdout, /--manual/);
      // keys gh's usage names the three codes as the range "6-8".
      assert.match(r.stdout, /(^|[ ,])6-8 [a-z]/m);
    });

    test(
      "an op that prints the value on stderr does not put it on the screen",
      {
        ...opts,
      },
      () =>
        flow({}, async (ctx) => {
          const r = await runAsync(ctx, {
            extraEnv: {
              FAKE_OP_FAIL: "1",
              FAKE_OP_STDERR: `bad ${PASSPHRASE}`,
            },
          });
          assertNoPassphrase(ctx, r.out);
        }),
    );
  },
);

describe(
  "keys gh unlock mine waiting out the limits (slow)",
  { concurrency: 1 },
  () => {
    test("a silent agent exits 4 after 5 s", slow, () =>
      flow({}, async (ctx) => {
        fs.writeFileSync(path.join(ctx.state, "info-broken"), "");
        const r = await runAsync(ctx, { process: true });
        assert.equal(r.status, 4, r.out);
        assert.deepEqual(ctx.opCalls(), []);
      }),
    );

    test(
      "written but never finishing restarts an unlocked agent and exits 7",
      slow,
      () =>
        flow({}, async (ctx) => {
          const r = await runAsync(ctx, {
            process: true,
            extraEnv: { FAKE_UNLOCK_MODE: "accept-hang" },
          });
          assert.equal(r.status, 7, r.out);
          assert.equal(ctx.received(), `${PASSPHRASE}\n`);
          assert.equal(
            fs.readFileSync(path.join(ctx.state, "agent"), "utf8").trim(),
            "locked",
          );
          assert.equal(
            ctx.log().filter((line) => line === "restart ghtkn-agent.service")
              .length,
            2,
          );
          assert.equal(
            spawnSync("pgrep", ["-f", ctx.root]).stdout.length,
            0,
            "left a process",
          );
        }),
    );

    test("written but never finishing, still locked, exits 7", slow, () =>
      flow({}, async (ctx) => {
        const r = await runAsync(ctx, {
          process: true,
          extraEnv: { FAKE_UNLOCK_MODE: "hang" },
        });
        assert.equal(r.status, 7, r.out);
        assert.match(r.out, /did not finish in time/);
        assertNoPassphrase(ctx, r.out);
        assert.equal(
          spawnSync("pgrep", ["-f", ctx.root]).stdout.length,
          0,
          "left a process",
        );
      }),
    );
  },
);
