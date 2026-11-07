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
// A fake ghk that logs its arguments; FAKE_GHK_MINE_EXIT is the exit code of
// "unlock mine" (ghk's 9 and 10 are the ones the shell must survive).
const FAKE_GHK = `#!/bin/sh
echo "ghk $*" >> "$FAKE_LOG"
[ "$*" = "unlock mine" ] && exit "\${FAKE_GHK_MINE_EXIT:-0}"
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
  return { env, socketPath, calls };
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

function source(ctx, { input = "", ghtkn = "unlocked", extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("script", ["-qec", `. "${script}"`, "/dev/null"], {
      env: { ...ctx.env, FAKE_GHTKN: ghtkn, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    // The AI-shell case exits without reading stdin, so the write can hit a
    // closed pipe (EPIPE); the exit status is what the tests assert.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("exit", (status) =>
      resolve({ status, out, ms: Date.now() - started }),
    );
  });
}

const opts = { skip: !hasScript };

test("promptOnShellStart false asks nothing", opts, async () => {
  const ctx = setup({ prompt: false });
  const r = await source(ctx, { ghtkn: "locked" });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.deepEqual(ctx.calls(), []);
});

test("an AI shell is not asked", opts, async () => {
  const ctx = setup();
  const r = await source(ctx, {
    ghtkn: "locked",
    extraEnv: { CLAUDECODE: "1" },
  });
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.deepEqual(ctx.calls(), []);
});

test("both agents open: no question, quickly", opts, async () => {
  const ctx = setup();
  await startAgent(ctx, true);
  const r = await source(ctx);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.deepEqual(ctx.calls(), []);
  // bun's start-up is part of this; the agents' answers themselves are capped at 0.5 s.
  assert.ok(r.ms < 1500, `took ${r.ms} ms`);
});

test(
  "a locked ghtkn offers ghk unlock mine; y runs it, Enter skips",
  opts,
  async () => {
    const yes = setup();
    await startAgent(yes, true);
    const r1 = await source(yes, { ghtkn: "locked", input: "y\n" });
    assert.match(r1.out, /ghtkn \(your repos\) is locked/);
    assert.deepEqual(yes.calls(), ["ghk unlock mine"]);

    const skip = setup();
    await startAgent(skip, true);
    await source(skip, { ghtkn: "locked", input: "\n" });
    assert.deepEqual(skip.calls(), []);
  },
);

test("an empty org agent offers ghk unlock org", opts, async () => {
  const ctx = setup();
  await startAgent(ctx, false);
  const r = await source(ctx, { input: "y\n" });
  assert.match(r.out, /org token is not loaded/);
  assert.deepEqual(ctx.calls(), ["ghk unlock org"]);
});

for (const code of ["9", "10"]) {
  test(
    `ghk unlock mine ending with ${code} does not stop the org offer`,
    opts,
    async () => {
      const ctx = setup();
      await startAgent(ctx, false);
      const r = await source(ctx, {
        ghtkn: "locked",
        input: "y\ny\n",
        extraEnv: { FAKE_GHK_MINE_EXIT: code },
      });
      assert.match(r.out, /org token is not loaded/);
      assert.deepEqual(ctx.calls(), ["ghk unlock mine", "ghk unlock org"]);
    },
  );
}

test("a stopped org agent gets a one-line start hint", opts, async () => {
  const ctx = setup();
  const r = await source(ctx);
  assert.match(r.out, /systemctl --user start gh-org-agent\.service/);
  assert.deepEqual(ctx.calls(), []);
});

test("a silent org agent is passed over after 0.5 s", opts, async () => {
  const ctx = setup();
  await startSilentAgent(ctx);
  const r = await source(ctx);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
});
