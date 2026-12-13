import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
  chmodSync,
  copyFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { linuxShare } from "./lib/ssh-route-seam.mjs";

const sshRoute = resolve("home/dot_local/bin/executable_git-ssh-route");
const signRoute = resolve("home/dot_local/bin/executable_git-sign-route");
// The Linux copy: these tests pin the Linux behavior on any host OS.
const routeLib = join(linuxShare(), "lib/route.sh");

const SIGN_DENIED = "no forwarded agent holds the signing key";

// A short root under /tmp: unix socket paths are limited to about 100 bytes.
function fixture(t) {
  const root = mkdtempSync("/tmp/sr-");
  const agents = [];
  t.after(() => {
    for (const pid of agents) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  const f = {
    root,
    home: join(root, "h"),
    xdg: join(root, "x"),
    bin: join(root, "b"),
    log: join(root, "l"),
  };
  for (const dir of [f.home, f.xdg, f.bin, f.log, join(f.home, ".ssh")]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(join(f.xdg, "ssh-route"), { mode: 0o700 });
  // git-ssh-route reads route.sh from HOME only (no SSH_ROUTE_LIB).
  f.homeRouteLib = join(f.home, ".local/share/ssh-route/lib/route.sh");
  mkdirSync(join(f.home, ".local/share/ssh-route/lib"), { recursive: true });
  copyFileSync(routeLib, f.homeRouteLib);
  f.fixedSock = join(f.xdg, "ssh-route", "agent.sock");

  // Fakes record what they received: args NUL-separated, plus the agent socket.
  const fake = (name, exitCode = "${FAKE_EXIT:-0}") => {
    const path = join(f.bin, name);
    writeFileSync(
      path,
      `#!/bin/bash
printf '%s\\0' "$@" > "$FAKE_LOG/${name}.args"
printf '%s' "\${SSH_AUTH_SOCK-<unset>}" > "$FAKE_LOG/${name}.sock"
[ -n "\${FAKE_STDIN:-}" ] && cat > "$FAKE_LOG/${name}.stdin"
[ -n "\${FAKE_KILL:-}" ] && kill -$FAKE_KILL $$
exit ${exitCode}
`,
    );
    chmodSync(path, 0o755);
  };
  fake("ssh");
  fake("ssh-keygen");
  fake("op-ssh-sign-wsl.exe");

  f.startAgent = (sock) => {
    const r = spawnSync("/usr/bin/ssh-agent", ["-a", sock], {
      encoding: "utf8",
    });
    const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(r.stdout)?.[1]);
    assert.ok(pid, `ssh-agent failed: ${r.stderr}`);
    agents.push(pid);
    return sock;
  };
  f.genKey = (name) => {
    const path = join(root, name);
    const r = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return path;
  };
  f.addKey = (sock, key) => {
    const r = spawnSync("/usr/bin/ssh-add", [key], {
      env: { SSH_AUTH_SOCK: sock },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
  };
  f.run = (script, args, extraEnv = {}, opts = {}) => {
    const env = {
      HOME: f.home,
      XDG_RUNTIME_DIR: f.xdg,
      PATH: `${f.bin}:/usr/bin:/bin`,
      FAKE_LOG: f.log,
      // git-sign-route can still be pointed at another route.sh; git-ssh-route
      // reads it from HOME only.
      ...(script === signRoute ? { SSH_ROUTE_LIB: routeLib } : {}),
      ...extraEnv,
    };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const start = performance.now();
    const r = spawnSync(script, args, {
      env,
      encoding: "utf8",
      timeout: 5000,
      ...opts,
    });
    r.ms = performance.now() - start;
    return r;
  };
  f.logOf = (name) =>
    existsSync(join(f.log, name))
      ? readFileSync(join(f.log, name), "utf8")
      : null;
  f.argsOf = (name) =>
    f.logOf(`${name}.args`)?.split("\0").slice(0, -1) ?? null;
  return f;
}

// ---- git-ssh-route (authentication) ----

test("auth: without SSH_CONNECTION, arguments reach ssh unchanged, agent is the fixed socket, exit code is ssh's", (t) => {
  const f = fixture(t);
  f.startAgent(f.fixedSock);
  f.addKey(f.fixedSock, f.genKey("k1"));
  const other = f.startAgent(join(f.root, "o.sock"));
  const r = f.run(sshRoute, ["-o", "BatchMode=yes", "host", "a b\nc"], {
    SSH_AUTH_SOCK: other,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.argsOf("ssh"), ["-o", "BatchMode=yes", "host", "a b\nc"]);
  assert.equal(f.logOf("ssh.sock"), f.fixedSock);
  assert.equal(r.stderr, "");
});

test("auth: 255 with an empty fixed agent adds the unlock hint", (t) => {
  const f = fixture(t);
  f.startAgent(f.fixedSock);
  const r = f.run(sshRoute, ["host"], { FAKE_EXIT: "255" });
  assert.equal(r.status, 255);
  assert.match(r.stderr, /no key in the agent; run: keys ssh unlock/);
  assert.match(r.stderr, /keys ssh wait/);
});

test("auth: 255 with no fixed agent says it is not running", (t) => {
  const f = fixture(t);
  const r = f.run(sshRoute, ["host"], { FAKE_EXIT: "255" });
  assert.equal(r.status, 255);
  assert.match(r.stderr, /not running/);
  assert.match(
    r.stderr,
    /systemctl --user start ssh-route-agent, then: keys ssh unlock/,
  );
});

test("auth: 255 with a key in the agent adds no hint", (t) => {
  const f = fixture(t);
  f.startAgent(f.fixedSock);
  f.addKey(f.fixedSock, f.genKey("k1"));
  const r = f.run(sshRoute, ["host"], { FAKE_EXIT: "255" });
  assert.equal(r.status, 255);
  assert.equal(r.stderr, "");
});

test("auth: exit 1 passes through without touching ssh-add", (t) => {
  const f = fixture(t);
  f.startAgent(f.fixedSock);
  // A fake ssh-add that leaves a marker proves it is not called.
  const marker = join(f.log, "ssh-add.called");
  writeFileSync(
    join(f.bin, "ssh-add"),
    `#!/bin/bash\ntouch ${marker}\nexit 1\n`,
  );
  chmodSync(join(f.bin, "ssh-add"), 0o755);
  const r = f.run(sshRoute, ["host"], { FAKE_EXIT: "1" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "");
  assert.equal(existsSync(marker), false);
});

test("auth: no key but ssh succeeds (on-disk key) adds no hint", (t) => {
  const f = fixture(t);
  f.startAgent(f.fixedSock);
  const r = f.run(sshRoute, ["host"]);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, "");
});

test("auth: XDG_RUNTIME_DIR unset gives 'not running' and no agent for ssh", (t) => {
  const f = fixture(t);
  const other = f.startAgent(join(f.root, "o.sock"));
  const r = f.run(sshRoute, ["host"], {
    FAKE_EXIT: "255",
    XDG_RUNTIME_DIR: undefined,
    SSH_AUTH_SOCK: other,
  });
  assert.equal(r.status, 255);
  assert.match(r.stderr, /not running/);
  assert.equal(f.logOf("ssh.sock"), "<unset>");
});

test("auth: stdin is passed through to ssh", (t) => {
  const f = fixture(t);
  const r = f.run(
    sshRoute,
    ["host"],
    { FAKE_STDIN: "1" },
    { input: "payload\n" },
  );
  assert.equal(r.status, 0);
  assert.equal(f.logOf("ssh.stdin"), "payload\n");
});

test("auth: a signal that ends ssh ends the wrapper with the same signal", (t) => {
  const f = fixture(t);
  const r = f.run(sshRoute, ["host"], { FAKE_KILL: "TERM" });
  assert.equal(r.signal, "SIGTERM");
});

// ---- git-sign-route (signing) ----

const signArgs = (key) => ["-Y", "sign", "-n", "git", "-f", key, "buf"];

// ---- git-ssh-route over SSH: a forwarded agent that holds a listed key ----

const OVER_SSH = { SSH_CONNECTION: "1 2 3 4" };

// Writes the key list at its default place under the isolated HOME.
function writeKeyList(f, text) {
  mkdirSync(join(f.home, ".config", "ssh-route"), { recursive: true });
  writeFileSync(join(f.home, ".config", "ssh-route", "keys"), text);
}
function pubOf(path) {
  return readFileSync(`${path}.pub`, "utf8");
}

test("auth over SSH: a forwarded agent holding a listed key is used as it is", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  writeKeyList(f, `# keys\n\n${pubOf(key)}`);
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, key);
  const r = f.run(sshRoute, ["host"], { ...OVER_SSH, SSH_AUTH_SOCK: fwd });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.logOf("ssh.sock"), fwd);
});

test("auth over SSH: 255 with the forwarded agent adds no hint", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  writeKeyList(f, pubOf(key));
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, key);
  const r = f.run(sshRoute, ["host"], {
    ...OVER_SSH,
    SSH_AUTH_SOCK: fwd,
    FAKE_EXIT: "255",
  });
  assert.equal(r.status, 255);
  assert.equal(r.stderr, "");
  assert.equal(f.logOf("ssh.sock"), fwd);
});

