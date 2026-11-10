// lib/agent-client.ts against small in-process unix-socket servers that play
// the agent's side (the real agent is covered in gh-auth-agent.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  agentSocketPath,
  getToken,
  loadToken,
  peekToken,
} from "../home/dot_local/share/gh-auth/lib/agent-client.ts";

type Cleanup = { after: (fn: () => void) => void };

const EXPIRES = "2099-01-01T00:00:00.000Z";

test("peekToken sends only peek and returns expiry without a token", async (t) => {
  const agent = await fakeAgent(t, (s) =>
    s.end(
      `${JSON.stringify({ ok: true, expiresAt: EXPIRES, token: "canary" })}\n`,
    ),
  );
  assert.deepEqual(await peekToken("pat", agent.sock), {
    kind: "open",
    expiresAt: EXPIRES,
  });
  assert.deepEqual(agent.lines, ['{"op":"peek","kind":"pat"}']);
});

test("peekToken distinguishes closed, stopped and invalid replies", async (t) => {
  const closed = await fakeAgent(t, (s) => s.end('{"closed":true}\n'));
  assert.deepEqual(await peekToken("org", closed.sock), { kind: "closed" });
  assert.deepEqual(
    await peekToken("org", path.join(tempDir(t), "missing.sock")),
    {
      kind: "stopped",
    },
  );
  for (const line of [
    "not json",
    "null",
    '{"ok":true}',
    '{"error":"bad_kind"}',
    '{"ok":true,"expiresAt":"bad date"}',
  ]) {
    const agent = await fakeAgent(t, (s) => s.end(`${line}\n`));
    assert.deepEqual(await peekToken("org", agent.sock), { kind: "no-answer" });
  }
  const silent = await fakeAgent(t, () => {});
  assert.deepEqual(await peekToken("org", silent.sock, 5), {
    kind: "no-answer",
  });
});

function tempDir(t: Cleanup): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(
      path.join(
        process.platform === "darwin" ? "/tmp" : os.tmpdir(),
        "gh-auth-client-",
      ),
    ),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A server that reads one line, records it, and calls reply(socket).
