// Sources ssh_route_status.sh the way human.sh does, under a terminal
// (script) and with sh, against a real ssh-agent on a short socket path.
// HOME, XDG and PATH are isolated.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const shellCommon = path.join(repo, "home/dot_shell_common");
const script = path.join(shellCommon, "ssh_route_status.sh");
const shareSrc = path.join(repo, "home/dot_local/share/ssh-route");
const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
// ssh-route is deployed on WSL only, and `script -qec` is the util-linux form.
const usable =
  process.platform === "linux" &&
  has("script") &&
  has("timeout") &&
  ["ssh-agent", "ssh-add", "ssh-keygen"].every((name) =>
    fs.existsSync(`/usr/bin/${name}`),
  );
const opts = { skip: !usable && "needs Linux, script, timeout and OpenSSH" };

const NO_KEY = "ssh-route: agent=no-key (unlock: keys ssh unlock)\n";

// A short root under /tmp: unix socket paths are limited to about 100 bytes.
function setup(t, { prompt = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/srs-"));
  const agents = [];
  t.after(() => {
    for (const pid of agents) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, "h");
  const xdg = path.join(root, "x");
  fs.mkdirSync(path.join(xdg, "ssh-route"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/ssh-route"));
  fs.mkdirSync(path.join(home, ".config/ssh-route"), { recursive: true });
  if (prompt !== null) {
    fs.mkdirSync(path.join(home, ".config/gh-auth"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".config/gh-auth/config.json"),
      JSON.stringify({ promptOnShellStart: prompt }, null, 2),
    );
  }
  const ctx = {
    root,
    fixedSock: path.join(xdg, "ssh-route", "agent.sock"),
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      XDG_RUNTIME_DIR: xdg,
      SHELL_COMMON: shellCommon,
    },
  };
  ctx.startAgent = (sock) => {
    const r = spawnSync("/usr/bin/ssh-agent", ["-a", sock], {
      encoding: "utf8",
    });
    const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(r.stdout)?.[1]);
    assert.ok(pid, `ssh-agent failed: ${r.stderr}`);
    agents.push(pid);
    return sock;
  };
  // Makes a key, loads it into the agent at sock, returns its public key line.
  ctx.loadKey = (sock, name) => {
    const file = path.join(root, name);
    const gen = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", file],
      { encoding: "utf8" },
    );
    assert.equal(gen.status, 0, gen.stderr);
    const add = spawnSync("/usr/bin/ssh-add", [file], {
      encoding: "utf8",
      env: { ...ctx.env, SSH_AUTH_SOCK: sock },
    });
    assert.equal(add.status, 0, add.stderr);
    return fs.readFileSync(`${file}.pub`, "utf8");
  };
  ctx.listKey = (publicKey) =>
    fs.writeFileSync(path.join(home, ".config/ssh-route/keys"), publicKey);
  return ctx;
}

// Sources the script and then records the shell's own SSH_AUTH_SOCK.
function source(ctx, { extraEnv = {}, tty = true } = {}) {
  const stderr = path.join(ctx.root, "stderr");
  const after = path.join(ctx.root, "sock-after");
  const command = `. "${script}" 2>"${stderr}"; printf %s "\${SSH_AUTH_SOCK-<unset>}" >"${after}"`;
  const [cmd, args] = tty
    ? ["script", ["-qec", command, "/dev/null"]]
    : ["sh", ["-c", command]];
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      env: { ...ctx.env, ...extraEnv },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("shell did not finish"));
    }, 5000);
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      resolve({
        stderr: fs.readFileSync(stderr, "utf8"),
        sockAfter: fs.readFileSync(after, "utf8"),
        ms: Date.now() - started,
      });
    });
  });
}

test("an agent that holds a key reports nothing", opts, async (t) => {
  const ctx = setup(t);
  ctx.loadKey(ctx.startAgent(ctx.fixedSock), "k1");
  assert.equal((await source(ctx)).stderr, "");
});

test("an agent without a key reports no-key", opts, async (t) => {
  const ctx = setup(t);
  ctx.startAgent(ctx.fixedSock);
  assert.equal((await source(ctx)).stderr, NO_KEY);
});

test("no agent reports stopped and how to start it", opts, async (t) => {
  const ctx = setup(t);
  assert.equal(
    (await source(ctx)).stderr,
    "ssh-route: agent=stopped (systemctl --user start ssh-route-agent) (unlock: keys ssh unlock)\n",
  );
});

test("an agent that never answers is cut off", opts, async (t) => {
  const ctx = setup(t);
  const held = [];
  const server = net.createServer((s) => held.push(s)).listen(ctx.fixedSock);
  t.after(() => {
    for (const s of held) s.destroy();
    server.close();
  });
  await new Promise((r) => server.on("listening", r));
  const r = await source(ctx, {
    extraEnv: { SSH_ROUTE_STATUS_TIMEOUT: "0.2" },
  });
  assert.equal(
    r.stderr,
    "ssh-route: agent=no-answer (unlock: keys ssh unlock)\n",
  );
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
});

test("the shell's own SSH_AUTH_SOCK stays as it was", opts, async (t) => {
  const ctx = setup(t);
  ctx.startAgent(ctx.fixedSock);
  const set = await source(ctx, { extraEnv: { SSH_AUTH_SOCK: "/bridge" } });
  assert.equal(set.stderr, NO_KEY);
  assert.equal(set.sockAfter, "/bridge");
  assert.equal((await source(ctx)).sockAfter, "<unset>");
});

for (const [name, change] of [
  ["an AI agent's shell", { extraEnv: { CLAUDECODE: "1" } }],
  ["an Antigravity agent's shell", { extraEnv: { ANTIGRAVITY_AGENT: "1" } }],
  ["a shell without a terminal", { tty: false }],
  ["a shell without XDG_RUNTIME_DIR", { extraEnv: { XDG_RUNTIME_DIR: "" } }],
]) {
  test(`${name} reports nothing`, opts, async (t) => {
    const ctx = setup(t);
    ctx.startAgent(ctx.fixedSock);
    assert.equal((await source(ctx)).stderr, NO_KEY);
    assert.equal((await source(ctx, change)).stderr, "");
  });
}

for (const [name, prompt] of [
  ["promptOnShellStart false", false],
  ["no gh-auth config", null],
]) {
  test(`${name} reports nothing`, opts, async (t) => {
    const ctx = setup(t, { prompt });
    ctx.startAgent(ctx.fixedSock);
    assert.equal((await source(ctx)).stderr, "");
  });
}

test("over SSH, a forwarded agent decides by the key list", opts, async (t) => {
  const ctx = setup(t);
  ctx.startAgent(ctx.fixedSock);
  const forwarded = ctx.startAgent(path.join(ctx.root, "fwd.sock"));
  const publicKey = ctx.loadKey(forwarded, "k1");
  const extraEnv = {
    SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22",
    SSH_AUTH_SOCK: forwarded,
  };
  // Its key is not in the list: git would still use the fixed agent.
  assert.equal((await source(ctx, { extraEnv })).stderr, NO_KEY);
  ctx.listKey(publicKey);
  const listed = await source(ctx, { extraEnv });
  assert.equal(listed.stderr, "");
  assert.equal(listed.sockAfter, forwarded);
  // The same agent without SSH_CONNECTION is a local agent: not asked.
  assert.equal(
    (await source(ctx, { extraEnv: { SSH_AUTH_SOCK: forwarded } })).stderr,
    NO_KEY,
  );
});