test("auth over SSH: a forwarded agent with only unlisted keys falls back to the fixed socket", (t) => {
  const f = fixture(t);
  const listed = f.genKey("listed");
  const other = f.genKey("other");
  writeKeyList(f, pubOf(listed));
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, other);
  const r = f.run(sshRoute, ["host"], { ...OVER_SSH, SSH_AUTH_SOCK: fwd });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.logOf("ssh.sock"), f.fixedSock);
});

test("auth over SSH: the Windows bridge never counts as a forwarded agent", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  writeKeyList(f, pubOf(key));
  const bridge = f.startAgent(join(f.root, "br.sock"));
  f.addKey(bridge, key);
  const r = f.run(sshRoute, ["host"], {
    ...OVER_SSH,
    SSH_AUTH_SOCK: bridge,
    SHELL_SSH_AGENT_BRIDGE: bridge,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.logOf("ssh.sock"), f.fixedSock);
});

test("auth over SSH: a symlink to the fixed socket never counts as a forwarded agent", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  writeKeyList(f, pubOf(key));
  f.startAgent(f.fixedSock);
  f.addKey(f.fixedSock, key);
  const link = join(f.root, "link.sock");
  symlinkSync(f.fixedSock, link);
  const r = f.run(sshRoute, ["host"], { ...OVER_SSH, SSH_AUTH_SOCK: link });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.logOf("ssh.sock"), f.fixedSock);
});

