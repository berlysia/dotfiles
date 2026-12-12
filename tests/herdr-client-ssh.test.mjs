// herdr-client-ssh (home/dot_local/bin/executable_herdr-client-ssh) against a
// fake /proc. Each fake process has comm, cmdline, environ and fd/0; fd/0
// points at a file whose atime stands for the client's last input, or at
// "socket:[..]" for a client without a terminal. A fake `ss` shadows the real
// one, so a test decides whether the exact socket match is available.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const script = path.join(
  repo,
  "home/dot_local/bin/executable_herdr-client-ssh",
);
const REMOTE = "203.0.113.5 50000 10.0.0.2 22";
const OTHER = "198.51.100.7 50001 10.0.0.2 22";

function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "herdr-client-ssh-")),
  );
  const proc = path.join(root, "proc");
  const bin = path.join(root, "bin");
  const ttys = path.join(root, "ttys");
  for (const dir of [proc, bin, ttys]) fs.mkdirSync(dir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let ssOutput = null;
  const writeSs = () =>
    fs.writeFileSync(
      path.join(bin, "ss"),
      ssOutput === null
        ? "#!/bin/sh\nexit 1\n"
        : `#!/bin/sh\ncat <<'EOF'\n${ssOutput}\nEOF\n`,
      { mode: 0o755 },
    );
  writeSs();
  // seen: seconds since the epoch of the last input, or null for no terminal.
  const processOf = (
    pid,
    { comm = "herdr", argv = ["herdr"], env = {}, seen = 1_000 } = {},
  ) => {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(path.join(dir, "fd"), { recursive: true });
    fs.writeFileSync(path.join(dir, "comm"), `${comm}\n`);
    fs.writeFileSync(path.join(dir, "cmdline"), `${argv.join("\0")}\0`);
    const environ = Object.entries(env).map(([k, v]) => `${k}=${v}\0`);
    fs.writeFileSync(path.join(dir, "environ"), environ.join(""));
    if (seen === null) {
      fs.symlinkSync("socket:[4242]", path.join(dir, "fd/0"));
    } else {
      const tty = path.join(ttys, String(pid));
      fs.writeFileSync(tty, "");
      fs.utimesSync(tty, seen, seen);
      fs.symlinkSync(tty, path.join(dir, "fd/0"));
    }
  };
  const servers = [];
  t.after(() => {
    for (const s of servers) s.close();
  });
  const socket = async (name) => {
    const sockPath = path.join(root, name);
    const server = net.createServer();
    servers.push(server);
    await new Promise((r) => server.listen(sockPath, r));
    return sockPath;
  };
  const run = (env = {}, args = []) => {
    const r = spawnSync("sh", [script, ...args], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HERDR_ENV: "1",
        HERDR_SOCKET_PATH: "",
        HC_TERMINAL_SOCKET: "",
        HC_TERMINAL_ID: "",
        HERDR_CLIENT_SSH_PROC: proc,
        HERDR_CLIENT_SSH_WIN_IDLE_MS: "",
        HERDR_CLIENT_SSH_WIN_IDLE_CMD: "",
        ...env,
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  return {
    root,
    proc,
    processOf,
    socket,
    run,
    ss: (text) => {
      ssOutput = text;
      writeSs();
    },
  };
}

test("outside a Herdr pane it exits 1 without output", (t) => {
  const f = fixture(t);
  f.processOf(10, { env: { SSH_CONNECTION: REMOTE } });
  assert.deepEqual(f.run({ HERDR_ENV: "" }), { status: 1, out: "", err: "" });
});

test("no client found exits 1", (t) => {
  const f = fixture(t);
  f.processOf(10, { comm: "bash" });
  assert.equal(f.run().status, 1);
});

test("one local client prints an empty line", (t) => {
  const f = fixture(t);
  f.processOf(10);
  assert.deepEqual(f.run(), { status: 0, out: "\n", err: "" });
});

test("one client over SSH prints its SSH_CONNECTION", (t) => {
  const f = fixture(t);
  f.processOf(10, { env: { SSH_CONNECTION: REMOTE } });
  assert.deepEqual(f.run(), { status: 0, out: `${REMOTE}\n`, err: "" });
});

test("the server, herdr inside a pane and other programs are not clients", (t) => {
  const f = fixture(t);
  // The server keeps the SSH_CONNECTION it was started with.
  f.processOf(10, {
    argv: ["herdr", "server"],
    env: { SSH_CONNECTION: REMOTE },
    seen: 9_000,
  });
  f.processOf(11, {
    argv: ["herdr", "pane", "list"],
    env: { HERDR_ENV: "1", SSH_CONNECTION: REMOTE },
    seen: 9_000,
  });
  f.processOf(12, {
    comm: "sshd",
    env: { SSH_CONNECTION: REMOTE },
    seen: 9_000,
  });
  f.processOf(13, { seen: 1_000 });
  assert.equal(f.run().out, "\n");
});

test("with two clients the one with the latest input wins", (t) => {
  const local = fixture(t);
  local.processOf(10, { seen: 2_000 });
  local.processOf(11, { env: { SSH_CONNECTION: REMOTE }, seen: 1_000 });
  assert.equal(local.run().out, "\n");

  const remote = fixture(t);
  remote.processOf(10, { seen: 1_000 });
  remote.processOf(11, { env: { SSH_CONNECTION: REMOTE }, seen: 2_000 });
  assert.equal(remote.run().out, `${REMOTE}\n`);
});

test("clients that cannot be told apart choose SSH", async (t) => {
  await t.test("the same input time", (t) => {
    const f = fixture(t);
    f.processOf(10, { seen: 2_000 });
    f.processOf(11, { env: { SSH_CONNECTION: REMOTE }, seen: 2_000 });
    assert.equal(f.run().out, `${REMOTE}\n`);
  });
  await t.test("a client without a terminal (herdr --remote)", (t) => {
    const f = fixture(t);
    f.processOf(10, { seen: 9_000 });
    f.processOf(11, {
      argv: ["herdr", "remote-client-bridge"],
      env: { SSH_CONNECTION: REMOTE },
      seen: null,
    });
    assert.equal(f.run().out, `${REMOTE}\n`);
  });
});

test("clients that agree need no input time", (t) => {
  const f = fixture(t);
  f.processOf(10, { env: { SSH_CONNECTION: REMOTE }, seen: null });
  f.processOf(11, { env: { SSH_CONNECTION: REMOTE }, seen: 5_000 });
  assert.equal(f.run().out, `${REMOTE}\n`);
});

test("ss limits the clients to those of this pane's session", (t) => {
  const f = fixture(t);
  // 10 is attached to this session; 11, the more recent, to another one.
  f.processOf(10, { env: { SSH_CONNECTION: REMOTE }, seen: 1_000 });
  f.processOf(11, { env: { SSH_CONNECTION: OTHER }, seen: 9_000 });
  f.processOf(20, { argv: ["herdr", "server"] });
  f.ss(
    [
      'u_str LISTEN 0 128 /h/herdr-client.sock 100 * 0 users:(("herdr",pid=20,fd=3))',
      'u_str ESTAB 0 0 /h/herdr-client.sock 101 * 201 users:(("herdr",pid=20,fd=7))',
      'u_str ESTAB 0 0 * 201 * 101 users:(("herdr",pid=10,fd=5))',
      'u_str ESTAB 0 0 /other/herdr-client.sock 102 * 202 users:(("herdr",pid=21,fd=7))',
      'u_str ESTAB 0 0 * 202 * 102 users:(("herdr",pid=11,fd=5))',
    ].join("\n"),
  );
  assert.equal(
    f.run({ HERDR_SOCKET_PATH: "/h/herdr.sock" }).out,
    `${REMOTE}\n`,
  );
  // Without HERDR_SOCKET_PATH ss is not used, so every client counts.
  assert.equal(f.run().out, `${OTHER}\n`);
});

test("when ss finds no client, every herdr client counts", (t) => {
  const f = fixture(t);
  f.processOf(10, { env: { SSH_CONNECTION: REMOTE } });
  f.ss(
    'u_str LISTEN 0 128 /h/herdr-client.sock 100 * 0 users:(("herdr",pid=20,fd=3))',
  );
  assert.equal(
    f.run({ HERDR_SOCKET_PATH: "/h/herdr.sock" }).out,
    `${REMOTE}\n`,
  );
});

test("invalid arguments exit 2", (t) => {
  const f = fixture(t);
  assert.equal(f.run({}, ["--bogus"]).status, 2);
  assert.equal(f.run({}, ["--interop", "extra"]).status, 2);
});

test("herdr-core mode finds connect, attach, and bare hc clients", (t) => {
  const f = fixture(t);
  // Excluded: serve, hold, ls, events, and a command running inside a pane.
  f.processOf(10, {
    comm: "herdr-core",
    argv: ["/usr/local/bin/herdr-core", "serve"],
    env: { SSH_CONNECTION: OTHER },
    seen: 9_000,
  });
  f.processOf(11, {
    comm: "herdr-core",
    argv: ["/usr/local/bin/herdr-core", "hold"],
    env: { SSH_CONNECTION: OTHER },
    seen: 9_000,
  });
  f.processOf(12, {
    comm: "herdr-core",
    argv: ["herdr-core", "ls"],
    env: { SSH_CONNECTION: OTHER },
    seen: 9_000,
  });
  f.processOf(13, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { HC_TERMINAL_ID: "t1x", SSH_CONNECTION: OTHER },
    seen: 9_000,
  });
  f.processOf(14, {
    comm: "hc",
    argv: ["hc", "--json"],
    seen: 1_000,
  });
  f.processOf(15, {
    comm: "herdr-core",
    argv: ["herdr-core", "attach", "t1x"],
    env: { SSH_CONNECTION: REMOTE },
    seen: 2_000,
  });
  assert.deepEqual(f.run({ HERDR_ENV: "", HC_TERMINAL_ID: "t1w" }), {
    status: 0,
    out: `${REMOTE}\n`,
    err: "",
  });
  assert.deepEqual(
    f.run({ HERDR_ENV: "", HC_TERMINAL_SOCKET: "/run/hc/default.sock" }),
    { status: 0, out: `${REMOTE}\n`, err: "" },
  );
});

test("herdr-core ss matches HC_TERMINAL_SOCKET directly and filters non-clients", (t) => {
  const f = fixture(t);
  f.processOf(10, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { SSH_CONNECTION: REMOTE },
    seen: null,
  });
  f.processOf(11, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { SSH_CONNECTION: OTHER },
    seen: null,
  });
  f.processOf(20, {
    comm: "herdr-core",
    argv: ["herdr-core", "serve"],
  });
  f.processOf(21, {
    comm: "herdr-core",
    argv: ["herdr-core", "ls"],
    env: { SSH_CONNECTION: OTHER },
    seen: null,
  });
  f.ss(
    [
      'u_str ESTAB 0 0 /run/hc/default.sock 101 * 201 users:(("herdr-core",pid=20,fd=5))',
      'u_str ESTAB 0 0 * 201 * 101 users:(("herdr-core",pid=10,fd=3))',
      'u_str ESTAB 0 0 /run/hc/default.sock 102 * 202 users:(("herdr-core",pid=20,fd=6))',
      'u_str ESTAB 0 0 * 202 * 102 users:(("herdr-core",pid=21,fd=3))',
      'u_str ESTAB 0 0 /run/hc/other.sock 103 * 203 users:(("herdr-core",pid=29,fd=5))',
      'u_str ESTAB 0 0 * 203 * 103 users:(("herdr-core",pid=11,fd=3))',
    ].join("\n"),
  );
  assert.equal(
    f.run({
      HERDR_ENV: "",
      HC_TERMINAL_SOCKET: "/run/hc/default.sock",
      HC_TERMINAL_ID: "t1x",
    }).out,
    `${REMOTE}\n`,
  );
});

