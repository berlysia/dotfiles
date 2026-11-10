// The org and PAT agents (agent.ts) run as a process on a unix socket in a temp
// XDG_RUNTIME_DIR. Module state in agent.ts is global (one accepted load per
// process), so each test starts its own agent instead of importing
// handleRequest.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const repo = path.join(import.meta.dirname, "..");
const agentTs = path.join(repo, "home/dot_local/share/gh-auth/agent.ts");
const agentArgs = [
  "-e",
  `import { startAgent } from ${JSON.stringify(agentTs)}; startAgent("linux");`,
];
const bunPath = spawnSync("sh", ["-c", "command -v bun"], {
  encoding: "utf8",
}).stdout.trim();

const FUTURE = "2099-01-01T00:00:00.000Z";
const ORG = { token: "gho_fake_org_token_aaa", expiresAt: FUTURE };
const PAT = { token: "ghp_fake_default_pat_bbb", expiresAt: FUTURE };

type Ctx = { run: string; sock: string; dir: string };

// Temp dirs and agents are released with t.after (not afterEach) so tests can
// run side by side without removing each other's directories.
function setup(t: { after: (fn: () => void) => void }): Ctx {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-agent-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "gh-auth");
  return { run: root, dir, sock: path.join(dir, "agent.sock") };
}

function agentEnv(ctx: Ctx): Record<string, string> {
  return {
    PATH: `${path.dirname(bunPath)}:/usr/bin:/bin`,
    HOME: ctx.run,
    XDG_RUNTIME_DIR: ctx.run,
    GH_AUTH_AGENT_KIND: "org",
  };
}

async function startAgent(
  ctx: Ctx,
  t: { after: (fn: () => void) => void },
  kind = "org",
  fastReadTimeout = false,
): Promise<ChildProcess> {
  const args = fastReadTimeout
    ? [
        "-e",
        `${agentArgs[1]}; const original = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...args) => { if (ms !== 1000) throw new Error('unexpected read timeout'); return original(fn, 20, ...args); };`,
      ]
    : agentArgs;
  const child = spawn(bunPath, args, {
    env: { ...agentEnv(ctx), GH_AUTH_AGENT_KIND: kind },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  const deadline = Date.now() + 5_000;
  for (;;) {
    const up = await new Promise<boolean>((resolve) => {
      const s = net.createConnection(ctx.sock);
      s.on("connect", () => {
        s.destroy();
        resolve(true);
      });
      s.on("error", () => resolve(false));
    });
    if (up) return child;
    assert.ok(Date.now() < deadline, "the agent did not start listening");
    await new Promise((r) => setTimeout(r, 15));
  }
}

type Exchange = { data: string; closedByPeer: boolean; elapsedMs: number };

// Sends raw bytes and reads until the agent closes the connection.
function raw(
  sock: string,
  payload: string | Buffer | null,
  waitMs = 3_000,
): Promise<Exchange> {
  return new Promise((resolve) => {
    // Monotonic: a wall-clock jump would otherwise show up as a slow drop.
    const started = performance.now();
    let data = "";
    let finished = false;
    const finish = (closedByPeer: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      s.destroy();
      resolve({
        data,
        closedByPeer,
        elapsedMs: Math.round(performance.now() - started),
      });
    };
    const s = net.createConnection(sock);
    const timer = setTimeout(() => finish(false), waitMs);
    s.on("connect", () => {
      if (payload !== null) s.write(payload);
    });
    s.on("data", (c) => (data += c.toString("utf8")));
    // The agent may reset the connection while a large payload is in flight.
    s.on("error", () => finish(true));
    s.on("close", () => finish(true));
  });
}

async function ask(sock: string, request: unknown): Promise<unknown> {
  const r = await raw(sock, `${JSON.stringify(request)}\n`);
  assert.ok(r.closedByPeer, "one reply per connection, then the agent closes");
  return JSON.parse(r.data);
}

const load = (sock: string, token: object, kind = "org") =>
  ask(sock, { op: "load", kind, ...token });

test("peek reports expiry without returning the held token", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t);
  assert.deepEqual(await ask(ctx.sock, { op: "peek", kind: "org" }), {
    closed: true,
  });
  assert.deepEqual(await load(ctx.sock, ORG), { ok: true });
  const reply = await raw(ctx.sock, '{"op":"peek","kind":"org"}\n');
  assert.deepEqual(JSON.parse(reply.data), { ok: true, expiresAt: FUTURE });
  assert.equal(reply.data.includes(ORG.token), false);
  assert.deepEqual(await ask(ctx.sock, { op: "peek", kind: "pat" }), {
    error: "bad_kind",
  });
});

test("peek treats an expired token as closed", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t);
  await load(ctx.sock, { ...ORG, expiresAt: "2000-01-01T00:00:00.000Z" });
  assert.deepEqual(await ask(ctx.sock, { op: "peek", kind: "org" }), {
    closed: true,
  });
});

