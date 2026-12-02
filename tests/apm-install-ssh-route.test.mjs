// Renders run_after_10-install-apm-skills.sh.tmpl with chezmoi and runs the
// result as a process, against a fake apm that records the SSH_AUTH_SOCK it
// was given and a real ssh-agent on a short socket path. HOME, XDG and PATH
// are isolated.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const homeSrc = path.join(import.meta.dirname, "../home");
const template = path.join(
  homeSrc,
  ".chezmoiscripts/run_after_10-install-apm-skills.sh.tmpl",
);
const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const usable =
  process.platform === "linux" &&
  has("chezmoi") &&
  has("timeout") &&
  ["ssh-agent", "ssh-add", "ssh-keygen"].every((name) =>
    fs.existsSync(`/usr/bin/${name}`),
  );
const opts = { skip: !usable && "needs Linux, chezmoi, timeout and OpenSSH" };

const KERNEL = {
  wsl: "5.15.153.1-microsoft-standard-WSL2",
  linux: "6.1.0-generic",
};
const BRIDGE = "/bridge.sock";
const HINT = "run: keys ssh unlock, then: chezmoi apply";
// Records the agent it would authenticate with, then behaves like an install.
const FAKE_APM = `#!/bin/sh
case "$1" in
  --version) echo "apm version 0.0.1"; exit 0 ;;
esac
printf '%s' "\${SSH_AUTH_SOCK-<unset>}" > "$HOME/apm-sock"
if [ -z "\${FAKE_APM_FAIL:-}" ]; then : > "$HOME/.apm/apm.lock.yaml"; fi
exit "\${FAKE_APM_FAIL:-0}"
`;

// A short root under /tmp: unix socket paths are limited to about 100 bytes.
function setup(t, platform) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/ais-"));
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
  const bin = path.join(root, "b");
  fs.mkdirSync(path.join(home, ".apm"), { recursive: true });
  fs.mkdirSync(path.join(home, ".claude"));
  fs.mkdirSync(path.join(xdg, "ssh-route"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(home, ".apm/apm.yml"), "dependencies: {}\n");
  fs.writeFileSync(path.join(bin, "apm"), FAKE_APM, { mode: 0o755 });
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    XDG_RUNTIME_DIR: xdg,
    XDG_CONFIG_HOME: path.join(root, "config"),
    SSH_AUTH_SOCK: BRIDGE,
  };
  const config = path.join(root, "chezmoi.json");
  fs.writeFileSync(config, "{}");
  const rendered = spawnSync(
    "chezmoi",
    [
      "execute-template",
      "--source",
      homeSrc,
      "--config",
      config,
      "--override-data",
      JSON.stringify({
        chezmoi: {
          os: "linux",
          homeDir: home,
          kernel: { osrelease: KERNEL[platform] },
        },
      }),
    ],
    {
      input: fs.readFileSync(template, "utf8"),
      encoding: "utf8",
      env: { ...env, PATH: process.env.PATH },
    },
  );
  assert.equal(rendered.status, 0, rendered.stderr);
  const script = path.join(root, "install.sh");
  fs.writeFileSync(script, rendered.stdout);
  const fixedSock = path.join(xdg, "ssh-route", "agent.sock");
  return {
    fixedSock,
    marker: path.join(home, ".claude/.apm-skills-install-failed"),
    startAgent() {
      const r = spawnSync("/usr/bin/ssh-agent", ["-a", fixedSock], {
        encoding: "utf8",
      });
      const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(r.stdout)?.[1]);
      assert.ok(pid, `ssh-agent failed: ${r.stderr}`);
      agents.push(pid);
    },
    loadKey() {
      const file = path.join(root, "k1");
      const gen = spawnSync(
        "/usr/bin/ssh-keygen",
        ["-q", "-t", "ed25519", "-N", "", "-f", file],
        { encoding: "utf8" },
      );
      assert.equal(gen.status, 0, gen.stderr);
      const add = spawnSync("/usr/bin/ssh-add", [file], {
        encoding: "utf8",
        env: { ...env, SSH_AUTH_SOCK: fixedSock },
      });
      assert.equal(add.status, 0, add.stderr);
    },
    run(extraEnv = {}) {
      const r = spawnSync("bash", [script], {
        encoding: "utf8",
        env: { ...env, ...extraEnv },
        timeout: 20_000,
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return {
        out: r.stdout + r.stderr,
        apmSock: fs.readFileSync(path.join(home, "apm-sock"), "utf8"),
      };
    },
  };
}

test("WSL: apm gets the fixed agent while it holds a key", opts, (t) => {
  const ctx = setup(t, "wsl");
  ctx.startAgent();
  ctx.loadKey();
  const r = ctx.run();
  assert.equal(r.apmSock, ctx.fixedSock);
  assert.ok(!r.out.includes(HINT), r.out);
  assert.equal(fs.existsSync(ctx.marker), false);
});

test("WSL: a failure with the key loaded does not blame the key", opts, (t) => {
  const ctx = setup(t, "wsl");
  ctx.startAgent();
  ctx.loadKey();
  const r = ctx.run({ FAKE_APM_FAIL: "1" });
  assert.equal(r.apmSock, ctx.fixedSock);
  assert.ok(!r.out.includes(HINT), r.out);
  assert.equal(fs.existsSync(ctx.marker), true);
});

for (const [name, prepare] of [
  ["an agent without a key", (ctx) => ctx.startAgent()],
  ["no agent", () => {}],
]) {
  // Two homes: a successful install records its state, and the next run
  // would then skip apm.
  test(`WSL: ${name} leaves SSH_AUTH_SOCK as it was`, opts, (t) => {
    const ctx = setup(t, "wsl");
    prepare(ctx);
    const r = ctx.run();
    assert.equal(r.apmSock, BRIDGE);
    assert.ok(!r.out.includes(HINT), r.out);
  });

  test(`WSL: a failure with ${name} names keys ssh unlock`, opts, (t) => {
    const ctx = setup(t, "wsl");
    prepare(ctx);
    const r = ctx.run({ FAKE_APM_FAIL: "1" });
    assert.equal(r.apmSock, BRIDGE);
    assert.ok(r.out.includes(HINT), r.out);
    assert.equal(fs.existsSync(ctx.marker), true);
  });
}

test("outside WSL the fixed socket is never used", opts, (t) => {
  const ctx = setup(t, "linux");
  ctx.startAgent();
  ctx.loadKey();
  const r = ctx.run({ FAKE_APM_FAIL: "1" });
  assert.equal(r.apmSock, BRIDGE);
  assert.ok(!r.out.includes("keys ssh"), r.out);
});