test("two pipe connect clients disambiguate using Windows idle time", async (t) => {
  const f = fixture(t);
  const localSock = await f.socket("100_interop");
  const remoteSock = await f.socket("200_interop");
  f.processOf(100, { comm: "Relay", argv: ["/init"] });
  f.processOf(200, { comm: "Relay", argv: ["/init"] });
  f.processOf(10, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { WSL_INTEROP: localSock },
    seen: null,
  });
  f.processOf(11, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { SSH_CONNECTION: REMOTE, WSL_INTEROP: remoteSock },
    seen: null,
  });
  const base = { HERDR_ENV: "", HC_TERMINAL_ID: "t1x" };

  assert.equal(
    f.run({ ...base, HERDR_CLIENT_SSH_WIN_IDLE_MS: "500" }).out,
    "\n",
  );
  assert.equal(
    f.run({ ...base, HERDR_CLIENT_SSH_WIN_IDLE_MS: "60000" }).out,
    `${REMOTE}\n`,
  );
  assert.equal(
    f.run({ ...base, HERDR_CLIENT_SSH_WIN_IDLE_MS: "locked" }).out,
    `${REMOTE}\n`,
  );

  // Command probe receives the local client's WSL_INTEROP.
  const out = path.join(f.root, "seen-interop");
  assert.equal(
    f.run({
      ...base,
      HERDR_CLIENT_SSH_WIN_IDLE_CMD: `printf '%s\n' "$WSL_INTEROP" > "${out}"; echo 1200`,
    }).out,
    "\n",
  );
  assert.equal(fs.readFileSync(out, "utf8"), `${localSock}\n`);
});