test("get on an empty agent answers closed only for its kind", async (t) => {
  const ctx = setup(t);
  ctx.sock = path.join(ctx.dir, "pat.sock");
  await startAgent(ctx, t, "pat");
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "pat" }), {
    closed: true,
  });
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "org" }), {
    error: "bad_kind",
  });
  assert.deepEqual(await ask(ctx.sock, { op: "load", kind: "org", ...ORG }), {
    error: "bad_kind",
  });
  assert.deepEqual(
    await ask(ctx.sock, { op: "load", org: ORG, default: PAT }),
    { error: "bad_kind" },
  );
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "pat" }), {
    closed: true,
  });
});

test("two agents in one runtime dir hold separate tokens and accept one load", async (t) => {
  const org = setup(t);
  const pat = { ...org, sock: path.join(org.dir, "pat.sock") };
  await startAgent(org, t);
  await startAgent(pat, t, "pat");
  assert.notEqual(fs.statSync(org.sock).ino, fs.statSync(pat.sock).ino);
  assert.deepEqual(await load(org.sock, ORG), { ok: true });
  assert.deepEqual(await load(pat.sock, PAT, "pat"), { ok: true });
  assert.deepEqual(await load(pat.sock, ORG, "pat"), {
    error: "already_loaded",
  });
  assert.deepEqual(await ask(org.sock, { op: "get", kind: "org" }), {
    ok: true,
    ...ORG,
  });
  assert.deepEqual(await ask(pat.sock, { op: "get", kind: "pat" }), {
    ok: true,
    ...PAT,
  });
  assert.deepEqual(await load(pat.sock, ORG, "org"), { error: "bad_kind" });
});

test("a token past its expiry is answered as closed", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t);
  assert.deepEqual(
    await load(ctx.sock, { ...ORG, expiresAt: "2000-01-01T00:00:00.000Z" }),
    { ok: true },
  );
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "org" }), {
    closed: true,
  });
});

for (const kind of [undefined, "default"]) {
  test(`startup rejects kind=${kind} before creating a socket`, (t) => {
    const ctx = setup(t);
    const r = spawnSync(bunPath, agentArgs, {
      env: { ...agentEnv(ctx), GH_AUTH_AGENT_KIND: kind },
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /GH_AUTH_AGENT_KIND/);
    assert.equal(fs.existsSync(ctx.dir), false);
  });
}

test("a malformed load is refused without using up the one load", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t);
  const bad = [
    {},
    { token: "", expiresAt: FUTURE },
    { token: 5, expiresAt: FUTURE },
    { token: "x", expiresAt: "not a date" },
    { token: "x" },
  ];
  for (const token of bad) {
    assert.deepEqual(await load(ctx.sock, token), { error: "bad_load" });
  }
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "org" }), {
    closed: true,
  });
  assert.deepEqual(await load(ctx.sock, ORG), { ok: true });
});

test("extra fields in a load are not kept or served", async (t) => {
  // agent.ts copies token and expiresAt only. The held object is not
  // readable from outside, and the request text can linger as garbage in the
  // process, so the check is on what the agent can hand out: a refresh
  // token sent along never comes back, whichever kind is asked for.
  const ctx = setup(t);
  await startAgent(ctx, t);
  const canary = "ghr_fake_refresh_canary_zzz";
  const reply = await load(ctx.sock, {
    ...ORG,
    refreshToken: canary,
    nested: { refresh_token: canary },
  });
  assert.deepEqual(reply, { ok: true });
  for (const kind of ["org"]) {
    const r = await raw(ctx.sock, `${JSON.stringify({ op: "get", kind })}\n`);
    assert.ok(!r.data.includes(canary));
    assert.deepEqual(Object.keys(JSON.parse(r.data)).sort(), [
      "expiresAt",
      "ok",
      "token",
    ]);
  }
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "org" }), {
    ok: true,
    ...ORG,
  });
});

test("bad requests get an error reply and the agent keeps serving", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t);
  const cases: [string, string][] = [
    ["not json at all\n", "invalid JSON"],
    ["[1,2]\n", "a JSON array"],
    ["null\n", "JSON null"],
    ['{"op":"get","kind":"root"}\n', "an unknown kind"],
    ['{"op":"get"}\n', "a missing kind"],
    ['{"op":"delete"}\n', "an unknown op"],
    ["{}\n", "an empty object"],
  ];
  for (const [payload, label] of cases) {
    const r = await raw(ctx.sock, payload);
    assert.ok(r.closedByPeer, label);
    assert.equal(typeof JSON.parse(r.data).error, "string", label);
  }
  assert.deepEqual(await load(ctx.sock, ORG), { ok: true });
});

