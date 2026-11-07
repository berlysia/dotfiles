// Sources gh_auth_unlock.sh under a terminal (script), with a fake ghtkn,
// fake unlock commands that only log, and a real or stand-in org agent.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const script = path.join(repo, "home/dot_shell_common/gh_auth_unlock.sh");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const bunPath = spawnSync("sh", ["-c", "command -v bun"], {
  encoding: "utf8",
}).stdout.trim();
const hasScript = spawnSync("sh", ["-c", "command -v script"]).status === 0;

const FAKE_GHTKN = `#!/bin/sh
case "$FAKE_GHTKN" in
  unlocked) echo '{"agent":{"running":true,"locked":false}}' ;;
  locked) echo '{"agent":{"running":true,"locked":true}}' ;;
  *) echo '{"agent":{"running":false}}' ;;
esac
`;
// A fake ghk that logs any unexpected invocation.
const FAKE_GHK = `#!/bin/sh
echo "ghk $*" >> "$FAKE_LOG"
exit 0
`;

const cleanups = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup({ prompt = true } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-shell-")),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const run = path.join(root, "run");
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/gh-auth"));
  fs.mkdirSync(bin);
  fs.mkdirSync(run, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "ghtkn"), FAKE_GHTKN, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "ghk"), FAKE_GHK, { mode: 0o755 });
  const config = JSON.parse(
    fs.readFileSync(
      path.join(repo, "home/dot_config/gh-auth/config.json"),
      "utf8",
    ),
  );
  config.promptOnShellStart = prompt;
  fs.mkdirSync(path.join(root, "config/gh-auth"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "config/gh-auth/config.json"),
    JSON.stringify(config, null, 2),
  );
  const log = path.join(root, "calls.log");
  fs.writeFileSync(log, "");
  const env = {
    PATH: `${bin}:${path.dirname(bunPath)}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_RUNTIME_DIR: run,
    FAKE_LOG: log,
  };
  const socketPath = path.join(run, "gh-auth/agent.sock");
  const calls = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { env, socketPath, calls, stderr: path.join(root, "stderr") };
}

async function startAgent(ctx, load) {
  const child = spawn(bunPath, ["run", path.join(shareSrc, "agent.ts")], {
    env: ctx.env,
    stdio: "ignore",
  });
  cleanups.push(() => child.kill("SIGKILL"));
  // Wait until the agent answers, not merely until the socket file exists.
  for (let i = 0; i < 100; i++) {
    const answered = await new Promise((resolve) => {
      const s = net.createConnection(ctx.socketPath, () =>
        s.write(`${JSON.stringify({ op: "get", kind: "org" })}\n`),
      );
      s.on("data", () => {
        s.destroy();
        resolve(true);
      });
      s.on("error", () => resolve(false));
    });
    if (answered) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  if (!load) return;
  const future = new Date(Date.now() + 3_600_000).toISOString();
  await new Promise((resolve) => {
    const s = net.createConnection(ctx.socketPath, () =>
      s.write(
        `${JSON.stringify({ op: "load", org: { token: "t1", expiresAt: future }, default: { token: "t2", expiresAt: future } })}\n`,
      ),
    );
    s.on("data", () => s.end());
    s.on("close", resolve);
  });
}

// A socket that accepts and never answers.
function startSilentAgent(ctx) {
  fs.mkdirSync(path.dirname(ctx.socketPath), { recursive: true, mode: 0o700 });
  const held = [];
  const server = net.createServer((s) => held.push(s)).listen(ctx.socketPath);
  cleanups.push(() => {
    for (const s of held) s.destroy();
    server.close();
  });
  return new Promise((r) => server.on("listening", r));
}

function source(ctx, { ghtkn = "unlocked", extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(
      "script",
      ["-qec", `. "${script}" 2>"${ctx.stderr}"`, "/dev/null"],
      {
        env: { ...ctx.env, FAKE_GHTKN: ghtkn, ...extraEnv },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("shell did not finish without input"));
    }, 3000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      child.stdin.destroy();
      resolve({
        status,
        out,
        stderr: fs.readFileSync(ctx.stderr, "utf8"),
        ms: Date.now() - started,
      });
    });
  });
}

const opts = { skip: !hasScript };

test("promptOnShellStart false reports nothing", opts, async () => {
  const ctx = setup({ prompt: false });
  const r = await source(ctx, { ghtkn: "locked" });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.equal(r.stderr, "");
  assert.deepEqual(ctx.calls(), []);
});

test("an AI shell reports nothing", opts, async () => {
  const ctx = setup();
  const r = await source(ctx, {
    ghtkn: "locked",
    extraEnv: { CLAUDECODE: "1" },
  });
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.equal(r.stderr, "");
  assert.deepEqual(ctx.calls(), []);
});

test("both agents open: no output, quickly", opts, async () => {
  const ctx = setup();
  await startAgent(ctx, true);
  const r = await source(ctx);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.equal(r.stderr, "");
  assert.deepEqual(ctx.calls(), []);
  // bun's start-up is part of this; the agents' answers themselves are capped at 0.5 s.
  assert.ok(r.ms < 1500, `took ${r.ms} ms`);
});

test(
  "locked mine and closed org are reported on one line without input",
  opts,
  async () => {
    const ctx = setup();
    await startAgent(ctx, false);
    const r = await source(ctx, { ghtkn: "locked" });
    assert.equal(r.status, 0);
    assert.equal(r.out, "");
    assert.equal(
      r.stderr,
      "gh-auth: mine=locked org=closed (unlock: ghk unlock)\n",
    );
    assert.deepEqual(ctx.calls(), []);
  },
);

test("a stopped org agent gets a one-line start hint", opts, async () => {
  const ctx = setup();
  const r = await source(ctx);
  assert.equal(r.out, "");
  assert.equal(
    r.stderr,
    "gh-auth: org=stopped (systemctl --user start gh-org-agent.service) (unlock: ghk unlock)\n",
  );
  assert.deepEqual(ctx.calls(), []);
});

test("both stopped agents get start hints on one line", opts, async () => {
  const ctx = setup();
  const r = await source(ctx, { ghtkn: "stopped" });
  assert.equal(r.out, "");
  assert.equal(
    r.stderr,
    "gh-auth: mine=stopped (systemctl --user start ghtkn-agent.service) org=stopped (systemctl --user start gh-org-agent.service) (unlock: ghk unlock)\n",
  );
  assert.deepEqual(ctx.calls(), []);
});

test("a silent org agent is passed over after 0.5 s", opts, async () => {
  const ctx = setup();
  await startSilentAgent(ctx);
  const r = await source(ctx);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.equal(r.stderr, "");
  assert.ok(r.ms < 1000, `took ${r.ms} ms`);
});

test("locked mine is reported when org does not answer", opts, async () => {
  const ctx = setup();
  await startSilentAgent(ctx);
  const r = await source(ctx, { ghtkn: "locked" });
  assert.equal(r.status, 0);
  assert.equal(r.out, "");
  assert.equal(r.stderr, "gh-auth: mine=locked (unlock: ghk unlock)\n");
  assert.deepEqual(ctx.calls(), []);
});
