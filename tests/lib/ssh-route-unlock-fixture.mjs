// Shared harness of the keys ssh tests on a Mac: a scratch root per test, real
// OpenSSH behind logging wrappers, and fake op, launchctl and ioreg.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { terminal } from "../terminal-fixture.mjs";
import { linuxShare, seamShare, shareSrc } from "./ssh-route-seam.mjs";

export const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
export const realBun = which("bun");
const hasTools = Boolean(
  realBun &&
  which("script") &&
  which("perl") &&
  ["ssh-agent", "ssh-add", "ssh-keygen"].every((n) =>
    fs.existsSync(`/usr/bin/${n}`),
  ),
);
export const opts = {
  skip: !hasTools && "needs bun, script, perl and OpenSSH",
};
export const AGENT_REFUSED = "agent refused operation";

// FAKE_OP_SIGNIN=1 makes op demand a session: whoami and every later call fail
// until `op signin` printed one (the value is FAKE_SECRET), as the real op does.
const FAKE_OP = `#!/bin/bash
s=$FAKE_STATE
printf 'op %s\\n' "$*" >> "$s/calls"
env > "$s/op-env-$1"
if [ -n "\${FAKE_OP_SIGNIN:-}" ] && [ "$1" != signin ] && [ "$1" != --version ] && [ "$1" != account ] && [ -z "\${OP_SESSION_fake:-}" ]; then exit 1; fi
case "$1" in
  --version|whoami) exit 0 ;;
  signin) echo "export OP_SESSION_fake=\\"$(cat "$s/secret")\\""; exit 0 ;;
  account) echo '[{"url":"my.1password.com"}]'; exit 0 ;;
  item) cat "$s/items.json"; exit 0 ;;
  read)
    ref=\${2#op://}; rest=\${ref#*/}; id=\${rest%%/*}; field=\${rest#*/}
    case "$field" in
      public_key) cat "$s/pub-$id"; exit 0 ;;
      private_key*)
        # ^C reaches everything on the terminal, a hangup is aimed at keys ssh.
        [ -n "\${FAKE_OP_READ_INT:-}" ] && kill -INT 0
        [ -n "\${FAKE_OP_READ_HUP:-}" ] && kill -HUP "$(ps -o ppid= -p $PPID | tr -d ' ')"
        cat "$s/priv-$id"; exit 0 ;;
    esac ;;
esac
exit 64
`;
// A launchd that keeps "registered" as a file and starts a real ssh-agent on
// the fixed socket when a job is bootstrapped or kicked (what the job does).
const FAKE_LAUNCHCTL = `#!/bin/bash
s=$FAKE_STATE
printf 'launchctl %s\\n' "$*" >> "$s/calls"
env >> "$s/launchctl-env"
start_agent() {
  [ -n "\${FAKE_NO_START:-}" ] && return
  if [ -f "$s/agent.pids" ]; then kill $(cat "$s/agent.pids") 2>/dev/null; : > "$s/agent.pids"; fi
  rm -f "$FAKE_SOCK"
  /usr/bin/ssh-agent -a "$FAKE_SOCK" | sed -n 's/^SSH_AGENT_PID=\\([0-9]*\\);.*/\\1/p' >> "$s/agent.pids"
}
case "$1" in
  managername) echo "\${FAKE_MANAGER:-Background}"; exit 0 ;;
  print) [ -e "$s/registered" ] && exit 0; exit 113 ;;
  bootstrap)
    [ -n "\${FAKE_BOOTSTRAP_EXIT:-}" ] && exit "$FAKE_BOOTSTRAP_EXIT"
    : > "$s/registered"; start_agent; exit 0 ;;
  kickstart)
    [ -n "\${FAKE_KICK_EXIT:-}" ] && exit "$FAKE_KICK_EXIT"
    start_agent; exit 0 ;;
esac
exit 64
`;
const FAKE_IOREG = `#!/bin/bash
case "$*" in
  *Root*) echo '"IOConsoleLocked" = No' ;;
  *IOHIDSystem*) echo '"HIDIdleTime" = 1000000000' ;;
esac
exit 0
`;
// Logging wrappers around the real OpenSSH. FAKE_ADD_FAIL makes a load fail;
// FAKE_ADD_DROP strips the constraint options from a load; FAKE_KEYGEN_MODE
// disturbs the signing probe: other (another message), vanish (the agent loses
// its keys first), sigint and sighup (this keys ssh process is interrupted, or
// its SSH connection drops).
const WRAP_ADD = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_STATE/ssh-add.log"
env >> "$FAKE_STATE/ssh-add.env"
# FAKE_ADD_HANG: the agent takes the call and never answers, until it restarts.
[ -n "\${FAKE_ADD_HANG:-}" ] && ! grep -q 'launchctl kickstart' "$FAKE_STATE/calls" && kill -KILL $$
if [ "\${*: -1}" = - ]; then
  [ -n "\${FAKE_ADD_FAIL:-}" ] && exit 1
  if [ -n "\${FAKE_ADD_DROP:-}" ]; then
    args=(); skip=0
    for a in "$@"; do
      if [ $skip = 1 ]; then skip=0; continue; fi
      case $a in -H|-h) skip=1 ;; *) args+=("$a") ;; esac
    done
    exec /usr/bin/ssh-add "\${args[@]}"
  fi