test("a request over 16 KiB is refused and the agent keeps serving", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t);
  // No newline: the agent must cut it off by size, not wait for the end.
  const r = await raw(ctx.sock, "a".repeat(20 * 1024));
  assert.ok(r.closedByPeer);
  // The reply may be lost if the reset races it; when it arrives it is an
  // error, never a token.
  if (r.data !== "") assert.equal(JSON.parse(r.data).error, "too_large");
  assert.deepEqual(await load(ctx.sock, ORG), { ok: true });
  // The same size with a newline inside the first 16 KiB is still served.
  const padded = `${JSON.stringify({ op: "get", kind: "org" })}\n${"b".repeat(100)}`;
  const ok = await raw(ctx.sock, padded);
  assert.equal(JSON.parse(ok.data).ok, true);
});

test("idle clients (nothing sent, or a line that never ends) are dropped at the read deadline", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t, "org", true);
  // Both wait at once so the test costs one timeout, not two.
  const silent = raw(ctx.sock, null, 4_000);
  const partial = raw(ctx.sock, '{"op":"get","kind":"o', 4_000);
  // Meanwhile the agent still answers others.
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "org" }), {
    closed: true,
  });
  for (const r of await Promise.all([silent, partial])) {
    assert.ok(r.closedByPeer, "the agent should close the idle connection");
    assert.equal(r.data, "");
    assert.ok(
      r.elapsedMs >= 15 && r.elapsedMs < 500,
      `dropped after ${r.elapsedMs} ms`,
    );
  }
  assert.deepEqual(await load(ctx.sock, ORG), { ok: true });
});

test("the socket is mode 600 and its directory 700", async (t) => {
  const ctx = setup(t);
  // A looser directory left by something else is tightened.
  fs.mkdirSync(ctx.dir, { mode: 0o755 });
  fs.chmodSync(ctx.dir, 0o755);
  await startAgent(ctx, t);
  await ask(ctx.sock, { op: "get", kind: "org" });
  assert.equal(fs.statSync(ctx.sock).mode & 0o777, 0o600);
  assert.equal(fs.statSync(ctx.dir).mode & 0o777, 0o700);
});

test("a fresh runtime dir gets a 700 directory", async (t) => {
  const ctx = setup(t);
  await startAgent(ctx, t);
  assert.equal(fs.statSync(ctx.dir).mode & 0o777, 0o700);
});

test("a stale socket file is replaced", async (t) => {
  const ctx = setup(t);
  fs.mkdirSync(ctx.dir, { mode: 0o700 });
  // Bind a unix socket and leave the file behind by killing its owner.
  const holder = spawnSync(
    bunPath,
    [
      "-e",
      `const n=require("node:net");n.createServer().listen(${JSON.stringify(ctx.sock)},()=>process.kill(process.pid,"SIGKILL"));`,
    ],
    { timeout: 5_000 },
  );
  assert.equal(holder.signal, "SIGKILL");
  assert.ok(fs.lstatSync(ctx.sock).isSocket());
  await startAgent(ctx, t);
  assert.deepEqual(await ask(ctx.sock, { op: "get", kind: "org" }), {
    closed: true,
  });
});

test("a symlink at the socket path stops the agent without listening", (t) => {
  const ctx = setup(t);
  fs.mkdirSync(ctx.dir, { mode: 0o700 });
  const target = path.join(ctx.run, "elsewhere.sock");
  fs.symlinkSync(target, ctx.sock);
  const r = spawnSync(bunPath, agentArgs, {
    env: agentEnv(ctx),
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(r.signal, null, "the agent kept running");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /symlink/);
  assert.ok(!fs.existsSync(target), "it must not bind through the link");
  assert.ok(fs.lstatSync(ctx.sock).isSymbolicLink(), "the link is untouched");
});

test("a regular file at the socket path stops the agent too", (t) => {
  const ctx = setup(t);
  fs.mkdirSync(ctx.dir, { mode: 0o700 });
  fs.writeFileSync(ctx.sock, "precious");
  const r = spawnSync(bunPath, agentArgs, {
    env: agentEnv(ctx),
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(r.signal, null, "the agent kept running");
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(ctx.sock, "utf8"), "precious");
});

test("SIGTERM stops the agent with exit 0", async (t) => {
  const ctx = setup(t);
  const child = await startAgent(ctx, t);
  let stderr = "";
  child.stderr?.on("data", (chunk) => (stderr += chunk));
  // `close` (not `exit`) so stderr is fully read before the assertion.
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) =>
    child.on("close", (code, signal) => resolve({ code, signal })),
  );
  child.kill("SIGTERM");
  // This test connects and signals at once, which is exactly the window in
  // which a handler installed after listen is missing; the signal and stderr
  // in the message tell that case from a crash.
  assert.deepEqual(
    await exited,
    { code: 0, signal: null },
    [
      "SIGTERM before the agent's handler exists kills it (signal SIGTERM,",
      "code null). The handlers are now installed before listen; a",
      "regression here means that order changed.",
      `stderr: ${stderr}`,
    ].join("\n"),
  );
});
