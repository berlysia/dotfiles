// Launches ~/.local/bin/ghtkn-unlock as a process against fake ghtkn and
// systemctl commands. `script` gives the child a terminal; `setsid` takes it
// away.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const wrapper = path.join(repo, "home/dot_local/bin/executable_ghtkn-unlock");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const bunDir = path.dirname(
  spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim(),
);
const hasTools = ["script", "setsid", "flock"].every(
  (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0,
);

const FAKE_GHTKN = `#!/bin/sh
s="$FAKE_STATE"
case "$1 $2" in
  "info "*)
    st=$(cat "$s/agent")
    if [ "$st" = stopped ]; then echo '{"agent":{"running":false}}'
    elif [ "$st" = unlocked ]; then echo '{"agent":{"running":true,"locked":false}}'
    else echo '{"agent":{"running":true,"locked":true}}'; fi ;;
  "agent unlock")
    echo "unlock $3" >> "$s/log"
    sleep "\${FAKE_UNLOCK_SLEEP:-0}"
    echo unlocked > "$s/agent" ;;
  *) exit 64 ;;
esac
`;
const FAKE_SYSTEMCTL = `#!/bin/sh
s="$FAKE_STATE"
shift  # --user
case "$1" in
  restart)
    echo "restart $2" >> "$s/log"
    echo locked > "$s/agent"
    [ -f "$s/cap-after-restart" ] && cp "$s/cap-after-restart" "$s/cap"
    exit 0 ;;
  show)
    echo "RuntimeMaxUSec=$(cat "$s/cap")"
    echo "NeedDaemonReload=$(cat "$s/reload")" ;;
  *) exit 64 ;;
esac
`;

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

function setup({ agent = "locked", cap = "7h 30min", reload = "no" } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-unlock-")),
  );
  roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  const run = path.join(root, "run");
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/gh-auth"));
  fs.mkdirSync(path.join(root, "config/gh-auth"), { recursive: true });
  fs.copyFileSync(
    path.join(repo, "home/dot_config/gh-auth/config.json"),
    path.join(root, "config/gh-auth/config.json"),
  );
  for (const dir of [bin, state, run]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "ghtkn"), FAKE_GHTKN, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "systemctl"), FAKE_SYSTEMCTL, {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(state, "agent"), `${agent}\n`);
  fs.writeFileSync(path.join(state, "cap"), `${cap}\n`);
  fs.writeFileSync(path.join(state, "reload"), `${reload}\n`);
  fs.writeFileSync(path.join(state, "log"), "");
  // No AI variables: the same as a human's `env -i` with the basics set back.
  const env = {
    PATH: `${bin}:${bunDir}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_RUNTIME_DIR: run,
    FAKE_STATE: state,
  };
  const log = () =>
    fs
      .readFileSync(path.join(state, "log"), "utf8")
      .split("\n")
      .filter(Boolean);
  return { root, state, env, log };
}

// Runs the wrapper with a terminal (script) or without one (setsid).
function argv(withTty) {
  return withTty
    ? ["script", ["-qec", `exec bash ${wrapper}`, "/dev/null"]]
    : ["setsid", ["-w", "bash", wrapper]];
}

function run(ctx, { withTty = true, extraEnv = {} } = {}) {
  const [cmd, args] = argv(withTty);
  const r = spawnSync(cmd, args, {
    env: { ...ctx.env, ...extraEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const opts = { skip: !hasTools };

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