fi
exec /usr/bin/ssh-add "$@"
`;
const WRAP_KEYGEN = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_STATE/ssh-keygen.log"
env >> "$FAKE_STATE/ssh-keygen.env"
if [ "$1" = -Y ]; then
  case "\${FAKE_KEYGEN_MODE:-}" in
    other) echo "something else went wrong" >&2; exit 1 ;;
    vanish) /usr/bin/ssh-add -D >/dev/null 2>&1 ;;
    sigint) kill -INT $PPID; sleep 0.3 ;;
    sighup) kill -HUP $PPID; sleep 0.3 ;;
  esac
fi
exec /usr/bin/ssh-keygen "$@"
`;

export const q = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

// The fakes and the Mac copy of the sources are written once per test file and
// shared by its tests: a script that is new to the machine costs its first run
// a few hundred milliseconds (measured on macOS), which per-test copies would
// pay every time. A test that edits the sources asks for its own (ownShare).
let tools;
function sharedTools() {
  if (tools) return tools;
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/sct-"));
  process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "b");
  const openssh = path.join(root, "o");
  fs.mkdirSync(bin);
  fs.mkdirSync(openssh);
  for (const [name, text] of [
    ["op", FAKE_OP],
    ["launchctl", FAKE_LAUNCHCTL],
    ["ioreg", FAKE_IOREG],
  ]) {
    fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  }
  for (const [name, text] of [
    ["ssh-add", WRAP_ADD],
    ["ssh-keygen", WRAP_KEYGEN],
  ]) {
    fs.writeFileSync(path.join(openssh, name), text, { mode: 0o755 });
    // Linux finds them through PATH.
    fs.symlinkSync(path.join(openssh, name), path.join(bin, name));
  }
  const share = seamShare(path.join(root, "share"), {
    os: "darwin",
    opensshDir: openssh,
  });
  tools = { root, bin, openssh, share };
  return tools;
}