async function fakeAgent(
  t: Cleanup,
  reply: (socket: net.Socket, line: string) => void,
  sock = path.join(tempDir(t), "agent.sock"),
): Promise<{ sock: string; lines: string[] }> {
  const lines: string[] = [];
  const open = new Set<net.Socket>();
  const server = net.createServer((s) => {
    open.add(s);
    s.on("close", () => open.delete(s));
    s.on("error", () => {});
    let buf = "";
    s.on("data", (c) => {
      buf += c.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      lines.push(buf.slice(0, nl));
      reply(s, buf.slice(0, nl));
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  t.after(() => {
    for (const s of open) s.destroy();
    server.close();
  });
  return { sock, lines };
}

test("the socket path is under XDG_RUNTIME_DIR/gh-auth", () => {
  assert.equal(
    agentSocketPath("org", { XDG_RUNTIME_DIR: "/run/user/1000" }, "linux"),
    "/run/user/1000/gh-auth/agent.sock",
  );
  assert.equal(
    agentSocketPath("pat", { XDG_RUNTIME_DIR: "/run/user/1000" }, "linux"),
    "/run/user/1000/gh-auth/pat.sock",
  );
  assert.throws(() => agentSocketPath("org", {}, "linux"), /XDG_RUNTIME_DIR/);
});

test("token: an ok reply carries the token and its expiry", async (t) => {
  const agent = await fakeAgent(t, (s) =>
    s.end(
      `${JSON.stringify({ ok: true, token: "gho_x", expiresAt: EXPIRES })}\n`,
    ),
  );
  assert.deepEqual(await getToken("org", agent.sock), {
    kind: "token",
    token: "gho_x",
    expiresAt: EXPIRES,
  });
  assert.deepEqual(agent.lines, ['{"op":"get","kind":"org"}']);
});

test("token: the kind asked for goes on the wire", async (t) => {
  const agent = await fakeAgent(t, (s) => s.end('{"closed":true}\n'));
  await getToken("pat", agent.sock);
  assert.deepEqual(agent.lines, ['{"op":"get","kind":"pat"}']);
});

test("getToken, peekToken and loadToken select each kind's socket by default", async (t) => {
  const run = tempDir(t);
  fs.mkdirSync(
    path.dirname(agentSocketPath("org", { HOME: run, XDG_RUNTIME_DIR: run })),
    { recursive: true },
  );
  const previous = process.env.XDG_RUNTIME_DIR;
  const previousHome = process.env.HOME;
  process.env.XDG_RUNTIME_DIR = run;
  process.env.HOME = run;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
  });
  for (const kind of ["org", "pat"] as const) {
    const held = { token: `${kind}_only`, expiresAt: EXPIRES };
    const agent = await fakeAgent(
      t,
      (s, line) => {
        const request = JSON.parse(line) as { op: string; kind: string };
        assert.equal(request.kind, kind);
        s.end(
          `${JSON.stringify(request.op === "get" ? { ok: true, ...held } : request.op === "peek" ? { ok: true, expiresAt: EXPIRES } : { ok: true })}\n`,
        );
      },
      agentSocketPath(kind),
    );
    assert.deepEqual(await loadToken(kind, held), { ok: true });
    assert.deepEqual(await getToken(kind), { kind: "token", ...held });
    assert.deepEqual(await peekToken(kind), {
      kind: "open",
      expiresAt: EXPIRES,
    });
    assert.deepEqual(
      agent.lines.map((line) => JSON.parse(line)),
      [
        { op: "load", kind, ...held },
        { op: "get", kind },
        { op: "peek", kind },
      ],
    );
  }
});

test("closed: a closed reply is kind closed", async (t) => {
  const agent = await fakeAgent(t, (s) => s.end('{"closed":true}\n'));
  assert.deepEqual(await getToken("org", agent.sock), { kind: "closed" });
});

test("stopped: no socket file, and a path that is not a socket", async (t) => {
  const dir = tempDir(t);
  assert.deepEqual(await getToken("org", path.join(dir, "missing.sock")), {
    kind: "stopped",
  });
  const plain = path.join(dir, "plain");
  fs.writeFileSync(plain, "");
  assert.deepEqual(await getToken("org", plain), { kind: "stopped" });
});

test("no-answer: a server that never replies returns within the 500 ms default", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const agent = await fakeAgent(t, () => t.mock.timers.tick(500));
  const started = Date.now();
  const reply = await getToken("org", agent.sock);
  const elapsed = Date.now() - started;
  assert.deepEqual(reply, { kind: "no-answer" });
  // The bound only proves it does not hang; a loaded machine (load average
  // around 30 during the full suite) delays the 500 ms timer itself.
  assert.ok(elapsed < 3_000, `took ${elapsed} ms`);
  assert.ok(elapsed >= 400, `returned after ${elapsed} ms, before the timeout`);
});

test("no-answer: a shorter timeout is honoured", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const agent = await fakeAgent(t, () => t.mock.timers.tick(100));
  const started = Date.now();
  assert.deepEqual(await getToken("org", agent.sock, 100), {
    kind: "no-answer",
  });
  assert.ok(Date.now() - started < 400);
});

test("no-answer: a closed connection or a malformed reply", async (t) => {
  const hangup = await fakeAgent(t, (s) => s.end());
  assert.deepEqual(await getToken("org", hangup.sock), { kind: "no-answer" });
  const junk = await fakeAgent(t, (s) => s.end("not json\n"));
  assert.deepEqual(await getToken("org", junk.sock), { kind: "no-answer" });
  const error = await fakeAgent(t, (s) => s.end('{"error":"bad_kind"}\n'));
  assert.deepEqual(await getToken("org", error.sock), { kind: "no-answer" });
  const partial = await fakeAgent(t, (s) => s.end('{"ok":true,"token":"a"}\n'));
  assert.deepEqual(await getToken("org", partial.sock), { kind: "no-answer" });
});

test("loadToken: ok, refused, stopped and no answer", async (t) => {
  const pat = { token: "ghp_p", expiresAt: EXPIRES };
  const okAgent = await fakeAgent(t, (s) => s.end('{"ok":true}\n'));
  assert.deepEqual(await loadToken("pat", pat, okAgent.sock), { ok: true });
  assert.deepEqual(JSON.parse(okAgent.lines[0] ?? ""), {
    op: "load",
    kind: "pat",
    ...pat,
  });

  const refusing = await fakeAgent(t, (s) =>
    s.end('{"error":"already_loaded"}\n'),
  );
  const refused = await loadToken("pat", pat, refusing.sock);
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.reason, /already_loaded/);

  const gone = await loadToken(
    "pat",
    pat,
    path.join(tempDir(t), "missing.sock"),
  );
  assert.equal(gone.ok, false);
  assert.match(gone.ok ? "" : gone.reason, /not running/);

  const silent = await fakeAgent(t, () => {});
  const unanswered = await loadToken("pat", pat, silent.sock, 5);
  assert.equal(unanswered.ok, false);
  assert.match(unanswered.ok ? "" : unanswered.reason, /did not answer/);
});
