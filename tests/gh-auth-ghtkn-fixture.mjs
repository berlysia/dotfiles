import { callMain, launchdJob, runFakeBun } from "./gh-auth-direct.mjs";
import { main as unlockMain } from "../home/dot_local/share/gh-auth/ghtkn-unlock.ts";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
// Launches `ghk unlock mine` (~/.local/bin/ghk) as a process against fake ghtkn and
// systemctl commands. `script` gives the child a terminal; `setsid` takes it
// away.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const wrapper = path.join(repo, "home/dot_local/bin/executable_ghk");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const bunDir = path.dirname(
  spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim(),
);
// Resolve the outer terminal before a test replaces the child's PATH.
const script = spawnSync("sh", ["-c", "command -v script"], {
  encoding: "utf8",
}).stdout?.trim();
const scriptPath = script && path.resolve(script);

function terminal(command) {
  return process.platform === "darwin"
    ? [
        "perl",
        [
          "-e",
          'pipe(my $r, my $w) or die $!; my $copy=fork() // die $!; if (!$copy) { close $r; while (sysread(STDIN, my $buf, 4096)) { syswrite($w, $buf) } sleep 86400; exit } close $w; my $child=fork() // die $!; if (!$child) { open(STDIN, "<&", $r) or die $!; exec @ARGV or die $! } close $r; waitpid($child, 0); my $rc=$?; kill "KILL", $copy; waitpid($copy, 0); exit(($rc & 127) ? 128+($rc & 127) : $rc >> 8);',
          "--",
          scriptPath,
          "-q",
          "/dev/null",
          "bash",
          "-c",
          command,
        ],
      ]
    : [scriptPath, ["-qec", command, "/dev/null"]];
}
const hasTools =
  Boolean(scriptPath) &&
  spawnSync("sh", ["-c", "command -v perl"]).status === 0;

const FAKE_GHTKN = `#!/bin/bash
s="$FAKE_STATE"
case "$1 $2" in
  "info "*)
    st=$(cat "$s/agent")
    if [ "$st" = stopped ]; then echo '{"agent":{"running":false}}'
    elif [ -f "$s/info-broken" ]; then
      [ -f "$s/restarted" ] && : > "$s/info-requested"
      exit 1
    elif [ "$st" = unlocked ]; then echo '{"agent":{"running":true,"locked":false}}'
    else echo '{"agent":{"running":true,"locked":true}}'; fi ;;
  "exec -e")
    # ghk's App-token check after a successful unlock; exit 0 = token present.
    exit "\${FAKE_EXEC_EXIT:-0}" ;;
  "agent unlock")
    echo "$$" > "$s/unlock.pid"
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
    if [ "\${FAKE_UNLOCK_HOLD:-0}" = 1 ]; then
      while [ ! -f "$s/unlock-release" ]; do sleep 0.002; done
    fi
    [ "\${FAKE_UNLOCK_SLEEP:-0}" = 0 ] || sleep "\${FAKE_UNLOCK_SLEEP}"
    echo unlocked > "$s/agent"
    if [ -n "\${FAKE_UNLOCK_COMPLETED_AT:-}" ]; then
      echo "$FAKE_UNLOCK_COMPLETED_AT" > "$s/unlock-completed-at"
    fi ;;
  *) exit 64 ;;
esac
`;
// A fake op (and op.exe): "account list" prints two accounts, of which the tool
// picks my.1password.com; whoami succeeds; "item get" prints the item built from
// $state/op-item-value; FAKE_OP_FAIL makes "item get" fail with FAKE_OP_STDERR.
const ACCOUNT = ["--account", "my.1password.com"];
const FAKE_OP = `#!/usr/bin/env bun
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.FAKE_STATE;
const args = process.argv.slice(2);
if (args[0] === "--version") process.exit(0);
fs.appendFileSync(path.join(state, "op-args.log"), JSON.stringify(args) + "\\n");
if (args[0] === "account" && args[1] === "list") {
  process.stdout.write('[{"url":"tskaigi.1password.com"},{"url":"my.1password.com"}]');
  process.exit(0);
}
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
    : > "$s/restarted"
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
    fs.mkdtempSync(
      path.join(
        process.platform === "darwin" ? "/tmp" : os.tmpdir(),
        "gh-auth-unlock-",
      ),
    ),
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

  const psScript = `#!/usr/bin/perl
use strict; use warnings;
my $pid = 0;
if (open(my $p, '<', "$ENV{FAKE_STATE}/unlock.pid")) { $pid=<$p>; chomp $pid; }
open(my $ps, '-|', '/bin/ps', @ARGV) or die $!;
while (<$ps>) {
  s/^(\\s*$pid\\s+\\d+\\s+.*?\\d{4})\\s+.*$/$1 ghtkn/ if $pid;
  print;
}
close $ps; exit($? >> 8);
`;
  const tools = [
    ["ghtkn", FAKE_GHTKN],
    ["systemctl", FAKE_SYSTEMCTL],
    [
      "bun",
      `#!/bin/bash
