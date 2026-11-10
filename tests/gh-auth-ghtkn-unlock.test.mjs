// Launches `ghk unlock mine` (~/.local/bin/ghk) as a process against fake ghtkn and
// systemctl commands. `script` gives the child a terminal; `setsid` takes it
// away.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const wrapper = path.join(repo, "home/dot_local/bin/executable_ghk");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const bunDir = path.dirname(
  spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim(),
);
const hasTools = ["script", "setsid", "flock"].every(
  (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0,
);

// FAKE_UNLOCK_MODE (the pseudo-terminal flow): accept / reject read one line
// from the terminal after the prompt; accept-hang unlocks and then never exits;
// hang never unlocks and never exits; early-once exits 1 before any prompt the
// first time only. FAKE_UNLOCK_EXIT is the terminal flow's exit code.
const FAKE_GHTKN = `#!/bin/bash
s="$FAKE_STATE"
case "$1 $2" in
  "info "*)
    st=$(cat "$s/agent")
    if [ "$st" = stopped ]; then echo '{"agent":{"running":false}}'
    elif [ -f "$s/info-broken" ]; then
      : > "$s/info-requested"
      exit 1
    elif [ "$st" = unlocked ]; then echo '{"agent":{"running":true,"locked":false}}'
    else echo '{"agent":{"running":true,"locked":true}}'; fi ;;
  "exec -e")
    # ghk's App-token check after a successful unlock; exit 0 = token present.
    exit "\${FAKE_EXEC_EXIT:-0}" ;;
  "agent unlock")
    echo "unlock $3" >> "$s/log"
    mode="\${FAKE_UNLOCK_MODE:-}"
    if [ "$mode" = early-once ]; then
      [ -f "$s/early-done" ] || { : > "$s/early-done"; exit 1; }
    fi
    case "$mode" in
      accept | reject | accept-hang | hang)
        [ -t 0 ] || exit 64
        printf 'Enter the agent passphrase: '
        stty -echo
        IFS= read -r line
        printf '%s\\n' "$line" > "$s/received"
        case "$mode" in
          reject) exit 1 ;;
          accept)
            echo unlocked > "$s/agent"
            [ -n "\${FAKE_UNLOCK_COMPLETED_AT:-}" ] && echo "$FAKE_UNLOCK_COMPLETED_AT" > "$s/unlock-completed-at"
            exit 0 ;;
          accept-hang) echo unlocked > "$s/agent"; read -r -t 30 <> "$s/hold" ;;
          hang) read -r -t 30 <> "$s/hold" ;;
        esac ;;
    esac
    [ -n "\${FAKE_UNLOCK_EXIT:-}" ] && exit "$FAKE_UNLOCK_EXIT"
    sleep "\${FAKE_UNLOCK_SLEEP:-0}"
    echo unlocked > "$s/agent"
    if [ -n "\${FAKE_UNLOCK_COMPLETED_AT:-}" ]; then
      echo "$FAKE_UNLOCK_COMPLETED_AT" > "$s/unlock-completed-at"
    fi ;;
  *) exit 64 ;;
esac
`;
// A fake op (and op.exe): whoami succeeds; "item get" prints the item built from
// $state/op-item-value; FAKE_OP_FAIL makes "item get" fail with FAKE_OP_STDERR.
const FAKE_OP = `#!/usr/bin/env bun
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.FAKE_STATE;
const args = process.argv.slice(2);
if (args[0] === "--version") process.exit(0);
fs.appendFileSync(path.join(state, "op-args.log"), JSON.stringify(args) + "\\n");
if (args[0] === "whoami") process.exit(process.env.FAKE_OP_REQUIRE_SIGNIN && !process.env.OP_SESSION_FAKE ? 1 : 0);
if (args[0] === "signin") {
  if (process.env.FAKE_OP_SIGNIN_FAIL) process.exit(1);
  process.stdout.write('export OP_SESSION_FAKE="test-session"\\n');
  process.exit(0);
}
if (args[0] === "item" && args[1] === "get") {
  if (process.env.FAKE_OP_FAIL) {
    process.stderr.write("[ERROR] " + (process.env.FAKE_OP_STDERR ?? "fake failure") + "\\n");
    process.exit(1);
  }
  if (args[2] === "pat-item") {
    if (process.env.FAKE_OP_REQUIRE_SIGNIN && !process.env.OP_SESSION_FAKE) process.exit(3);
    process.stdout.write(fs.readFileSync(path.join(state, "pat-item.json"), "utf8"));
    process.exit(0);
  }
  const value = fs.readFileSync(path.join(state, "op-item-value"), "utf8");
  process.stdout.write(JSON.stringify({ id: args[2], fields: [{ id: "password", value }] }));
  process.exit(0);
}
process.exit(64);
`;
const FAKE_SYSTEMCTL = `#!/bin/sh
s="$FAKE_STATE"
shift  # --user
case "$1" in
  restart)
    echo "restart $2" >> "$s/log"
    if [ "$2" = gh-pat-agent.service ]; then
      echo '{}' > "$s/pat-token"
      exit 0
    fi
    echo locked > "$s/agent"
    rm -f "$s/info-requested"
    [ -f "$s/cap-after-restart" ] && cp "$s/cap-after-restart" "$s/cap"
    exit 0 ;;
  show)
    if [ "$*" = "show --timestamp=unix -p ActiveEnterTimestamp -p RuntimeMaxUSec ghtkn-agent.service" ]; then
      [ -f "$s/stop-time-fail" ] && exit 1
      if [ -f "$s/unlock-completed-at" ]; then
        active_enter=$(($(cat "$s/unlock-completed-at") - 30))
      else
        active_enter=$(cat "$s/active-enter")
      fi
      echo "ActiveEnterTimestamp=@$active_enter"
      echo "RuntimeMaxUSec=$(cat "$s/cap")"
      exit 0
    fi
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

function setup({
  agent = "locked",
  cap = "7h 30min",
  reload = "no",
  activeEnterTimestamp = Date.parse("2026-11-06T13:30:30.000Z") / 1000,
  stopTimeFailure = false,
} = {}) {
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
  fs.mkdirSync(path.join(home, ".config/gh-auth"), { recursive: true });
  const config = JSON.parse(
    fs.readFileSync(
      path.join(repo, "home/dot_config/gh-auth/config.json"),
      "utf8",
    ),
  );
  config.onePassword = {
    vault: "",
    orgOauthItem: "",
    defaultPatItem: "",
    ghtknPassphraseItem: "",
  };
  fs.writeFileSync(
    path.join(home, ".config/gh-auth/config.json"),
    JSON.stringify(config),
  );
  for (const dir of [bin, state, run]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "ghtkn"), FAKE_GHTKN, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "systemctl"), FAKE_SYSTEMCTL, {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(state, "active-enter"),
    String(activeEnterTimestamp),
  );
  if (stopTimeFailure) fs.writeFileSync(path.join(state, "stop-time-fail"), "");
  fs.writeFileSync(path.join(state, "agent"), `${agent}\n`);
  fs.writeFileSync(path.join(state, "cap"), `${cap}\n`);
  fs.writeFileSync(path.join(state, "reload"), `${reload}\n`);
  fs.writeFileSync(path.join(state, "log"), "");
  spawnSync("mkfifo", [path.join(state, "hold")]);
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
    ? ["script", ["-qec", `exec bash ${wrapper} unlock mine`, "/dev/null"]]
    : ["setsid", ["-w", "bash", wrapper, "unlock", "mine"]];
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

// ---------------------------------------------------------------------------
// The 1Password flow (passphrase typed through a pseudo-terminal).
// ---------------------------------------------------------------------------

const PASSPHRASE = "Zr4k Wq8/not: a real passphrase";
const scriptBin = spawnSync("sh", ["-c", "command -v script"], {
  encoding: "utf8",
}).stdout.trim();
const slow = process.env.GH_AUTH_SLOW_TESTS
  ? opts
  : {
      skip: "set GH_AUTH_SLOW_TESTS=1: waits out ptyUnlock's 15 s / ghtkn-unlock's 5 s limits",
    };

// A fixture whose config names the 1Password item. Several tests run at once,
// so each cleans only its own root (the shared afterEach would remove theirs).
async function flow(init, body) {
  const {
    vault = "vault1",
    item = "item-pp",
    omitItemKey = false,
    key = true,
    opExe = false,
    value = PASSPHRASE,
    pat = false,
    patOpen = false,
    patExpired = false,
    ...rest
  } = init;
  const ctx = setup(rest);
  roots.splice(roots.indexOf(ctx.root), 1);
  const configFile = path.join(ctx.root, "home/.config/gh-auth/config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.onePassword = { ...config.onePassword, vault };
  if (pat) config.onePassword.defaultPatItem = "pat-item";
  if (omitItemKey) delete config.onePassword.ghtknPassphraseItem;
  else config.onePassword.ghtknPassphraseItem = item;
  fs.writeFileSync(configFile, JSON.stringify(config));
  const bin = path.join(ctx.root, "bin");
  for (const name of opExe ? ["op", "op.exe"] : ["op"])
    fs.writeFileSync(path.join(bin, name), FAKE_OP, { mode: 0o755 });
  fs.writeFileSync(path.join(ctx.state, "op-item-value"), value);
  if (key) {
    fs.writeFileSync(path.join(ctx.root, "key"), "key");
    ctx.env.GHTKN_AGENT_KEY = path.join(ctx.root, "key");
  }
  ctx.opCalls = () => {
    const file = path.join(ctx.state, "op-args.log");
    return fs.existsSync(file)
      ? fs
          .readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  };
  ctx.itemGets = () => ctx.opCalls().filter((a) => a[0] === "item");
  let patServer;
  const patSockets = new Set();
  ctx.patRequests = [];
  if (pat) {
    const held = {
      token: "ghp_test_only_mine_pat",
      expiresAt: patExpired ? "2000-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
    };
    fs.writeFileSync(
      path.join(ctx.state, "pat-item.json"),
      JSON.stringify({
        fields: [
          { id: "credential", value: held.token },
          { id: "expires_at", value: held.expiresAt },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(ctx.state, "pat-token"),
      JSON.stringify(patOpen ? held : {}),
    );
    const socketDir = path.join(ctx.env.XDG_RUNTIME_DIR, "gh-auth");
    fs.mkdirSync(socketDir, { recursive: true });
    patServer = net.createServer((socket) => {
      patSockets.add(socket);
      socket.on("close", () => patSockets.delete(socket));
      socket.on("error", () => {});
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        if (!buffer.includes("\n")) return;
        const request = JSON.parse(buffer.split("\n")[0]);
        ctx.patRequests.push(request);
        assert.equal(request.kind, "pat");
        if (request.op === "load") {
          fs.writeFileSync(
            path.join(ctx.state, "pat-token"),
            JSON.stringify({
              token: request.token,
              expiresAt: request.expiresAt,
            }),
          );
          socket.end('{"ok":true}\n');
        } else {
          const token = JSON.parse(
            fs.readFileSync(path.join(ctx.state, "pat-token"), "utf8"),
          );
          socket.end(
            `${JSON.stringify(token.token ? { ok: true, ...token } : { closed: true })}\n`,
          );
        }
      });
    });
    await new Promise((resolve, reject) => {
      patServer.once("error", reject);
      patServer.listen(path.join(socketDir, "pat.sock"), resolve);
    });
  }
  ctx.received = () => {
    const file = path.join(ctx.state, "received");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  try {
    await body(ctx);
  } finally {
    if (patServer) {
      for (const socket of patSockets) socket.destroy();
      await new Promise((resolve) => patServer.close(resolve));
    }
    spawnSync("pkill", ["-9", "-f", ctx.root]);
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
}

function runAsync(ctx, { args = [], extraEnv = {}, command } = {}) {
  const [cmd, cmdArgs] = command ?? [
    scriptBin,
    ["-qec", `exec bash ${wrapper} unlock mine ${args.join(" ")}`, "/dev/null"],
  ];
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      env: { ...ctx.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: null, out: String(error) });
    });
    // "close", not "exit": the pipes may still hold the last output at exit.
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out });
    });
  });
}

// The passphrase may be in the fake ghtkn's `received` and the fake op's item
// value, nowhere else the tool writes or records.
function assertNoPassphrase(ctx, out) {
  assert.ok(!out.includes("Zr4k"), "the passphrase reached the tool's output");
  const log = path.join(ctx.state, "op-args.log");
  if (fs.existsSync(log))
    assert.ok(!fs.readFileSync(log, "utf8").includes("Zr4k"), "op argv");
  assert.ok(!ctx.log().join("\n").includes("Zr4k"), "ghtkn log");
}

const READ_FROM_OP = /type the passphrase/;

describe(
  "PAT loading on every successful mine exit",
  { concurrency: true },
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

describe("ghk unlock mine with a 1Password item", { concurrency: true }, () => {
  test("types the 1Password value through a terminal and exits 0", opts, () =>
    flow({}, async (ctx) => {
      const r = await runAsync(ctx, {
        extraEnv: { FAKE_UNLOCK_MODE: "accept" },
      });
      assert.equal(r.status, 0, r.out);
      assert.equal(ctx.received(), `${PASSPHRASE}\n`);
      assert.deepEqual(ctx.log(), [
        "restart ghtkn-agent.service",
        "unlock --enable-refresh",
      ]);
      assert.deepEqual(ctx.opCalls(), [
        ["whoami"],
        ["item", "get", "item-pp", "--vault", "vault1", "--format", "json"],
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
        command: ["setsid", ["-w", "bash", wrapper, "unlock", "mine"]],
      });
      assert.equal(r.status, 5, r.out);
      assert.deepEqual(ctx.opCalls(), []);
    }),
  );

  test("a core limit that is not 0 exits 8 before 1Password", opts, () =>
    flow({}, async (ctx) => {
      const r = await runAsync(ctx, {
        command: [
          "script",
          [
            "-qec",
            `ulimit -c unlimited 2>/dev/null || ulimit -c 1; exec bun run ${path.join(shareSrc, "ghtkn-unlock.ts")}`,
            "/dev/null",
          ],
        ],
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
      fs.writeFileSync(
        path.join(ctx.root, "bin/systemctl"),
        "#!/bin/sh\nexit 1\n",
        { mode: 0o755 },
      );
      const r = await runAsync(ctx);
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
        const child = spawn(
          "script",
          ["-qec", `exec bash ${wrapper} unlock mine`, "/dev/null"],
          { env: ctx.env, stdio: "ignore", detached: true },
        );
        const infoRequested = path.join(ctx.state, "info-requested");
        const deadline = Date.now() + 1000;
        while (!fs.existsSync(infoRequested) && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, 10));
        assert.ok(fs.existsSync(infoRequested), "the agent was never queried");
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
      await Promise.all(
        cases.map(([name, init, args, reason]) =>
          flow(init, async (ctx) => {
            const r = await runAsync(ctx, { args });
            assert.equal(r.status, 0, `${name}: ${r.out}`);
            assert.match(r.out, reason, name);
            assert.match(r.out, READ_FROM_OP, name);
            assert.deepEqual(ctx.log(), [
              "restart ghtkn-agent.service",
              "unlock --enable-refresh",
            ]);
            assert.deepEqual(ctx.opCalls(), [], `${name}: op was called`);
          }),
        ),
      );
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
          "flock",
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
        assert.match(r.out, /`script` \(util-linux\) is not installed/);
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

  test("a value that cannot be typed falls back to typing by hand", opts, () =>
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
        assert.match(r.out, /ghk unlock mine --manual/);
        assert.match(r.out, /ghtkn info/);
        assert.equal(ctx.log().filter((l) => l.startsWith("unlock")).length, 1);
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
        assert.equal(ctx.log().filter((l) => l.startsWith("unlock")).length, 2);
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
      env: { PATH: "/usr/bin:/bin", HOME: os.tmpdir() },
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /--manual/);
    // ghk's usage names the three codes as the range "6-8".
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
          extraEnv: { FAKE_OP_FAIL: "1", FAKE_OP_STDERR: `bad ${PASSPHRASE}` },
        });
        assertNoPassphrase(ctx, r.out);
      }),
  );
});

describe(
  "ghk unlock mine waiting out the limits (slow)",
  { concurrency: true },
  () => {
    test("a silent agent exits 4 after 5 s", slow, () =>
      flow({}, async (ctx) => {
        fs.writeFileSync(path.join(ctx.state, "info-broken"), "");
        const r = await runAsync(ctx);
        assert.equal(r.status, 4, r.out);
        assert.deepEqual(ctx.opCalls(), []);
      }),
    );

    test(
      "written but never finishing, with the agent unlocked, exits 0",
      slow,
      () =>
        flow({}, async (ctx) => {
          const r = await runAsync(ctx, {
            extraEnv: { FAKE_UNLOCK_MODE: "accept-hang" },
          });
          assert.equal(r.status, 0, r.out);
          assert.equal(ctx.received(), `${PASSPHRASE}\n`);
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
