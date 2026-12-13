// Sources gh_auth_unlock.sh under a terminal (script), with a fake ghtkn,
// fake unlock commands that only log, and a real or stand-in org agent.
import { terminal } from "./terminal-fixture.mjs";
import assert from "node:assert/strict";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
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
if [ -n "\${FAKE_GHTKN_STALL:-}" ]; then exec sleep 5; fi
case "$FAKE_GHTKN" in
  unlocked) echo '{"agent":{"running":true,"locked":false}}' ;;
  locked) echo '{"agent":{"running":true,"locked":true}}' ;;
  *) echo '{"agent":{"running":false}}' ;;
esac
`;
// A fake keys that logs any unexpected invocation.
const FAKE_KEYS = `#!/bin/sh
echo "keys $*" >> "$FAKE_LOG"
exit 0
`;

const cleanups = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup({ prompt = true, pat = "token" } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(
        process.platform === "darwin" ? "/tmp" : os.tmpdir(),
        "gh-auth-shell-",
      ),
    ),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const run = path.join(root, "run");
  const runtime =
    process.platform === "darwin"
      ? path.join(home, ".cache/gh-auth/run")
      : path.join(run, "gh-auth");
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/gh-auth"));
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "uname"), "#!/bin/sh\necho Linux\n", {
    mode: 0o755,
  });
  fs.mkdirSync(run, { mode: 0o700 });
  writeFakeBin(path.join(bin, "ghtkn"), FAKE_GHTKN);
  fs.writeFileSync(path.join(bin, "keys"), FAKE_KEYS, { mode: 0o755 });
  const config = JSON.parse(
    fs.readFileSync(
      path.join(repo, "home/dot_config/gh-auth/config.json"),
      "utf8",
    ),
  );
  config.promptOnShellStart = prompt;
  fs.mkdirSync(path.join(home, ".config/gh-auth"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config/gh-auth/launchd-domain"), "gui\n");
  fs.writeFileSync(
    path.join(home, ".config/gh-auth/config.json"),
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
  const socketPath = path.join(runtime, "agent.sock");
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  if (pat !== "stopped") {
    const sockets = new Set();
    const server = net
      .createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk.toString();
          if (!buffer.includes("\n")) return;
          // shell-status asks with peek, which never carries the token.
          assert.deepEqual(JSON.parse(buffer.split("\n")[0]), {
            op: "peek",
            kind: "pat",
          });
          if (pat === "no-answer") return;
          socket.end(
            `${JSON.stringify(pat === "token" ? { ok: true, expiresAt: "2099-01-01T00:00:00Z" } : { closed: true })}\n`,
          );
        });
      })
      .listen(path.join(runtime, "pat.sock"));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
  }
  const calls = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { env, socketPath, calls, stderr: path.join(root, "stderr") };
}

async function startAgent(ctx, load) {
  const child = spawn(bunPath, ["run", path.join(shareSrc, "agent.ts")], {
    env: { ...ctx.env, GH_AUTH_AGENT_KIND: "org" },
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
        `${JSON.stringify({ op: "load", kind: "org", token: "t1", expiresAt: future })}\n`,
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
    const child = spawn(...terminal(`. "${script}" 2>"${ctx.stderr}"`), {
      env: { ...ctx.env, FAKE_GHTKN: ghtkn, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end();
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

test(
  "Darwin stopped agents show launchctl kickstart hints for all three labels",
  opts,
  async () => {
    const ctx = setup({ pat: "stopped" });
    fs.writeFileSync(
      path.join(ctx.env.PATH.split(":")[0], "uname"),
      "#!/bin/sh\necho Darwin\n",
    );
    const r = await source(ctx, { ghtkn: "stopped" });
    assert.equal(r.status, 0);
    for (const kind of ["ghtkn", "org", "pat"]) {
      assert.match(
        r.stderr,
        new RegExp(
          `launchctl kickstart -k gui/${process.getuid()}/com\\.berlysia\\.gh-auth\\.${kind}-agent`,
        ),
      );
    }
    assert.doesNotMatch(r.stderr, /systemctl/);
    assert.deepEqual(ctx.calls(), []);
  },
);

test(
  "Darwin in the user domain points at keys gh unlock; a bad value at chezmoi apply",
  opts,
  async () => {
    for (const [value, expected] of [
      ["user\n", /gh-auth: mine=stopped org=stopped pat=stopped \(unlock:/],
      ["typo\n", /mine=stopped \(chezmoi apply\)/],
    ]) {
      const ctx = setup({ pat: "stopped" });
      fs.writeFileSync(
        path.join(ctx.env.PATH.split(":")[0], "uname"),
        "#!/bin/sh\necho Darwin\n",
      );
      fs.writeFileSync(
        path.join(ctx.env.HOME, ".config/gh-auth/launchd-domain"),
        value,
      );
      const r = await source(ctx, { ghtkn: "stopped" });
      assert.equal(r.status, 0);
      assert.match(r.stderr, expected);
      assert.doesNotMatch(r.stderr, /launchctl|systemctl/);
    }
  },
);

test("promptOnShellStart false reports nothing", opts, async () => {
  const ctx = setup({ prompt: false });
  const r = await source(ctx, { ghtkn: "locked" });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.equal(r.stderr, "");
  assert.deepEqual(ctx.calls(), []);
});

test("an AI shell reports nothing", opts, async () => {
  for (const key of ["CLAUDECODE", "ANTIGRAVITY_AGENT"]) {
    const ctx = setup();
    const r = await source(ctx, {
      ghtkn: "locked",
      extraEnv: { [key]: "1" },
    });
    assert.doesNotMatch(r.out, /gh-auth:/, key);
    assert.equal(r.stderr, "", key);
    assert.deepEqual(ctx.calls(), [], key);
  }
});

test("all three agents open: no output, quickly", opts, async () => {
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
      "gh-auth: mine=locked org=closed (unlock: keys gh unlock mine; keys gh unlock org)\n",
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
    "gh-auth: org=stopped (systemctl --user start gh-org-agent.service) (unlock: keys gh unlock org)\n",
  );
  assert.deepEqual(ctx.calls(), []);
});

test("both stopped agents get start hints on one line", opts, async () => {
  const ctx = setup();
  const r = await source(ctx, { ghtkn: "stopped" });
  assert.equal(r.out, "");
  assert.equal(
    r.stderr,
    "gh-auth: mine=stopped (systemctl --user start ghtkn-agent.service) org=stopped (systemctl --user start gh-org-agent.service) (unlock: keys gh unlock mine; keys gh unlock org)\n",
  );
  assert.deepEqual(ctx.calls(), []);
});

test("a silent org agent gets guidance after 0.5 s", opts, async () => {
  const ctx = setup();
  await startSilentAgent(ctx);
  const r = await source(ctx);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /gh-auth:/);
  assert.equal(
    r.stderr,
    "gh-auth: org=no-answer (unlock: keys gh unlock org)\n",
  );
  assert.ok(r.ms < 1000, `took ${r.ms} ms`);
});

test("locked mine is reported when org does not answer", opts, async () => {
  const ctx = setup();
  await startSilentAgent(ctx);
  const r = await source(ctx, { ghtkn: "locked" });
  assert.equal(r.status, 0);
  assert.equal(r.out, "");
  assert.equal(
    r.stderr,
    "gh-auth: mine=locked org=no-answer (unlock: keys gh unlock mine; keys gh unlock org)\n",
  );
  assert.deepEqual(ctx.calls(), []);
});

for (const [pat, orgOpen, unlock] of [
  ["closed", false, "keys gh unlock mine; keys gh unlock org"],
  ["closed", true, "keys gh unlock mine"],
  ["token", false, "keys gh unlock org"],
  ["stopped", true, "keys gh unlock mine"],
  ["no-answer", true, "keys gh unlock mine"],
]) {
  test(
    `per-agent guidance: pat=${pat}, org=${orgOpen ? "token" : "closed"}`,
    opts,
    async () => {
      const ctx = setup({ pat });
      await startAgent(ctx, orgOpen);
      const result = await source(ctx);
      assert.equal(result.status, 0);
      assert.match(result.stderr, new RegExp(`\\(unlock: ${unlock}\\)`));
      if (pat !== "token")
        assert.match(result.stderr, new RegExp(`pat=${pat}`));
      if (pat === "stopped")
        assert.match(
          result.stderr,
          /pat=stopped \(systemctl --user start gh-pat-agent.service\)/,
        );
      assert.deepEqual(ctx.calls(), []);
    },
  );
}

test("shell-status includes pat=closed in its single line", opts, async () => {
  const ctx = setup({ pat: "closed" });
  await startAgent(ctx, false);
  const result = await new Promise((resolve) => {
    const child = spawn(
      bunPath,
      ["run", path.join(shareSrc, "shell-status.ts")],
      { env: { ...ctx.env, FAKE_GHTKN: "unlocked" } },
    );
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("close", (status) => resolve({ status, out }));
  });
  assert.deepEqual(result, {
    status: 0,
    out: "ghtkn=unlocked org=closed pat=closed\n",
  });
});

test("all three timeouts run in parallel", opts, async () => {
  const ctx = setup({ pat: "no-answer" });
  await startSilentAgent(ctx);
  const result = await source(ctx, { extraEnv: { FAKE_GHTKN_STALL: "1" } });
  assert.match(result.stderr, /org=no-answer pat=no-answer/);
  assert.ok(result.ms < 950, `two 500 ms probes took ${result.ms} ms`);
});

test("Darwin stopped agents give an OS-specific hint", opts, async () => {
  const ctx = setup({ pat: "stopped" });
  fs.writeFileSync(
    path.join(path.dirname(ctx.env.FAKE_LOG), "bin/uname"),
    "#!/bin/sh\necho Darwin\n",
    { mode: 0o755 },
  );
  const result = await source(ctx, { ghtkn: "stopped" });
  assert.equal(result.status, 0);
  assert.match(
    result.stderr,
    /mine=stopped \(launchctl kickstart -k gui\/\d+\/com\.berlysia\.gh-auth\.ghtkn-agent\)/,
  );
  assert.doesNotMatch(result.stderr, /systemctl/);
  assert.deepEqual(ctx.calls(), []);
});