test("auth over SSH: a missing, comment-only or malformed key list falls back to the fixed socket", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, key);
  for (const text of [null, "# only a comment\n\n", "garbage\nssh-ed25519\n"]) {
    if (text !== null) writeKeyList(f, text);
    const r = f.run(sshRoute, ["host"], { ...OVER_SSH, SSH_AUTH_SOCK: fwd });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.equal(f.logOf("ssh.sock"), f.fixedSock);
  }
});

test("auth: without SSH_CONNECTION a caller's agent holding a listed key is not used and ssh-add -L is not run", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  writeKeyList(f, pubOf(key));
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, key);
  // ssh-add -l (fixed socket check on 255) is not reached with exit 0.
  writeFileSync(
    join(f.bin, "ssh-add"),
    '#!/bin/bash\nprintf x >> "$FAKE_LOG/ssh-add.calls"\nexit 1\n',
  );
  chmodSync(join(f.bin, "ssh-add"), 0o755);
  const r = f.run(sshRoute, ["host"], { SSH_AUTH_SOCK: fwd });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.logOf("ssh.sock"), f.fixedSock);
  assert.equal(f.logOf("ssh-add.calls"), null);
});

test("auth over SSH: an unresponsive SSH_AUTH_SOCK falls back to the fixed socket in time", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  writeKeyList(f, pubOf(key));
  const hung = join(f.root, "hung.sock");
  const srv = spawn(
    "/usr/bin/python3",
    [
      "-c",
      "import socket,sys,time;s=socket.socket(socket.AF_UNIX);s.bind(sys.argv[1]);s.listen(5);time.sleep(30)",
      hung,
    ],
    { stdio: "ignore" },
  );
  t.after(() => srv.kill());
  for (let i = 0; i < 100 && !existsSync(hung); i++) {
    spawnSync("sleep", ["0.02"]);
  }
  const r = f.run(sshRoute, ["host"], {
    ...OVER_SSH,
    SSH_AUTH_SOCK: hung,
    SSH_ROUTE_AGENT_TIMEOUT: "1",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.logOf("ssh.sock"), f.fixedSock);
  assert.ok(r.ms < 3000, `took ${r.ms} ms`);
});