export function setup(
  t,
  {
    os = "darwin",
    agent: startAgent = true,
    domain = "user",
    ownShare = false,
  } = {},
) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/sc-"));
  const shared = sharedTools();
  const agents = [];
  const children = [];
  t.after(() => {
    try {
      const file = path.join(root, "s", "agent.pids");
      for (const pid of fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean))
        agents.push(Number(pid));
    } catch {
      // no job-started agent
    }
    for (const child of children) child.kill("SIGKILL");
    for (const pid of agents) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ctx = {
    root,
    home: path.join(root, "h"),
    xdg: path.join(root, "x"),
    bin: shared.bin,
    openssh: shared.openssh,
    state: path.join(root, "s"),
  };
  for (const dir of [ctx.home, ctx.xdg, ctx.state]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  ctx.runDir =
    os === "darwin"
      ? path.join(ctx.home, ".cache/ssh-route/run")
      : path.join(ctx.xdg, "ssh-route");
  fs.mkdirSync(ctx.runDir, { recursive: true, mode: 0o700 });
  ctx.fixedSock = path.join(ctx.runDir, "agent.sock");
  ctx.share =
    os !== "darwin"
      ? linuxShare()
      : ownShare
        ? seamShare(path.join(root, "share"), {
            os,
            opensshDir: ctx.openssh,
          })
        : shared.share;
  const configDir = path.join(ctx.home, ".config");
  fs.mkdirSync(path.join(ctx.home, ".local/share"), { recursive: true });
  fs.symlinkSync(ctx.share, path.join(ctx.home, ".local/share/ssh-route"));
  fs.symlinkSync(
    path.join(shareSrc, "gh-auth"),
    path.join(ctx.home, ".local/share/gh-auth"),
  );
  fs.mkdirSync(path.join(configDir, "gh-auth"), { recursive: true });
  fs.mkdirSync(path.join(configDir, "ssh-route"), { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "gh-auth", "config.json"),
    JSON.stringify({
      agentLifetimeMinutes: 450,
      onePassword: { vault: "v", orgOauthItem: "o", defaultPatItem: "p" },
      promptOnShellStart: false,
    }),
  );
  if (os === "darwin") {
    if (domain !== null) {
      fs.writeFileSync(
        path.join(configDir, "gh-auth", "launchd-domain"),
        domain,
      );
    }
    const agentsDir = path.join(ctx.home, "Library", "LaunchAgents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, "com.berlysia.ssh-route.agent.plist"),
      "plist",
    );
    if (startAgent) fs.writeFileSync(path.join(ctx.state, "registered"), "");
  }
  fs.writeFileSync(path.join(ctx.state, "calls"), "");
  // Only the fake op reads this; it is not in any environment.
  fs.writeFileSync(path.join(ctx.state, "secret"), "s3cr3t-session-value");
  fs.writeFileSync(path.join(ctx.state, "ssh-add.log"), "");
  fs.writeFileSync(path.join(ctx.state, "ssh-keygen.log"), "");
  ctx.env = {
    PATH: `${ctx.bin}:${path.dirname(realBun)}:/usr/bin:/bin`,
    HOME: ctx.home,
    XDG_RUNTIME_DIR: ctx.xdg,
    FAKE_STATE: ctx.state,
    FAKE_SOCK: ctx.fixedSock,
    SSHK_AGENT_WAIT_SECONDS: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22",
  };
  if (startAgent) {
    const agent = spawnSync("/usr/bin/ssh-agent", ["-a", ctx.fixedSock], {
      encoding: "utf8",
    });
    const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(agent.stdout)?.[1]);
    assert.ok(pid, `ssh-agent failed: ${agent.stderr}`);
    agents.push(pid);
  }
  const key = path.join(root, "k1");
  const gen = spawnSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-t", "ed25519", "-N", "", "-C", "k1", "-f", key],
    { encoding: "utf8" },
  );
  assert.equal(gen.status, 0, gen.stderr);
  const pub = fs.readFileSync(`${key}.pub`, "utf8").trim();
  const [type, body] = pub.split(" ");
  ctx.key = { file: key, type, body, id: `${type} ${body}` };
  fs.writeFileSync(
    path.join(configDir, "ssh-route", "keys"),
    `${ctx.key.id} listed\n`,
  );
  fs.writeFileSync(
    path.join(ctx.state, "items.json"),
    JSON.stringify([
      { id: "item1", title: "Git key", vault: { id: "vault1" } },
    ]),
  );
  fs.writeFileSync(path.join(ctx.state, "pub-item1"), `${pub}\n`);
  fs.copyFileSync(key, path.join(ctx.state, "priv-item1"));
  ctx.stopAgent = () => process.kill(agents[0]);
  ctx.calls = () =>
    fs
      .readFileSync(path.join(ctx.state, "calls"), "utf8")
      .split("\n")
      .filter(Boolean);
  ctx.heldIds = () => {
    const r = spawnSync("/usr/bin/ssh-add", ["-L"], {
      env: { SSH_AUTH_SOCK: ctx.fixedSock },
      encoding: "utf8",
    });
    if (r.status === 1) return [];
    assert.equal(r.status, 0, r.stderr);
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ").slice(0, 2).join(" "));
  };
  ctx.log = (name) =>
    fs
      .readFileSync(path.join(ctx.state, name), "utf8")
      .split("\n")
      .filter(Boolean);
  ctx.loads = () => ctx.log("ssh-add.log").filter((l) => l.endsWith(" -"));
  ctx.probeFiles = () =>
    fs.readdirSync(ctx.runDir).filter((name) => name.endsWith(".pub"));
  // Runs `keys ssh unlock` with a terminal; resolves { status, out, err }.
  ctx.unlock = (args = [], env = {}) => ctx.keys("unlock", args, env);
  ctx.keys = (sub, args = [], env = {}, { entry: body = "keys-ssh.sh" } = {}) =>
    new Promise((resolve) => {
      const outFile = path.join(
        root,
        `out-${Math.random().toString(36).slice(2, 8)}`,
      );
      const errFile = `${outFile}.err`;
      const entry = path.isAbsolute(body) ? body : path.join(ctx.share, body);
      const [cmd, argv] = terminal(
        `exec bash ${q(entry)} ${sub} ${args.map(q).join(" ")} >${q(outFile)} 2>${q(errFile)}`,
      );
      const merged = { ...ctx.env, ...env };
      for (const k of Object.keys(merged))
        if (merged[k] === undefined) delete merged[k];
      const child = spawn(cmd, argv, {
        env: merged,
        stdio: ["pipe", "ignore", "ignore"],
      });
      children.push(child);
      child.stdin.end();
      const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      child.on("close", (status) => {
        clearTimeout(killer);
        const read = (f) =>
          fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
        resolve({ status, out: read(outFile), err: read(errFile) });
      });
    });
  return ctx;
}