while [ "\${1#--}" != "$1" ]; do shift; done
if [ "$1" != run ]; then exec "${path.join(bunDir, "bun")}" "$@"; fi
shift
[ "$1" = --silent ] && shift
file="$1"; shift
if [ "\${file##*/}" = ghtkn-unlock.ts ]; then
  exec "${path.join(bunDir, "bun")}" -e "import { main } from '$file'; await main('linux');" -- gh-auth-test "$@"
fi
exec "${path.join(bunDir, "bun")}" run "$file" "$@"
`,
    ],
    [
      "perl",
      `#!/bin/bash
if [[ "$1" == */flock.pl ]]; then echo entered >> "$FAKE_STATE/flock-enter"; fi
exec /usr/bin/perl "$@"
`,
    ],
  ];
  if (process.platform === "darwin") {
    const quoted = `'${psScript.replace(/^#!.*\n/, "").replaceAll("'", "'\\''")}'`;
    tools.push([
      "ps",
      `#!/bin/bash\nexec /usr/bin/perl -e ${quoted} -- "$@"\n`,
    ]);
  }
  const dispatch = `#!/bin/bash\ncase "\${0##*/}" in\n${tools.map(([name, text]) => `${name})\n${text.replace(/^#!.*\n/, "")}\n;;`).join("\n")}\n*) exit 64 ;;\nesac\n`;
  for (const [name] of tools)
    fs.writeFileSync(path.join(bin, name), dispatch, { mode: 0o755 });
  fs.writeFileSync(
    path.join(state, "active-enter"),
    String(activeEnterTimestamp),
  );
  if (stopTimeFailure) fs.writeFileSync(path.join(state, "stop-time-fail"), "");
  fs.writeFileSync(path.join(state, "agent"), `${agent}\n`);
  fs.writeFileSync(path.join(state, "cap"), `${cap}\n`);
  fs.writeFileSync(path.join(state, "reload"), `${reload}\n`);
  fs.writeFileSync(path.join(state, "log"), "");
  // No AI variables: the same as a human's `env -i` with the basics set back.
  const env = {
    PATH: `${bin}:${bunDir}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    XDG_RUNTIME_DIR: run,
    FAKE_STATE: state,
  };
  const log = () =>
    fs
      .readFileSync(path.join(state, "log"), "utf8")
      .split("\n")
      .filter(Boolean);
  let prepared = false;
  const prepareProcess = () => {
    if (prepared) return;
    for (const name of [...tools.map(([name]) => name), "op", "op.exe"]) {
      const file = path.join(bin, name);
      if (fs.existsSync(file))
        writeFakeBin(file, fs.readFileSync(file, "utf8"));
    }
    prepared = true;
  };
  return { root, state, env, log, prepareProcess, hasProcess: false };
}

// Runs the wrapper with a terminal (script) or without one (setsid).
function argv(withTty) {
  return withTty
    ? terminal(`exec bash ${wrapper} unlock mine`)
    : [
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
      ];
}

const run = (ctx, options) => directRun(ctx, options);
const runAsync = (ctx, options = {}) =>
  options.command || options.process
    ? runAsyncProcess(ctx, options)
    : directRun(ctx, options);

const opts = { skip: !hasTools && "needs script and perl" };

// ---------------------------------------------------------------------------
// The 1Password flow (passphrase typed through a pseudo-terminal).
// ---------------------------------------------------------------------------

const PASSPHRASE = "Zr4k Wq8/not: a real passphrase";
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
    const socketDir =
      process.platform === "darwin"
        ? path.join(ctx.env.HOME, ".cache/gh-auth/run")
        : path.join(ctx.env.XDG_RUNTIME_DIR, "gh-auth");
    fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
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
    if (ctx.hasProcess) spawnSync("pkill", ["-9", "-f", ctx.root]);
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
}

function runAsyncProcess(ctx, { args = [], extraEnv = {}, command } = {}) {
  ctx.prepareProcess();
  ctx.hasProcess = true;
  if (["accept-hang", "hang"].includes(extraEnv.FAKE_UNLOCK_MODE)) {
    const fifo = spawnSync("mkfifo", [path.join(ctx.state, "hold")]);
    assert.equal(fifo.status, 0, "the hold FIFO must be created");
  }
  const [cmd, cmdArgs] =
    command ?? terminal(`exec bash ${wrapper} unlock mine ${args.join(" ")}`);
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

export {
  repo,
  shareSrc,
  bunDir,
  wrapper,
  terminal,
  roots,
  setup,
  argv,
  run,
  opts,
  PASSPHRASE,
  ACCOUNT,
  slow,
  flow,
  runAsync,
  assertNoPassphrase,
  READ_FROM_OP,
};

// The same fake op program runs in memory for branch tests; its argument,
// session, JSON and stderr behavior stays shared with process tests.
function directRun(ctx, options = {}) {
  const env = { ...ctx.env, ...options.extraEnv };
  const stateFile = (name) => path.join(ctx.state, name);
  const read = (name) => fs.readFileSync(stateFile(name), "utf8").trim();
  const log = (text) => fs.appendFileSync(stateFile("log"), `${text}\n`);
  const runCommand = (file, args, spawnOptions) => {
    if (file === "sh" && args[0] === "-c") {
      if (args[1] === "ulimit -Sc && ulimit -Hc")
        return { status: 0, stdout: "0\n0\n" };
      if (args[1].startsWith("command -v ")) {
        const name = args[1].slice("command -v ".length);
        const found = env.PATH.split(path.delimiter)
          .map((dir) => path.join(dir, name))
          .find((candidate) => {
            try {
              fs.accessSync(candidate, fs.constants.X_OK);
              return true;
            } catch (error) {
              if (error.code !== "ENOENT" && error.code !== "EACCES") {
                console.error(`command lookup failed (${error.code})`);
                throw error;
              }
              return false;
            }
          });
        return { status: found ? 0 : 1, stdout: found ? `${found}\n` : "" };
      }
    }
    if (file === "op" || file === "op.exe") {
      if (!fs.existsSync(path.join(ctx.root, "bin", file)))
        return { status: 1 };
      return runFakeBun(FAKE_OP, args, spawnOptions.env ?? env, spawnOptions);
    }

    if (file === "ghtkn") {
      if (args[0] === "info") {
        if (fs.existsSync(stateFile("info-broken"))) return { status: 1 };
        const state = read("agent");
        return {
          status: 0,
          stdout: JSON.stringify({
            agent: {
              running: state !== "stopped",
              locked: state !== "unlocked",
            },
          }),
        };
      }
      assert.deepEqual(args, ["agent", "unlock", "--enable-refresh"]);
      log("unlock --enable-refresh");
      const status = Number(env.FAKE_UNLOCK_EXIT ?? 0);
      if (!status) fs.writeFileSync(stateFile("agent"), "unlocked\n");
      return { status };
    }
    if (file === "launchctl") {
      const failure = ctx.launchdFailure ?? "none";
      if (args[0] === "kickstart") {
        log(`kickstart ${args[2]}`);
        return { status: failure === "restart" ? 1 : 0 };
      }
      assert.equal(args[0], "print");
      return {
        status: failure === "print" ? 1 : 0,
        stdout: launchdJob(env.HOME, "ghtkn", failure),
      };
    }
    if (file === "systemctl") {
      if (args[1] === "restart") {
        log(`restart ${args[2]}`);
        if (env.FAKE_RESTART_EXIT)
          return { status: Number(env.FAKE_RESTART_EXIT) };
        if (args[2] === "gh-pat-agent.service")
          fs.writeFileSync(stateFile("pat-token"), "{}");
        else fs.writeFileSync(stateFile("agent"), "locked\n");
        if (fs.existsSync(stateFile("cap-after-restart")))
          fs.copyFileSync(stateFile("cap-after-restart"), stateFile("cap"));
        return { status: 0 };
      }
      assert.equal(args[1], "show");
      if (args.includes("--timestamp=unix")) {
        if (fs.existsSync(stateFile("stop-time-fail"))) return { status: 1 };
        const entered = fs.existsSync(stateFile("unlock-completed-at"))
          ? Number(read("unlock-completed-at")) - 30
          : read("active-enter");
        return {
          status: 0,
          stdout: `ActiveEnterTimestamp=@${entered}\nRuntimeMaxUSec=${read("cap")}\n`,
        };
      }
      return {
        status: 0,
        stdout: `RuntimeMaxUSec=${read("cap")}\nNeedDaemonReload=${read("reload")}\n`,
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(" ")}`);
  };
  const pty = async ({ ghtknPath, passphrase }) => {
    assert.equal(ghtknPath, path.join(ctx.root, "bin/ghtkn"));
    assert.equal(
      passphrase,
      fs.readFileSync(stateFile("op-item-value"), "utf8").replace(/\r?\n$/, ""),
    );
    log("unlock --enable-refresh");
    if (env.FAKE_UNLOCK_MODE === "early-once") return { kind: "cannot-start" };
    fs.writeFileSync(stateFile("received"), `${passphrase}\n`);
    if (env.FAKE_UNLOCK_MODE === "reject") return { kind: "rejected", code: 1 };
    fs.writeFileSync(stateFile("agent"), "unlocked\n");
    if (env.FAKE_UNLOCK_COMPLETED_AT)
      fs.writeFileSync(
        stateFile("unlock-completed-at"),
        env.FAKE_UNLOCK_COMPLETED_AT,
      );
    return { kind: "unlocked" };
  };
  return callMain(
    (injected) => unlockMain(options.platform ?? "linux", injected),
    {
      env,
      args: options.args,
      tty: options.withTty !== false,
      run: runCommand,
      pty,
    },
  );
}