test("local pipe client vs remote tty client compares against win_seen", async (t) => {
  const f = fixture(t);
  const localSock = await f.socket("100_interop");
  f.processOf(100, { comm: "Relay", argv: ["/init"] });
  f.processOf(10, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { WSL_INTEROP: localSock },
    seen: null,
  });
  f.processOf(11, {
    comm: "herdr-core",
    argv: ["herdr-core", "attach"],
    env: { SSH_CONNECTION: REMOTE },
    seen: 2_000,
  });
  const base = {
    HERDR_ENV: "",
    HC_TERMINAL_ID: "t1x",
    HERDR_CLIENT_SSH_NOW: "2010",
  };
  // win_seen = 2010 - 5 = 2005 > 2000 -> local wins
  assert.equal(
    f.run({ ...base, HERDR_CLIENT_SSH_WIN_IDLE_MS: "5000" }).out,
    "\n",
  );
  // win_seen = 2010 - 10 = 2000 == 2000 -> tie goes to remote
  assert.equal(
    f.run({ ...base, HERDR_CLIENT_SSH_WIN_IDLE_MS: "10000" }).out,
    `${REMOTE}\n`,
  );
  // win_seen = 2010 - 20 = 1990 < 2000 -> remote wins
  assert.equal(
    f.run({ ...base, HERDR_CLIENT_SSH_WIN_IDLE_MS: "20000" }).out,
    `${REMOTE}\n`,
  );
});