test("sign: no SSH_CONNECTION goes to op-ssh-sign-wsl.exe with the same arguments", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const r = f.run(signRoute, signArgs(`${key}.pub`));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.argsOf("op-ssh-sign-wsl.exe"), signArgs(`${key}.pub`));
  assert.equal(f.argsOf("ssh-keygen"), null);
});

test("sign: over SSH, a forwarded agent holding the key signs with the caller's agent", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, key);
  const r = f.run(signRoute, signArgs(`${key}.pub`), {
    SSH_CONNECTION: "1 2 3 4",
    SSH_AUTH_SOCK: fwd,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.argsOf("ssh-keygen"), signArgs(`${key}.pub`));
  assert.equal(f.logOf("ssh-keygen.sock"), fwd);
  assert.equal(f.argsOf("op-ssh-sign-wsl.exe"), null);
});

function assertDenied(f, r) {
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(SIGN_DENIED), r.stderr);
  assert.equal(f.argsOf("ssh-keygen"), null);
  assert.equal(f.argsOf("op-ssh-sign-wsl.exe"), null);
}

test("sign: over SSH, an agent holding only another key is refused", (t) => {
  const f = fixture(t);
  const want = f.genKey("want");
  const other = f.genKey("other");
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, other);
  assertDenied(
    f,
    f.run(signRoute, signArgs(`${want}.pub`), {
      SSH_CONNECTION: "1 2 3 4",
      SSH_AUTH_SOCK: fwd,
    }),
  );
});

test("sign: over SSH, the fixed socket is never used for signing", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  f.startAgent(f.fixedSock);
  f.addKey(f.fixedSock, key);
  assertDenied(
    f,
    f.run(signRoute, signArgs(`${key}.pub`), {
      SSH_CONNECTION: "1 2 3 4",
      SSH_AUTH_SOCK: f.fixedSock,
    }),
  );
});

test("sign: over SSH, a symlink to the fixed socket is refused", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  f.startAgent(f.fixedSock);
  f.addKey(f.fixedSock, key);
  const link = join(f.root, "link.sock");
  symlinkSync(f.fixedSock, link);
  assertDenied(
    f,
    f.run(signRoute, signArgs(`${key}.pub`), {
      SSH_CONNECTION: "1 2 3 4",
      SSH_AUTH_SOCK: link,
    }),
  );
});

test("sign: over SSH, the Windows bridge socket is refused", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const bridge = f.startAgent(join(f.root, "br.sock"));
  f.addKey(bridge, key);
  assertDenied(
    f,
    f.run(signRoute, signArgs(`${key}.pub`), {
      SSH_CONNECTION: "1 2 3 4",
      SSH_AUTH_SOCK: bridge,
      SHELL_SSH_AGENT_BRIDGE: bridge,
    }),
  );
});

test("sign: over SSH, the wsl2-ssh-agent default socket is refused", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const wsl = f.startAgent(join(f.home, ".ssh", "wsl2-ssh-agent.sock"));
  f.addKey(wsl, key);
  assertDenied(
    f,
    f.run(signRoute, signArgs(`${key}.pub`), {
      SSH_CONNECTION: "1 2 3 4",
      SSH_AUTH_SOCK: wsl,
    }),
  );
});

