// keys ssh unlock on a Mac: the key goes into the agent with a destination
// constraint (-H, -h github.com), and a signing probe proves the constraint
// holds before the key is left there. The agent, ssh-add and ssh-keygen are
// the real OpenSSH (ssh-add and ssh-keygen through logging wrappers); only
// 1Password (op) is a fake. Every test owns a short directory under /tmp, an
// agent it starts itself, and stops both at its end.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { terminal } from "./terminal-fixture.mjs";
import { linuxShare, seamShare, shareSrc } from "./lib/ssh-route-seam.mjs";

const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
const realBun = which("bun");
const hasTools = Boolean(
  realBun &&
  which("script") &&
  which("perl") &&
  ["ssh-agent", "ssh-add", "ssh-keygen"].every((n) =>
    fs.existsSync(`/usr/bin/${n}`),
  ),
);
const opts = { skip: !hasTools && "needs bun, script, perl and OpenSSH" };
const AGENT_REFUSED = "agent refused operation";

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

const q = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

function setup(
  t,
  { os = "darwin", agent: startAgent = true, domain = "user" } = {},
) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/sc-"));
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
    bin: path.join(root, "b"),
    openssh: path.join(root, "o"),
    state: path.join(root, "s"),
  };
  for (const dir of [ctx.home, ctx.xdg, ctx.bin, ctx.openssh, ctx.state]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  ctx.runDir =
    os === "darwin"
      ? path.join(ctx.home, ".cache/ssh-route/run")
      : path.join(ctx.xdg, "ssh-route");
  fs.mkdirSync(ctx.runDir, { recursive: true, mode: 0o700 });
  ctx.fixedSock = path.join(ctx.runDir, "agent.sock");
  ctx.share =
    os === "darwin"
      ? seamShare(path.join(root, "share"), { os, opensshDir: ctx.openssh })
      : linuxShare();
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
  fs.writeFileSync(path.join(ctx.bin, "op"), FAKE_OP, { mode: 0o755 });
  fs.writeFileSync(path.join(ctx.bin, "launchctl"), FAKE_LAUNCHCTL, {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(ctx.bin, "ioreg"), FAKE_IOREG, { mode: 0o755 });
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
  for (const [name, text] of [
    ["ssh-add", WRAP_ADD],
    ["ssh-keygen", WRAP_KEYGEN],
  ]) {
    fs.writeFileSync(path.join(ctx.openssh, name), text, { mode: 0o755 });
    // Linux finds them through PATH.
    fs.symlinkSync(path.join(ctx.openssh, name), path.join(ctx.bin, name));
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

describe("ssh-route-constraint", opts, () => {
  test("ssh-route-constraint: a constrained load passes -H and -h and survives the probe", async (t) => {
    const ctx = setup(t);
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err + r.out);
    const loads = ctx.loads();
    assert.equal(loads.length, 1, loads.join("\n"));
    const m = /^-q -t 27000 -H (\S+) -h github\.com -$/.exec(loads[0]);
    assert.ok(m, loads[0]);
    assert.equal(
      fs.realpathSync(m[1]),
      fs.realpathSync(path.join(ctx.share, "github_known_hosts")),
    );
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
    assert.deepEqual(ctx.probeFiles(), []);
    assert.ok(ctx.log("ssh-keygen.log").some((l) => l.startsWith("-Y sign")));
    // The real agent does refuse to sign with the loaded key.
    const probe = path.join(ctx.root, "probe.pub");
    fs.copyFileSync(`${ctx.key.file}.pub`, probe);
    const sign = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-Y", "sign", "-n", "check", "-f", probe],
      { env: { SSH_AUTH_SOCK: ctx.fixedSock }, input: "x\n", encoding: "utf8" },
    );
    assert.notEqual(sign.status, 0);
    assert.ok(sign.stderr.includes(AGENT_REFUSED), sign.stderr);
  });

  test("ssh-route-constraint: a failed constrained load clears the agent and never retries plain", async (t) => {
    const ctx = setup(t);
    const r = await ctx.unlock([], { FAKE_ADD_FAIL: "1" });
    assert.equal(r.status, 4, r.err);
    assert.equal(ctx.loads().length, 1);
    assert.deepEqual(ctx.heldIds(), []);
  });

  describe("a key that can sign, or an unclear probe, is removed", () => {
    for (const [name, env, code] of [
      ["the wrapper drops -H and -h", { FAKE_ADD_DROP: "1" }, 4],
      [
        "the probe fails with another message",
        { FAKE_KEYGEN_MODE: "other" },
        4,
      ],
      ["the key vanishes before the probe", { FAKE_KEYGEN_MODE: "vanish" }, 4],
      ["SIGINT arrives during the probe", { FAKE_KEYGEN_MODE: "sigint" }, 130],
      ["SIGHUP arrives during the probe", { FAKE_KEYGEN_MODE: "sighup" }, 129],
    ]) {
      test(name, async (t) => {
        const ctx = setup(t);
        const r = await ctx.unlock([], env);
        assert.equal(r.status, code, r.err);
        assert.deepEqual(ctx.heldIds(), []);
        assert.deepEqual(ctx.probeFiles(), []);
      });
    }
  });

  test("ssh-route-hostkeys: any other line stops unlock before op runs", async (t) => {
    const good = fs.readFileSync(
      path.join(shareSrc, "ssh-route/github_known_hosts"),
      "utf8",
    );
    const [first, ...rest] = good.trimEnd().split("\n");
    const variants = {
      comment: `# note\n${good}`,
      "cert-authority": `@cert-authority github.com ssh-ed25519 AAAA\n${good}`,
      "two hosts": `${first.replace("github.com", "github.com,gitlab.example")}\n${rest.join("\n")}\n`,
      wildcard: `${first.replace("github.com", "*.github.com")}\n${rest.join("\n")}\n`,
      hashed: `${first.replace("github.com", "|1|salt|hash")}\n${rest.join("\n")}\n`,
      unreadable: null,
    };
    for (const [name, text] of Object.entries(variants)) {
      const ctx = setup(t);
      const file = path.join(ctx.share, "github_known_hosts");
      if (text === null) fs.rmSync(file);
      else fs.writeFileSync(file, text);
      const r = await ctx.unlock();
      assert.equal(r.status, 2, `${name}: ${r.err}`);
      assert.deepEqual(ctx.log("calls"), [], name);
      assert.deepEqual(ctx.loads(), [], name);
      assert.match(r.err, /ssh-route\.md/, name);
    }
  });

  test("ssh-route-constraint: --lifetime reaches -t on the Mac path", async (t) => {
    for (const [minutes, seconds] of [
      ["5", "300"],
      ["1440", "86400"],
    ]) {
      const ctx = setup(t);
      const r = await ctx.unlock(["--lifetime", minutes]);
      assert.equal(r.status, 0, r.err);
      assert.match(ctx.loads()[0], new RegExp(`^-q -t ${seconds} `));
    }
    for (const bad of ["0", "1441", "a"]) {
      const ctx = setup(t);
      const r = await ctx.unlock(["--lifetime", bad]);
      assert.equal(r.status, 64, r.err);
      assert.deepEqual(ctx.log("calls"), []);
    }
  });

  test("ssh-route-constraint: Linux keeps the plain load", async (t) => {
    const ctx = setup(t, { os: "linux" });
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(ctx.loads(), ["-q -t 27000 -"]);
    assert.ok(!ctx.log("ssh-keygen.log").some((l) => l.startsWith("-Y")));
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
  });
});

// keys ssh on a Mac around the launchd job: registering it, choosing how to
// sign in, locking, status and wait. launchctl and op are fakes; the agent and
// ssh-add are the real ones.
describe("ssh-route-launchd (keys ssh on a Mac)", opts, () => {
  const firstIndex = (lines, prefix) =>
    lines.findIndex((l) => l.startsWith(prefix));

  test("ssh-route-launchd: unlock registers a missing job before op runs", async (t) => {
    const ctx = setup(t, { agent: false });
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err + r.out);
    const calls = ctx.calls();
    const bootstrap = firstIndex(calls, "launchctl bootstrap");
    const op = firstIndex(calls, "op ");
    assert.ok(bootstrap >= 0 && op > bootstrap, calls.join("\n"));
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
  });

  test("ssh-route-launchd: unlock stops with 4 before op when the agent is not available", async (t) => {
    const failing = setup(t, { agent: false });
    const a = await failing.unlock([], { FAKE_BOOTSTRAP_EXIT: "5" });
    assert.equal(a.status, 4, a.err);
    assert.ok(!failing.calls().some((l) => l.startsWith("op ")));

    const silent = setup(t, { agent: false });
    const b = await silent.unlock([], { FAKE_NO_START: "1" });
    assert.equal(b.status, 4, b.err);
    assert.ok(b.err.includes(silent.fixedSock), b.err);
    assert.ok(!silent.calls().some((l) => l.startsWith("op ")));
  });

  test("ssh-route-launchd: sign-in follows chooseSignIn and stops on a bad domain file", async (t) => {
    const over = setup(t);
    const a = await over.unlock();
    assert.equal(a.status, 0, a.err);
    const listEnv = fs.readFileSync(
      path.join(over.state, "op-env-item"),
      "utf8",
    );
    assert.match(listEnv, /^OP_BIOMETRIC_UNLOCK_ENABLED=false$/m);

    const desk = setup(t);
    const b = await desk.unlock([], {
      SSH_CONNECTION: undefined,
      FAKE_MANAGER: "Aqua",
    });
    assert.equal(b.status, 0, b.err);
    const deskEnv = fs.readFileSync(
      path.join(desk.state, "op-env-item"),
      "utf8",
    );
    assert.doesNotMatch(deskEnv, /^OP_BIOMETRIC_UNLOCK_ENABLED=/m);

    for (const bad of [null, "", "bogus"]) {
      const ctx = setup(t, { domain: bad });
      const r = await ctx.unlock();
      assert.equal(r.status, 2, `${bad}: ${r.err}`);
      assert.deepEqual(ctx.calls(), [], String(bad));
    }
  });

  test("ssh-route-launchd: no 1Password session outlives unlock", async (t) => {
    const secret = "s3cr3t-session-value";
    for (const [name, env, ok] of [
      ["success", {}, true],
      ["a failed key load", { FAKE_ADD_FAIL: "1" }, false],
      ["^C while the key is read", { FAKE_OP_READ_INT: "1" }, false],
      ["a hangup while the key is read", { FAKE_OP_READ_HUP: "1" }, false],
    ]) {
      const ctx = setup(t);
      // The real keys wrapper, with a gh-auth directory that holds no keys-gh.sh.
      const bin = path.join(ctx.root, "keysbin");
      fs.mkdirSync(bin);
      fs.copyFileSync(
        path.join(shareSrc, "../bin/executable_keys"),
        path.join(bin, "keys"),
      );
      fs.chmodSync(path.join(bin, "keys"), 0o755);
      const ghDir = path.join(ctx.home, ".local/share/gh-auth");
      fs.rmSync(ghDir);
      fs.mkdirSync(path.join(ghDir, "lib"), { recursive: true });
      fs.copyFileSync(
        path.join(shareSrc, "gh-auth/lib/flock.pl"),
        path.join(ghDir, "lib/flock.pl"),
      );
      const tmp = path.join(ctx.root, "t");
      fs.mkdirSync(tmp);
      const r = await ctx.keys(
        "unlock",
        [],
        { ...env, FAKE_OP_SIGNIN: "1", TMPDIR: tmp, XDG_RUNTIME_DIR: ctx.xdg },
        { entry: path.join(bin, "keys") },
      );
      // keys also runs a gh stage that is absent here, so its status says
      // nothing; the agent shows what the ssh stage did.
      assert.deepEqual(
        ctx.heldIds(),
        ok ? [ctx.key.id] : [],
        `${name}: ${r.err}${r.out}`,
      );
      const leaked = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(file);
          else if (entry.isFile() && file !== path.join(ctx.state, "calls")) {
            const text = fs.readFileSync(file, "utf8");
            if (text.includes(secret) && !file.startsWith(ctx.state))
              leaked.push(file);
          }
        }
      };
      for (const dir of [ctx.home, tmp, ctx.xdg]) walk(dir);
      assert.deepEqual(leaked, [], name);
      assert.ok(!r.out.includes(secret) && !r.err.includes(secret), name);
      for (const file of ["ssh-add.env", "ssh-keygen.env", "launchctl-env"]) {
        const f = path.join(ctx.state, file);
        // Without a record the check below would pass on nothing.
        assert.ok(
          fs.existsSync(f) ||
            (!ok && file === "ssh-keygen.env") ||
            file === "launchctl-env",
          `${name}: ${file} was not recorded`,
        );
        if (fs.existsSync(f))
          assert.ok(
            !fs.readFileSync(f, "utf8").includes(secret),
            `${name} ${file}`,
          );
      }
      assert.deepEqual(
        fs.readdirSync(tmp),
        [],
        `${name}: the handoff directory is removed`,
      );
    }
  });

  test("ssh-route-launchd: lock restarts an unreachable running agent", async (t) => {
    const reachable = setup(t);
    spawnSync("/usr/bin/ssh-add", [reachable.key.file], {
      env: { SSH_AUTH_SOCK: reachable.fixedSock },
    });
    const a = await reachable.keys("lock");
    assert.equal(a.status, 0, a.err);
    assert.ok(!reachable.calls().some((l) => l.startsWith("launchctl")));
    assert.deepEqual(reachable.heldIds(), []);

    const dead = setup(t);
    dead.stopAgent();
    const b = await dead.keys("lock");
    assert.equal(b.status, 0, b.err);
    assert.ok(
      dead
        .calls()
        .some((l) =>
          /^launchctl kickstart -k user\/\d+\/com\.berlysia\.ssh-route\.agent$/.test(
            l,
          ),
        ),
    );
    assert.deepEqual(dead.heldIds(), []);

    // An agent that never answers may hold keys: ssh-add is killed on its
    // time limit and has no exit status.
    const hung = setup(t);
    const h = await hung.keys("lock", [], { FAKE_ADD_HANG: "1" });
    assert.equal(h.status, 0, h.err);
    assert.ok(hung.calls().some((l) => l.startsWith("launchctl kickstart -k")));

    for (const env of [{ FAKE_KICK_EXIT: "3" }, { FAKE_NO_START: "1" }]) {
      const ctx = setup(t);
      ctx.stopAgent();
      const r = await ctx.keys("lock", [], env);
      assert.equal(r.status, 4, JSON.stringify(env) + r.err);
    }

    const absent = setup(t, { agent: false });
    const c = await absent.keys("lock");
    assert.equal(c.status, 0, c.err);
    assert.ok(
      !absent.calls().some((l) => /^launchctl (kickstart|bootstrap)/.test(l)),
    );
  });

  test("ssh-route-launchd: status and wait use the fixed agent on a Mac", async (t) => {
    const ctx = setup(t);
    const noXdg = { XDG_RUNTIME_DIR: undefined };
    const empty = await ctx.keys("status", [], noXdg);
    assert.match(empty.out, /agent running, no keys/);
    const add = () =>
      spawnSync("/usr/bin/ssh-add", [ctx.key.file], {
        env: { SSH_AUTH_SOCK: ctx.fixedSock },
      });
    const waiting = ctx.keys("wait", ["--timeout", "1"], {
      ...noXdg,
      SSHK_WAIT_INTERVAL_MS: "50",
    });
    setTimeout(add, 300);
    const done = await waiting;
    assert.equal(done.status, 0, done.err);
    const held = await ctx.keys("status", [], noXdg);
    assert.match(held.out, /agent running, 1 key/);
    assert.ok(
      ctx.log("ssh-add.log").length > 0,
      "ssh-add of OPENSSH_DIR was used",
    );

    // An empty HOME names HOME as the cause (keys-ssh.sh itself needs HOME,
    // so the TypeScript entry runs directly).
    for (const sub of ["status", "wait"]) {
      const r = spawnSync(
        realBun,
        [
          "--config=/dev/null",
          "--no-env-file",
          "run",
          path.join(ctx.share, "sshk.ts"),
          sub,
        ],
        {
          // bun puts its cache under a relative path when HOME is empty.
          cwd: ctx.root,
          env: { PATH: ctx.env.PATH, HOME: "", FAKE_STATE: ctx.state },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      if (sub === "wait") {
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /HOME/);
        assert.doesNotMatch(r.stderr, /XDG_RUNTIME_DIR/);
      } else {
        assert.match(r.stdout, /HOME/);
        assert.doesNotMatch(r.stdout, /XDG_RUNTIME_DIR/);
      }
    }
  });
});
