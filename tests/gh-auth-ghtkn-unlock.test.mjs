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
      fs.writeFileSync(
        path.join(root, "systemctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/log"
[ ! -f "$HOME/restart-fails" ]
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(root, "launchctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/log"
[ ! -f "$HOME/restart-fails" ]
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(root, "ghtkn"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/log"
if [ -f "$HOME/unlocked" ]; then
  echo '{"agent":{"running":true,"locked":false}}'
else
  echo '{"agent":{"running":true,"locked":true}}'
fi
`,
        { mode: 0o755 },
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
  test(`darwin ghtkn ${failure}: checks the job before unlocking`, opts, () => {
    const ctx = setup();
    const bin = path.join(ctx.root, "bin");
    const shim = path.join(bin, "bun");
    fs.writeFileSync(
      shim,
      fs.readFileSync(shim, "utf8").replace("main('linux')", "main('darwin')"),
    );
    fs.writeFileSync(
      path.join(bin, "launchctl"),
      `#!/bin/sh
if [ "$1" = kickstart ]; then
  echo "kickstart $3" >> "$FAKE_STATE/log"
  exit ${failure === "restart" ? 1 : 0}
fi
[ "$1" = print ] || exit 64
${failure === "print" ? "exit 1" : ""}
echo 'job = {'
echo " program = ${failure === "bun" ? "/wrong/bun" : "$HOME/.local/share/mise/shims/bun"}"
${
  failure === "missing"
    ? ""
    : `echo ' arguments = {'
echo "$HOME/.local/share/mise/shims/bun"
echo "${failure === "supervisor" ? "/wrong/lifetime.ts" : "$HOME/.local/share/gh-auth/lifetime.ts"}"
${failure === "short" ? "" : `echo '${failure === "kind" ? "org" : "ghtkn"}'`}
echo ' }'`
}
${failure === "truncated" ? "" : "echo '}'"}
`,
      { mode: 0o755 },
    );
    const result = run(ctx);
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
  });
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

test("a matching cap restarts the agent and unlocks with refresh", opts, () => {
  const ctx = setup();
  const r = run(ctx);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(ctx.log(), [
    "restart ghtkn-agent.service",
    "unlock --enable-refresh",
  ]);
});

for (const [name, init] of [
  ["an infinite cap", { cap: "infinity" }],
  ["a different finite cap", { cap: "2h" }],
  ["a pending daemon-reload", { reload: "yes" }],
]) {
  test(`${name} exits 3 without unlocking`, opts, () => {
    const ctx = setup(init);
    const r = run(ctx);
    assert.equal(r.status, 3, r.out);
    assert.ok(!ctx.log().some((l) => l.startsWith("unlock")));
    assert.match(r.out, /not unlocking/);
  });
}

test(
  "a cap lifted between restart and unlock is caught (read after)",
  opts,
  () => {
    const ctx = setup();
    fs.writeFileSync(path.join(ctx.state, "cap-after-restart"), "infinity\n");
    const r = run(ctx);
    assert.equal(r.status, 3, r.out);
    assert.deepEqual(ctx.log(), ["restart ghtkn-agent.service"]);
  },
);

test("an agent already unlocked is left alone", opts, () => {
  const ctx = setup({ agent: "unlocked" });
  const r = run(ctx);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(ctx.log(), []);
});

test("no terminal is refused with 5", opts, () => {
  const ctx = setup();
  const r = run(ctx, { withTty: false });
  assert.equal(r.status, 5, r.out);
  assert.deepEqual(ctx.log(), []);
});

test("an AI variable is refused with 5 even with a terminal", opts, () => {
  const ctx = setup();
  const r = run(ctx, { extraEnv: { CLAUDECODE: "1" } });
  assert.equal(r.status, 5, r.out);
  assert.deepEqual(ctx.log(), []);
});

test(
  "a second call waits for the first and then does nothing",
  opts,
  async () => {
    const ctx = setup();
    const [cmd, args] = argv(true);
    const start = () =>
      new Promise((resolve) => {
        const child = spawn(cmd, args, {
          env: { ...ctx.env, FAKE_UNLOCK_SLEEP: "0.5" },
          stdio: "ignore",
        });
        child.on("exit", (code) => resolve(code));
      });
    const codes = await Promise.all([start(), start()]);
    assert.deepEqual(codes, [0, 0]);
    assert.deepEqual(ctx.log(), [
      "restart ghtkn-agent.service",
      "unlock --enable-refresh",
    ]);
  },
);