test("--interop returns newest live WSL_INTEROP of a local client", async (t) => {
  const f = fixture(t);
  const olderSock = await f.socket("100_interop");
  const newerSock = await f.socket("101_interop");
  const deadSock = await f.socket("999_interop"); // no /proc/999
  const remoteSock = await f.socket("102_interop");
  fs.utimesSync(olderSock, 1_000, 1_000);
  fs.utimesSync(newerSock, 2_000, 2_000);
  fs.utimesSync(remoteSock, 3_000, 3_000);
  f.processOf(100, { comm: "Relay", argv: ["/init"] });
  f.processOf(101, { comm: "Relay", argv: ["/init"] });
  f.processOf(102, { comm: "Relay", argv: ["/init"] });
  f.processOf(10, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { WSL_INTEROP: olderSock },
    seen: null,
  });
  f.processOf(11, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { WSL_INTEROP: newerSock },
    seen: null,
  });
  f.processOf(12, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { WSL_INTEROP: deadSock },
    seen: null,
  });
  f.processOf(13, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { SSH_CONNECTION: REMOTE, WSL_INTEROP: remoteSock },
    seen: null,
  });

  assert.deepEqual(
    f.run({ HERDR_ENV: "", HC_TERMINAL_ID: "t1x" }, ["--interop"]),
    { status: 0, out: `${newerSock}\n`, err: "" },
  );

  // When only remote or dead interop sockets exist, --interop exits 1.
  const f2 = fixture(t);
  f2.processOf(12, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { WSL_INTEROP: deadSock },
    seen: null,
  });
  f2.processOf(13, {
    comm: "herdr-core",
    argv: ["herdr-core", "connect"],
    env: { SSH_CONNECTION: REMOTE, WSL_INTEROP: remoteSock },
    seen: null,
  });
  assert.equal(
    f2.run({ HERDR_ENV: "", HC_TERMINAL_ID: "t1x" }, ["--interop"]).status,
    1,
  );
});
