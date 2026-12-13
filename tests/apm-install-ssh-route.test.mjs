// Renders run_after_10-install-apm-skills.sh.tmpl with chezmoi and runs the
// result as a process, against a fake apm that records the SSH_AUTH_SOCK it
// was given and a real ssh-agent on a short socket path. HOME, XDG and PATH
// are isolated.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { seamShare } from "./lib/ssh-route-seam.mjs";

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
// The server Mac branch needs no Mac: the rendered script is run on any host
// with a route.sh whose seam line says Darwin, and route_limit needs timeout or perl.
const usableMac =
  has("chezmoi") &&
  (has("timeout") || has("perl")) &&
  ["ssh-agent", "ssh-add", "ssh-keygen"].every((name) =>
    fs.existsSync(`/usr/bin/${name}`),
  );
const macOpts = {
  skip: !usableMac && "needs chezmoi, timeout or perl, OpenSSH",
};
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
function setup(t, platform, { routeLib = true } = {}) {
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
  const mac = platform === "mac";
  // A Mac keeps the fixed socket under HOME and has no runtime directory.
  const runDir = mac
    ? path.join(home, ".cache/ssh-route/run")
    : path.join(xdg, "ssh-route");
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bin);
  if (mac && routeLib) {
    const share = seamShare(path.join(root, "share"), { os: "darwin" });
    fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
    fs.symlinkSync(share, path.join(home, ".local/share/ssh-route"));
  }
  fs.writeFileSync(path.join(home, ".apm/apm.yml"), "dependencies: {}\n");
  fs.writeFileSync(path.join(bin, "apm"), FAKE_APM, { mode: 0o755 });
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    ...(mac ? {} : { XDG_RUNTIME_DIR: xdg }),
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
          os: mac ? "darwin" : "linux",
          homeDir: home,
          kernel: { osrelease: KERNEL[platform] ?? KERNEL.linux },
        },
        ...(mac ? { is_private_machine: true, mac_role: "server" } : {}),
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
  const fixedSock = path.join(runDir, "agent.sock");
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

test(
  "apm-install-ssh-route: a server Mac gives apm the fixed agent while it holds a key",
  macOpts,
  (t) => {
    const held = setup(t, "mac");
    held.startAgent();
    held.loadKey();
    const r = held.run();
    assert.equal(r.apmSock, held.fixedSock);
    assert.ok(!r.out.includes(HINT), r.out);

    // No key, or no route.sh to ask: the environment stays as it was.
    const empty = setup(t, "mac");
    empty.startAgent();
    assert.equal(empty.run().apmSock, BRIDGE);
    const missing = setup(t, "mac", { routeLib: false });
    missing.startAgent();
    missing.loadKey();
    assert.equal(missing.run().apmSock, BRIDGE);

    // A failure without a key names the way out, as on WSL.
    const failed = setup(t, "mac");
    const out = failed.run({ FAKE_APM_FAIL: "1" });
    assert.equal(out.apmSock, BRIDGE);
    assert.ok(out.out.includes(HINT), out.out);
  },
);

// The apm dependencies are cloned through ssh-route's pinned GitHub host keys, so
// every source has to be GitHub. Entries are `- owner/repo[/path][#ref]` or
// `- git: owner/repo`; a URL or scp-style source must name github.com.
function nonGithubSources(yml) {
  const bad = [];
  for (const line of yml.split("\n")) {
    const m = /^ {4}- (?:git: )?(\S.*?)\s*$/.exec(line);
    if (!m || m[1].startsWith("#")) continue;
    const source = m[1];
    const short = /^[\w.-]+\/[\w.-]+(\/[\w./-]*)?(#[\w.-]+)?$/.test(source);
    const url = /^(?:https:\/\/|git@|ssh:\/\/git@)github\.com[/:]/.test(source);
    if (!short && !url) bad.push(source);
  }
  return bad;
}

test("apm-install-ssh-route: every apm dependency is a GitHub source", () => {
  const yml = fs.readFileSync(path.join(homeSrc, "dot_apm/apm.yml"), "utf8");
  assert.deepEqual(nonGithubSources(yml), []);
  // The check does see the entries, and does reject another host.
  assert.ok(/^ {4}- git: /m.test(yml));
  assert.deepEqual(
    nonGithubSources(`${yml}    - git: git@gitlab.example:team/skills.git\n`),
    ["git@gitlab.example:team/skills.git"],
  );
  assert.deepEqual(
    nonGithubSources(`${yml}    - git: https://gitlab.example/a/b\n`),
    ["https://gitlab.example/a/b"],
  );
});