test("sign: over SSH, unset or missing SSH_AUTH_SOCK is refused", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const base = { SSH_CONNECTION: "1 2 3 4" };
  assertDenied(f, f.run(signRoute, signArgs(`${key}.pub`), base));
  assertDenied(
    f,
    f.run(signRoute, signArgs(`${key}.pub`), {
      ...base,
      SSH_AUTH_SOCK: join(f.root, "none.sock"),
    }),
  );
});

test("sign: -Y verify is plain ssh-keygen even with no agent", (t) => {
  const f = fixture(t);
  const args = [
    "-Y",
    "verify",
    "-f",
    "signers",
    "-I",
    "me",
    "-n",
    "git",
    "-s",
    "sig",
  ];
  const r = f.run(signRoute, args, { SSH_CONNECTION: "1 2 3 4" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.argsOf("ssh-keygen"), args);
});

test("sign: a dead socket file is refused", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const stale = join(f.root, "stale.sock");
  const r0 = spawnSync("/usr/bin/python3", [
    "-c",
    `import socket,sys;s=socket.socket(socket.AF_UNIX);s.bind(sys.argv[1])`,
    stale,
  ]);
  assert.equal(r0.status, 0);
  const r = f.run(signRoute, signArgs(`${key}.pub`), {
    SSH_CONNECTION: "1 2 3 4",
    SSH_AUTH_SOCK: stale,
  });
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes(SIGN_DENIED));
});

// ---- shared ----

test("both scripts fail loudly when route.sh cannot be read", (t) => {
  const f = fixture(t);
  const missing = join(f.root, "no-such-route.sh");
  // git-sign-route can still be pointed elsewhere; git-ssh-route reads HOME only.
  const sign = f.run(signRoute, ["x"], { SSH_ROUTE_LIB: missing });
  assert.equal(sign.status, 1);
  assert.ok(
    sign.stderr.includes(
      `ssh-route: cannot read ${missing}; run chezmoi apply`,
    ),
    sign.stderr,
  );
  rmSync(f.homeRouteLib);
  const ssh = f.run(sshRoute, ["x"]);
  assert.equal(ssh.status, 1);
  assert.ok(
    ssh.stderr.includes(
      `ssh-route: cannot read ${f.homeRouteLib}; run chezmoi apply`,
    ),
    ssh.stderr,
  );
});

test("end to end: git commit -S through git-sign-route verifies", (t) => {
  const f = fixture(t);
  const key = f.genKey("k1");
  const fwd = f.startAgent(join(f.root, "f.sock"));
  f.addKey(fwd, key);
  const pub = readFileSync(`${key}.pub`, "utf8").trim();
  const signers = join(f.root, "signers");
  writeFileSync(signers, `me@example.com namespaces="git" ${pub}\n`);
  const repo = join(f.root, "repo");
  mkdirSync(repo);
  // No fake ssh-keygen in this PATH: the real one signs and verifies.
  const realBin = join(f.root, "rb");
  mkdirSync(realBin);
  const env = {
    HOME: f.home,
    PATH: `${realBin}:/usr/bin:/bin`,
    XDG_RUNTIME_DIR: f.xdg,
    SSH_ROUTE_LIB: routeLib,
    SSH_CONNECTION: "1 2 3 4",
    SSH_AUTH_SOCK: fwd,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "me",
    GIT_AUTHOR_EMAIL: "me@example.com",
    GIT_COMMITTER_NAME: "me",
    GIT_COMMITTER_EMAIL: "me@example.com",
  };
  const git = (...args) =>
    spawnSync(
      "git",
      [
        "-c",
        "gpg.format=ssh",
        "-c",
        `gpg.ssh.program=${signRoute}`,
        "-c",
        `user.signingkey=${key}.pub`,
        "-c",
        `gpg.ssh.allowedSignersFile=${signers}`,
        ...args,
      ],
      { cwd: repo, env, encoding: "utf8", timeout: 5000 },
    );
  assert.equal(git("init", "-q").status, 0);
  const commit = git("commit", "-q", "-S", "--allow-empty", "-m", "x");
  assert.equal(commit.status, 0, commit.stderr);
  const verify = git("verify-commit", "HEAD");
  assert.equal(verify.status, 0, verify.stderr);
});
