import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  setup,
  argv,
  run,
  opts,
  flow,
  runAsync,
} from "./gh-auth-ghtkn-fixture.mjs";
describe("portable agent restart", () => {
  test("restart waits for locked; restart failure and locked timeout are distinct", async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "reset-")),
    );
    try {
      writeFakeBin(
        path.join(root, "systemctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/log"
[ ! -f "$HOME/restart-fails" ]
`,
      );
      writeFakeBin(
        path.join(root, "launchctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/log"
[ ! -f "$HOME/restart-fails" ]
`,
      );
      writeFakeBin(
        path.join(root, "ghtkn"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/log"
if [ -f "$HOME/unlocked" ]; then
  echo '{"agent":{"running":true,"locked":false}}'
else
  echo '{"agent":{"running":true,"locked":true}}'
fi
`,
      );
      const env = {
        HOME: root,
        XDG_CONFIG_HOME: root,
        XDG_DATA_HOME: root,
        XDG_RUNTIME_DIR: root,
        PATH: root,
      };
      const { restartAgentUnit, waitForLockedAgent, resetGhtknAgent } =
        await import("../home/dot_local/share/gh-auth/ghtkn-unlock.ts");
      assert.deepEqual(await resetGhtknAgent(env, "linux"), { ok: true });
      assert.equal(
        fs.readFileSync(path.join(root, "log"), "utf8"),
        "--user restart ghtkn-agent.service\ninfo\n",
      );
      fs.writeFileSync(path.join(root, "restart-fails"), "");
      assert.equal(restartAgentUnit(env, "linux").ok, false);
      fs.writeFileSync(path.join(root, "unlocked"), "");
      assert.deepEqual(await waitForLockedAgent(env, 30), {
        ok: false,
        reason: "ghtkn-agent.service did not answer locked after the restart",
      });
      fs.mkdirSync(path.join(root, ".config/gh-auth"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".config/gh-auth/launchd-domain"),
        "gui\n",
      );
      assert.equal(restartAgentUnit(env, "darwin").ok, false);
      fs.rmSync(path.join(root, "restart-fails"));
      fs.rmSync(path.join(root, "unlocked"));
      assert.deepEqual(await resetGhtknAgent(env, "darwin"), { ok: true });
      assert.match(
        fs.readFileSync(path.join(root, "log"), "utf8"),
        /kickstart -k gui\/\d+\/com\.berlysia\.gh-auth\.ghtkn-agent\ninfo\n$/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

for (const failure of [
  "none",
  "restart",
  "print",
  "kind",
  "bun",
  "supervisor",
  "short",
  "missing",
  "truncated",
]) {
  test(
    `darwin ghtkn ${failure}: checks the job before unlocking`,
    opts,
    async () => {
      const ctx = setup();
      ctx.launchdFailure = failure;
      const result = await run(ctx, { platform: "darwin" });
      assert.equal(
        result.status,
        failure === "none" ? 0 : failure === "restart" ? 4 : 3,
        result.out,
      );
      assert.equal(
        ctx.log().some((line) => line.startsWith("unlock")),
        failure === "none",
        result.out,
      );
      if (failure !== "none" && failure !== "restart")
        assert.match(result.out, /launchctl print/);
    },
  );
}

// FAKE_UNLOCK_MODE (the pseudo-terminal flow): accept / reject read one line
// from the terminal after the prompt; accept-hang unlocks and then never exits;
// hang never unlocks and never exits; early-once exits 1 before any prompt the
// first time only. FAKE_UNLOCK_EXIT is the terminal flow's exit code.
test("success reports the ghtkn unit stop time in Asia/Tokyo", opts, () =>
  flow({}, async (ctx) => {
    const completion = Date.parse("2026-11-06T13:31:00.000Z") / 1000;
    const r = await runAsync(ctx, {
      extraEnv: {
        FAKE_UNLOCK_MODE: "accept",
        FAKE_UNLOCK_COMPLETED_AT: String(completion),
        TZ: "Asia/Tokyo",
      },
    });
    assert.equal(r.status, 0, r.out);
    assert.match(
      r.out,
      /the ghtkn agent stays unlocked until it stops \(450 min, until 2026-11-07 06:00 JST\)/,
    );
  }),
);

test(
  "a failed stop-time query prints only the lifetime and exits 0",
  opts,
  () =>
    flow({ stopTimeFailure: true }, async (ctx) => {
      const r = await runAsync(ctx, {
        extraEnv: { FAKE_UNLOCK_MODE: "accept", TZ: "Asia/Tokyo" },
      });
      assert.equal(r.status, 0, r.out);
      assert.match(
        r.out,
        /the ghtkn agent stays unlocked until it stops \(450 min\)/,
      );
      assert.doesNotMatch(
        r.out,
        /the ghtkn agent stays unlocked until it stops \(450 min, until /,
      );
    }),
);

test(
  "a matching cap restarts the agent and unlocks with refresh",
  opts,
  async () => {
    const ctx = setup();
    const r = await run(ctx);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(ctx.log(), [
      "restart ghtkn-agent.service",
      "unlock --enable-refresh",
    ]);
  },
);

for (const [name, init] of [
  ["an infinite cap", { cap: "infinity" }],
  ["a different finite cap", { cap: "2h" }],
  ["a pending daemon-reload", { reload: "yes" }],
]) {
  test(`${name} exits 3 without unlocking`, opts, async () => {
    const ctx = setup(init);
    const r = await run(ctx);
    assert.equal(r.status, 3, r.out);
    assert.ok(!ctx.log().some((l) => l.startsWith("unlock")));
    assert.match(r.out, /not unlocking/);
  });
}

test(
  "a cap lifted between restart and unlock is caught (read after)",
  opts,
  async () => {
    const ctx = setup();
    fs.writeFileSync(path.join(ctx.state, "cap-after-restart"), "infinity\n");
    const r = await run(ctx);
    assert.equal(r.status, 3, r.out);
    assert.deepEqual(ctx.log(), ["restart ghtkn-agent.service"]);
  },
);

test("an agent already unlocked is restarted and unlocked", opts, async () => {
  const ctx = setup({ agent: "unlocked" });
  const r = await run(ctx);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(ctx.log(), [
    "restart ghtkn-agent.service",
    "unlock --enable-refresh",
  ]);
});

test("an unlocked agent is renewed with the 1Password value", opts, () =>
  flow({ agent: "unlocked" }, async (ctx) => {
    const r = await runAsync(ctx);
    assert.equal(r.status, 0, r.out);
    assert.equal(ctx.itemGets().length, 1);
    assert.deepEqual(ctx.log(), [
      "restart ghtkn-agent.service",
      "unlock --enable-refresh",
    ]);
  }),
);

for (const [name, extraEnv] of [
  [
    "a failed sign-in",
    { FAKE_OP_REQUIRE_SIGNIN: "1", FAKE_OP_SIGNIN_FAIL: "1" },
  ],
  ["an unreadable passphrase", { FAKE_OP_FAIL: "1" }],
])
  test(`${name} leaves an unlocked agent open and exits 12`, opts, () =>
    flow({ agent: "unlocked" }, async (ctx) => {
      const r = await runAsync(ctx, { extraEnv });
      assert.equal(r.status, 12, r.out);
      assert.match(r.out, /not renewed/);
      assert.deepEqual(ctx.log(), []);
      assert.equal(
        fs.readFileSync(path.join(ctx.state, "agent"), "utf8").trim(),
        "unlocked",
      );
    }),
  );

test("no terminal is refused with 5", opts, async () => {
  const ctx = setup();
  const r = await run(ctx, { withTty: false });
  assert.equal(r.status, 5, r.out);
  assert.deepEqual(ctx.log(), []);
});

test(
  "an AI variable is refused with 5 even with a terminal",
  opts,
  async () => {
    const ctx = setup();
    const r = await run(ctx, { extraEnv: { CLAUDECODE: "1" } });
    assert.equal(r.status, 5, r.out);
    assert.deepEqual(ctx.log(), []);
  },
);

test("a second call waits for the first and then renews", opts, async () => {
  const ctx = setup();
  ctx.prepareProcess();
  const [cmd, args] = argv(true);
  const start = () =>
    new Promise((resolve) => {
      const child = spawn(cmd, args, {
        env: { ...ctx.env, FAKE_UNLOCK_HOLD: "1" },
        stdio: "ignore",
      });
      child.on("exit", (code) => resolve(code));
    });
  const first = start();
  const waitFor = async (ready) => {
    const deadline = Date.now() + 5000;
    while (!ready()) {
      assert.ok(Date.now() < deadline, "lock barrier was not reached");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  let second;
  try {
    await waitFor(() => ctx.log().includes("unlock --enable-refresh"));
    second = start();
    await waitFor(
      () =>
        fs
          .readFileSync(path.join(ctx.state, "flock-enter"), "utf8")
          .trim()
          .split("\n").length === 2,
    );
    assert.equal(
      fs.readFileSync(path.join(ctx.state, "agent"), "utf8").trim(),
      "locked",
    );
  } finally {
    fs.writeFileSync(path.join(ctx.state, "unlock-release"), "");
  }
  assert.ok(second, "the second unlock was started");
  const codes = await Promise.all([first, second]);
  assert.deepEqual(codes, [0, 0]);
  assert.deepEqual(ctx.log(), [
    "restart ghtkn-agent.service",
    "unlock --enable-refresh",
    "restart ghtkn-agent.service",
    "unlock --enable-refresh",
  ]);
});
