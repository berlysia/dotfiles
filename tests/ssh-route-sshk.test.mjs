// Runs ~/.local/share/ssh-route/keys-ssh.sh (`bash <source>`; the source has no exec bit) as a
// process, against a fake op and op.exe (shell scripts that log what they were
// called with), a logging ssh-add wrapper around the real one, and a real
// ssh-agent on a short socket path. HOME, XDG and PATH are isolated. `script`
// gives the child a terminal; `setsid` takes it away.
import { terminal } from "./terminal-fixture.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { linuxShare } from "./lib/ssh-route-seam.mjs";

// The Linux copy of the ssh-route sources: these tests pin the Linux behavior
// whatever the host OS is (see tests/lib/ssh-route-seam.mjs).
const linuxRoute = linuxShare();
const { agentEnv, parseWaitArgs, probeAgent, waitForKey } = await import(
  pathToFileURL(path.join(linuxRoute, "sshk.ts")).href
);

const repo = path.join(import.meta.dirname, "..");
const entry = path.join(linuxRoute, "keys-ssh.sh");
const gitSshRoute = path.join(
  repo,
  "home/dot_local/bin/executable_git-ssh-route",
);
const shareSrc = path.join(repo, "home/dot_local/share");
const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
const realBun = which("bun");
const hasTools = Boolean(
  realBun &&
  which("script") &&
  which("perl") &&
  fs.existsSync("/usr/bin/ssh-agent") &&
  fs.existsSync("/usr/bin/ssh-add") &&
  fs.existsSync("/usr/bin/ssh-keygen"),
);
const opts = { skip: !hasTools && "needs bun, script, perl and OpenSSH" };

const FAKE_OP = `#!/bin/bash
name=\${0##*/}
s=$FAKE_STATE
printf '%s %s\\n' "$name" "$*" >> "$s/calls"
case "$1" in
  --version)
    if [ "$name" = op.exe ]; then exit "\${FAKE_OPEXE_VERSION_EXIT:-0}"; fi
    exit "\${FAKE_OP_VERSION_EXIT:-0}" ;;
  whoami) exit 0 ;;
  account) echo '[{"url":"my.1password.com"}]'; exit 0 ;;
  item) env > "$s/env-list"; cat "$s/items.json"; exit 0 ;;
  read)
    ref=\${2#op://}
    rest=\${ref#*/}
    id=\${rest%%/*}
    field=\${rest#*/}
    case "$field" in
      public_key) cat "$s/pub-$id"; exit 0 ;;
      private_key*)
        env > "$s/env-private"
        if [ -n "\${FAKE_OP_HOLD:-}" ]; then
          : > "$s/held"
          while [ ! -f "$s/release" ]; do sleep 0.02; done
        fi
        [ -f "$s/priv-$id" ] || exit 1
        cat "$s/priv-$id"
        exit 0 ;;
    esac ;;
esac
exit 64
`;
const FAKE_SSH_ADD = `#!/bin/bash
s=$FAKE_STATE
printf '%s\\n' "$*" >> "$s/ssh-add.log"
{ echo "== $*"; env; } >> "$s/ssh-add.env"
if [ "$1" = -D ] && [ -n "\${FAKE_SSH_ADD_D_EXIT:-}" ]; then exit "$FAKE_SSH_ADD_D_EXIT"; fi
exec /usr/bin/ssh-add "$@"
`;
const FAKE_SSH = `#!/bin/bash
printf '%s' "\${SSH_AUTH_SOCK-<unset>}" > "$FAKE_STATE/ssh.sock"
exit "\${FAKE_SSH_EXIT:-0}"
`;

const q = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

test(
  "terminal relay exits after its parent is killed",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const child = spawn(...terminal("exec sleep 30"), {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    t.after(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    });
    child.stdin.end();
    let relay;
    const startDeadline = Date.now() + 3000;
    while (!relay && Date.now() < startDeadline) {
      const ps = spawnSync("ps", ["-axo", "ppid=,pid=,comm="], {
        encoding: "utf8",
      });
      assert.equal(ps.status, 0, ps.stderr);
      relay = ps.stdout
        .split("\n")
        .map((line) => line.trim().split(/\s+/, 3))
        .find(
          ([ppid, , command]) =>
            Number(ppid) === child.pid && /(?:^|\/)perl$/.test(command),
        )?.[1];
      if (!relay) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(relay, "relay child started");
    assert.ok(child.kill("SIGKILL"), "wrapper parent was killed");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const ps = spawnSync("ps", ["-p", relay, "-o", "pid="], {
        encoding: "utf8",
      });
      assert.ok(ps.status === 0 || ps.status === 1, ps.stderr);
      if (!ps.stdout.trim()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail("relay child survived its parent");
  },
);
const noTerminal = (args) => [
  "perl",
  [
    "-MPOSIX",
    "-e",
    "POSIX::setsid() >= 0 or die $!; exec @ARGV or die $!",
    "--",
    ...args,
  ],
];

// A short root under /tmp: unix socket paths are limited to about 100 bytes.
// Each test owns its directory and removes it in t.after, so tests can run
// concurrently.
function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/sk-"));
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
  const ctx = {
    root,
    home: path.join(root, "h"),
    xdg: path.join(root, "x"),
    bin: path.join(root, "b"),
    state: path.join(root, "s"),
    work: path.join(root, "w"),
  };
  ctx.fixedSock = path.join(ctx.xdg, "ssh-route", "agent.sock");
  for (const dir of [ctx.home, ctx.bin, ctx.state, ctx.work]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(ctx.xdg, "ssh-route"), {
    recursive: true,
    mode: 0o700,
  });
  fs.mkdirSync(path.join(ctx.home, ".local/share"), { recursive: true });
  fs.symlinkSync(linuxRoute, path.join(ctx.home, ".local/share/ssh-route"));
  fs.symlinkSync(
    path.join(shareSrc, "gh-auth"),
    path.join(ctx.home, ".local/share/gh-auth"),
  );
  fs.mkdirSync(path.join(ctx.home, ".config/gh-auth"), { recursive: true });
  fs.mkdirSync(path.join(ctx.home, ".config/ssh-route"), { recursive: true });
  ctx.setLifetime = (minutes) =>
    fs.writeFileSync(
      path.join(ctx.home, ".config/gh-auth/config.json"),
      JSON.stringify({
        agentLifetimeMinutes: minutes,
        onePassword: { vault: "v", orgOauthItem: "o", defaultPatItem: "p" },
        promptOnShellStart: false,
      }),
    );
  ctx.setLifetime(450);
  for (const [name, text] of [
    ["op", FAKE_OP],
    ["op.exe", FAKE_OP],
    ["ssh-add", FAKE_SSH_ADD],
    ["ssh", FAKE_SSH],
  ]) {
    fs.writeFileSync(path.join(ctx.bin, name), text, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(ctx.state, "calls"), "");
  fs.writeFileSync(path.join(ctx.state, "items.json"), "[]");

  ctx.env = {
    PATH: `${ctx.bin}:${path.dirname(realBun)}:/usr/bin:/bin`,
    HOME: ctx.home,
    XDG_RUNTIME_DIR: ctx.xdg,
    FAKE_STATE: ctx.state,
    GIT_CONFIG_NOSYSTEM: "1",
    SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22",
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
  ctx.genKey = (name) => {
    const file = path.join(root, name);
    const r = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", file],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    const pub = fs.readFileSync(`${file}.pub`, "utf8").trim();
    const [type, body] = pub.split(" ");
    const fp = spawnSync("/usr/bin/ssh-keygen", ["-lf", `${file}.pub`], {
      encoding: "utf8",
    }).stdout.split(" ")[1];
    return { file, pub, type, body, id: `${type} ${body}`, fp };
  };
  ctx.writeList = (...lines) =>
    fs.writeFileSync(
      path.join(ctx.home, ".config/ssh-route/keys"),
      `${lines.join("\n")}\n`,
    );
  let items = [];
  // The fake 1Password: an item with its public half, and the private key it
  // hands to `op read`. privateOf overrides which private key comes out.
  ctx.addItem = (
    id,
    key,
    { title = `Item ${id}`, privateOf = key, noPrivate = false } = {},
  ) => {
    items = [...items, { id, title, vault: { id: "vault1" } }];
    fs.writeFileSync(path.join(ctx.state, "items.json"), JSON.stringify(items));
    fs.writeFileSync(
      path.join(ctx.state, `pub-${id}`),
      `${key.type} ${key.body} op-comment\n`,
    );
    if (!noPrivate) {
      fs.copyFileSync(privateOf.file, path.join(ctx.state, `priv-${id}`));
    }
  };
  ctx.agentIds = (sock = ctx.fixedSock) => {
    const r = spawnSync("/usr/bin/ssh-add", ["-L"], {
      env: { SSH_AUTH_SOCK: sock },
      encoding: "utf8",
    });
    if (r.status === 1) return [];
    assert.equal(r.status, 0, r.stderr);
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ").slice(0, 2).join(" "));
  };
  ctx.addToAgent = (sock, key) => {
    const r = spawnSync("/usr/bin/ssh-add", ["-q", key.file], {
      env: { SSH_AUTH_SOCK: sock },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
  };
  ctx.read = (rel) => {
    const file = path.join(ctx.state, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  };
  ctx.calls = () => ctx.read("calls").split("\n").filter(Boolean);
  ctx.git = (text) => fs.writeFileSync(path.join(ctx.home, ".gitconfig"), text);
  // The smallest directory git takes for a repository, so no test starts git.
  ctx.repo = (config) => {
    fs.mkdirSync(path.join(ctx.work, ".git/objects"), { recursive: true });
    fs.mkdirSync(path.join(ctx.work, ".git/refs"), { recursive: true });
    fs.writeFileSync(
      path.join(ctx.work, ".git/HEAD"),
      "ref: refs/heads/main\n",
    );
    fs.writeFileSync(path.join(ctx.work, ".git/config"), config);
  };
  return ctx;
}

// Runs `keys ssh <sub>` and resolves { status, out, err } (stdout and stderr kept
// apart). With a terminal the output goes to files, since the pty merges both.
function start(
  ctx,
  sub,
  { tty = true, env = {}, cwd = ctx.work, extra = [] } = {},
) {
  const merged = { ...ctx.env, ...env };
  for (const k of Object.keys(merged))
    if (merged[k] === undefined) delete merged[k];
  const outFile = path.join(
    ctx.root,
    `out-${sub}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const errFile = `${outFile}.err`;
  const [cmd, args] = tty
    ? terminal(
        `cd ${q(cwd)} && exec bash ${q(entry)} ${sub} ${extra.map(q).join(" ")} >${q(outFile)} 2>${q(errFile)}`,
      )
    : noTerminal(["bash", entry, sub, ...extra]);
  const child = spawn(cmd, args, {
    env: merged,
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end();
  let pipeOut = "";
  let pipeErr = "";
  child.stdout.on("data", (c) => (pipeOut += c));
  child.stderr.on("data", (c) => (pipeErr += c));
  const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const done = new Promise((resolve) => {
    child.on("close", (status) => {
      clearTimeout(killer);
      const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
      resolve({
        status,
        out: tty ? read(outFile) : pipeOut,
        err: tty ? read(errFile) || pipeErr : pipeErr,
      });
    });
  });
  return { done, child, out: () => pipeOut };
}
const run = (ctx, sub, o) => start(ctx, sub, o).done;

async function untilExists(file) {
  for (let i = 0; i < 500; i++) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`${file} did not appear`);
}

// One listed key held by one fake 1Password item and an empty fixed agent.
function loaded(t, ctx = setup(t)) {
  ctx.startAgent(ctx.fixedSock);
  const key = ctx.genKey("k1");
  ctx.writeList(`${key.pub.split(" ").slice(0, 2).join(" ")} listed`);
  ctx.addItem("item1", key, { title: "Git key" });
  return { ctx, key };
}

const concurrency = { concurrency: 2 };

async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("condition not met");
}

describe("keys ssh unlock refusals", concurrency, () => {
  test(
    "without a terminal: exit 5 and 1Password is not opened",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      const r = await run(ctx, "unlock", { tty: false });
      assert.equal(r.status, 5, r.err);
      assert.match(r.err, /only a human/);
      assert.deepEqual(ctx.calls(), []);
      assert.deepEqual(ctx.agentIds(), []);
    },
  );

  test("an AI environment variable is not a human", opts, async (t) => {
    const { ctx } = loaded(t);
    const r = await run(ctx, "unlock", { env: { CLAUDECODE: "1" } });
    assert.equal(r.status, 5, r.err);
    assert.deepEqual(ctx.calls(), []);
  });

  test("XDG_RUNTIME_DIR unset: exit 2", opts, async (t) => {
    const { ctx } = loaded(t);
    const r = await run(ctx, "unlock", { env: { XDG_RUNTIME_DIR: undefined } });
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, /XDG_RUNTIME_DIR/);
  });

  test("no key list: exit 2 naming the file", opts, async (t) => {
    const ctx = setup(t);
    ctx.startAgent(ctx.fixedSock);
    const r = await run(ctx, "unlock");
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, /~\/\.config\/ssh-route\/keys/);
    assert.deepEqual(ctx.calls(), []);
  });

  test("a list line with an option in front: exit 2", opts, async (t) => {
    const { ctx, key } = loaded(t);
    ctx.writeList(`command="x" ${key.id}`);
    const r = await run(ctx, "unlock");
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, /line 1/);
    assert.deepEqual(ctx.calls(), []);
  });

  test(
    "a listed key that is not a real public key: exit 2",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      ctx.writeList("ssh-ed25519 AAAAnotakey");
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 2, r.err);
      assert.deepEqual(ctx.calls(), []);
    },
  );

  test("an unreadable gh-auth config: exit 2", opts, async (t) => {
    const { ctx } = loaded(t);
    fs.rmSync(path.join(ctx.home, ".config/gh-auth/config.json"));
    const r = await run(ctx, "unlock");
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, /config\.json/);
    assert.deepEqual(ctx.calls(), []);
  });

  test(
    "the fixed agent is not running: exit 4 before 1Password is asked",
    opts,
    async (t) => {
      const ctx = setup(t);
      const key = ctx.genKey("k1");
      ctx.writeList(key.id);
      ctx.addItem("item1", key);
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 4, r.err);
      assert.match(r.err, /not running/);
      assert.deepEqual(
        ctx.calls().filter((c) => !c.endsWith("--version")),
        [],
      );
    },
  );
});

describe("the signing key is never loaded", concurrency, () => {
  const refused = async (t, setConfig, pattern, setupKeys) => {
    const { ctx, key } = loaded(t);
    setConfig(ctx, key);
    const r = await run(ctx, "unlock");
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, pattern);
    assert.deepEqual(ctx.calls(), [], "1Password must not be called");
    assert.deepEqual(ctx.agentIds(), []);
  };

  test("the same key with another comment", opts, (t) =>
    refused(
      t,
      (ctx, key) =>
        ctx.git(`[user]\n\tsigningkey = "${key.id} other-comment"\n`),
      /must not be loaded/,
    ),
  );

  test("key:: plus the key", opts, (t) =>
    refused(
      t,
      (ctx, key) => ctx.git(`[user]\n\tsigningkey = "key::${key.id}"\n`),
      /must not be loaded/,
    ),
  );

  test("a path to the public key file (~/k.pub)", opts, (t) =>
    refused(
      t,
      (ctx, key) => {
        fs.writeFileSync(path.join(ctx.home, "k.pub"), `${key.pub}\n`);
        ctx.git(`[user]\n\tsigningkey = ~/k.pub\n`);
      },
      /must not be loaded/,
    ),
  );

  test("a path that does not exist", opts, (t) =>
    refused(
      t,
      (ctx) => ctx.git(`[user]\n\tsigningkey = ~/missing.pub\n`),
      /cannot read user\.signingkey/,
    ),
  );

  test("a value that is not a public key", opts, (t) =>
    refused(
      t,
      (ctx) => ctx.git(`[user]\n\tsigningkey = abc\n`),
      /cannot read user\.signingkey/,
    ),
  );

  test("gpg.ssh.defaultKeyCommand is set", opts, (t) =>
    refused(
      t,
      (ctx) => ctx.git(`[gpg "ssh"]\n\tdefaultKeyCommand = ssh-add -L\n`),
      /gpg\.ssh\.defaultKeyCommand is set; refusing to load keys/,
    ),
  );

  test(
    "the global key differs, the repository's key is the listed one",
    opts,
    (t) =>
      refused(
        t,
        (ctx, key) => {
          const other = ctx.genKey("global-key");
          ctx.git(`[user]\n\tsigningkey = "${other.id}"\n`);
          ctx.repo(`[user]\n\tsigningkey = "${key.id}"\n`);
        },
        /must not be loaded/,
      ),
  );

  test(
    "the listed key hidden behind the repository's key is found in the global config",
    opts,
    (t) =>
      refused(
        t,
        (ctx, key) => {
          const other = ctx.genKey("local-key");
          ctx.git(`[user]\n\tsigningkey = "${key.id}"\n`);
          ctx.repo(`[user]\n\tsigningkey = "${other.id}"\n`);
        },
        /must not be loaded/,
      ),
  );

  test("a key set through includeIf", opts, (t) =>
    refused(
      t,
      (ctx, key) => {
        const included = path.join(ctx.root, "inc.gitconfig");
        fs.writeFileSync(included, `[user]\n\tsigningkey = "${key.id}"\n`);
        ctx.git(`[includeIf "gitdir:${ctx.work}/"]\n\tpath = ${included}\n`);
        ctx.repo("");
      },
      /must not be loaded/,
    ),
  );
});

describe("keys ssh unlock loads the listed keys", concurrency, () => {
  test(
    "one key over SSH: loaded, shown before and after, the native op, no op.exe",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(ctx.agentIds(), [key.id]);
      assert.equal(r.out.split(key.fp).length - 1, 2, r.out);
      assert.match(r.out, /"Git key"/);
      assert.match(
        r.err,
        process.platform === "linux"
          ? /keys ssh: using the Linux op/
          : /keys ssh: using op/,
      );
      assert.equal(ctx.calls().filter((c) => c.startsWith("op.exe")).length, 0);
    },
  );

  test(
    "an unset signing key does not stop it; a signing key that is not listed does not either",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const other = ctx.genKey("signing");
      ctx.git(`[user]\n\tsigningkey = "${other.id}"\n`);
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(ctx.agentIds(), [key.id]);
    },
  );

  test(
    "OP_ variables of the caller reach neither op nor ssh-add",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      const r = await run(ctx, "unlock", {
        env: {
          OP_SESSION_x: "session-marker-line",
          OP_SERVICE_ACCOUNT_TOKEN: "token-marker-line",
        },
      });
      assert.equal(r.status, 0, r.err);
      for (const file of ["env-list", "env-private", "ssh-add.env"]) {
        assert.ok(ctx.read(file).length > 0, `${file} was written`);
        assert.doesNotMatch(
          ctx.read(file),
          /OP_SESSION_x|OP_SERVICE_ACCOUNT_TOKEN/,
          file,
        );
      }
    },
  );

  test("agentEnv removes OP_*, ASK_ENV, and keys handoff file variables", () => {
    const result = agentEnv("/run/fixed.sock", {
      PATH: "/usr/bin",
      SSH_AUTH_SOCK: "/tmp/caller.sock",
      SSH_ASKPASS: "/bin/false",
      SSH_ASKPASS_REQUIRE: "force",
      DISPLAY: ":0",
      OP_SESSION_x: "secret",
      KEYS_OP_SESSION_FILE: "/run/keys-op.123/session",
      KEYS_OP_CHOICE_FILE: "/run/keys-op.123/choice",
    });
    assert.equal(result.SSH_AUTH_SOCK, "/run/fixed.sock");
    assert.equal(result.PATH, "/usr/bin");
    for (const name of [
      "SSH_ASKPASS",
      "SSH_ASKPASS_REQUIRE",
      "DISPLAY",
      "OP_SESSION_x",
      "KEYS_OP_SESSION_FILE",
      "KEYS_OP_CHOICE_FILE",
    ]) {
      assert.equal(name in result, false, name);
    }
  });

  test(
    "without SSH_CONNECTION the Windows op.exe is used and the wait is announced",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const r = await run(ctx, "unlock", {
        env: { SSH_CONNECTION: undefined },
      });
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(ctx.agentIds(), [key.id]);
      assert.match(r.err, /waiting for 1Password approval on Windows/);
      assert.match(r.err, /SSHK_OP=op/);
      assert.equal(
        ctx.calls().filter((c) => /^op /.test(c)).length,
        0,
        ctx.calls().join("\n"),
      );
      assert.ok(ctx.calls().some((c) => c.startsWith("op.exe read")));
    },
  );

  test(
    "SSHK_OP=op.exe with an op.exe that cannot run: exit 2, the Linux op is not used",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      const r = await run(ctx, "unlock", {
        env: { SSHK_OP: "op.exe", FAKE_OPEXE_VERSION_EXIT: "1" },
      });
      assert.equal(r.status, 2, r.err);
      assert.match(r.err, /SSHK_OP=op\.exe/);
      assert.equal(ctx.calls().filter((c) => /^op /.test(c)).length, 0);
      assert.deepEqual(ctx.agentIds(), []);
    },
  );

  test("GH_AUTH_OP is not read", opts, async (t) => {
    const { ctx } = loaded(t);
    const r = await run(ctx, "unlock", { env: { GH_AUTH_OP: "op.exe" } });
    assert.equal(r.status, 0, r.err);
    assert.equal(ctx.calls().filter((c) => c.startsWith("op.exe")).length, 0);
  });

  test("SSHK_OP=OP: exit 2", opts, async (t) => {
    const { ctx } = loaded(t);
    const r = await run(ctx, "unlock", { env: { SSHK_OP: "OP" } });
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, /SSHK_OP/);
  });

  test(
    "no item matches the listed key: exit 4, agent empty",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      const stranger = ctx.genKey("stranger");
      ctx.writeList(stranger.id);
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 4, r.err);
      assert.match(r.err, /no 1Password SSH key item matches/);
      assert.deepEqual(ctx.agentIds(), []);
    },
  );

  test(
    "two items match one listed key: exit 4, nothing loaded",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      ctx.addItem("item2", key);
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 4, r.err);
      assert.match(r.err, /2 1Password SSH key items match/);
      assert.deepEqual(ctx.agentIds(), []);
    },
  );

  test(
    "the second private key fails: exit 4 and the first is removed again",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const second = ctx.genKey("k2");
      ctx.writeList(key.id, second.id);
      ctx.addItem("item2", second, { noPrivate: true });
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 4, r.err);
      assert.deepEqual(ctx.agentIds(), []);
    },
  );

  test(
    "an op that hands over another key than the listed one: exit 4, agent emptied",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const imposter = ctx.genKey("imposter");
      ctx.addItem("item1b", key, { privateOf: imposter });
      // item1 is replaced: only the item that answers with the wrong key stays.
      fs.writeFileSync(
        path.join(ctx.state, "items.json"),
        JSON.stringify([
          { id: "item1b", title: "Mismatch", vault: { id: "vault1" } },
        ]),
      );
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 4, r.err);
      assert.match(r.err, /exactly the listed keys/);
      assert.deepEqual(ctx.agentIds(), []);
    },
  );

  test(
    "the caller's agent is neither loaded into nor emptied",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const other = ctx.startAgent(path.join(ctx.root, "o.sock"));
      const kept = ctx.genKey("kept");
      ctx.addToAgent(other, kept);
      const r = await run(ctx, "unlock", { env: { SSH_AUTH_SOCK: other } });
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(ctx.agentIds(other), [kept.id]);
      assert.deepEqual(ctx.agentIds(), [key.id]);
    },
  );

  test("keys loaded earlier are replaced, not added to", opts, async (t) => {
    const { ctx, key } = loaded(t);
    const old = ctx.genKey("old");
    ctx.addToAgent(ctx.fixedSock, old);
    const r = await run(ctx, "unlock");
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(ctx.agentIds(), [key.id]);
  });

  test(
    "SSH_ASKPASS, SSH_ASKPASS_REQUIRE and DISPLAY reach no ssh-add",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      const r = await run(ctx, "unlock", {
        env: {
          SSH_ASKPASS: "/bin/false",
          SSH_ASKPASS_REQUIRE: "force",
          DISPLAY: ":9",
        },
      });
      assert.equal(r.status, 0, r.err);
      const sections = ctx.read("ssh-add.env").split("== ").filter(Boolean);
      assert.ok(
        sections.length >= 3,
        "ssh-add ran for -l, -D, the load, -L and -l",
      );
      for (const section of sections) {
        assert.doesNotMatch(
          section,
          /^(SSH_ASKPASS|SSH_ASKPASS_REQUIRE|DISPLAY)=/m,
        );
      }
    },
  );

  test("every ssh-add talks to the fixed socket", opts, async (t) => {
    const { ctx } = loaded(t);
    const other = ctx.startAgent(path.join(ctx.root, "o.sock"));
    const r = await run(ctx, "unlock", { env: { SSH_AUTH_SOCK: other } });
    assert.equal(r.status, 0, r.err);
    const socks = [
      ...ctx.read("ssh-add.env").matchAll(/^SSH_AUTH_SOCK=(.*)$/gm),
    ].map((m) => m[1]);
    assert.ok(socks.length >= 3);
    assert.deepEqual([...new Set(socks)], [ctx.fixedSock]);
  });

  test("no private key text reaches stdout or stderr", opts, async (t) => {
    const { ctx, key } = loaded(t);
    const r = await run(ctx, "unlock");
    assert.equal(r.status, 0, r.err);
    const lines = fs
      .readFileSync(key.file, "utf8")
      .split("\n")
      .filter((l) => l.length > 20 && !l.startsWith("-----"));
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.ok(
        !r.out.includes(line) && !r.err.includes(line),
        "a private key line leaked",
      );
    }
  });

  test(
    "the lifetime comes from agentLifetimeMinutes (1 minute -> 60 seconds)",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      ctx.setLifetime(1);
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 0, r.err);
      assert.match(ctx.read("ssh-add.log"), /^-q -t 60 -$/m);
    },
  );

  test(
    "a control character in a comment or an item title cannot reach the screen",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      ctx.writeList(`${key.id} bad\u001b[2Jcomment`);
      fs.writeFileSync(
        path.join(ctx.state, "items.json"),
        JSON.stringify([
          { id: "item1", title: "bad\u001b[2Jtitle", vault: { id: "vault1" } },
        ]),
      );
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /bad\?\[2Jtitle/);
      assert.doesNotMatch(r.out, /\u001b/);
    },
  );
});

describe("keys ssh locking and status", concurrency, () => {
  test(
    "a second unlock while the first waits for 1Password: exit 9",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const first = start(ctx, "unlock", { env: { FAKE_OP_HOLD: "1" } });
      await untilExists(path.join(ctx.state, "held"));
      const second = await run(ctx, "unlock", { tty: false });
      assert.equal(second.status, 9, second.err);
      assert.match(second.err, /another keys ssh/);
      fs.writeFileSync(path.join(ctx.state, "release"), "");
      const done = await first.done;
      assert.equal(done.status, 0, done.err);
      assert.deepEqual(ctx.agentIds(), [key.id]);
    },
  );

  test(
    "lock empties the fixed agent and leaves the caller's agent",
    opts,
    async (t) => {
      const ctx = setup(t);
      ctx.startAgent(ctx.fixedSock);
      const other = ctx.startAgent(path.join(ctx.root, "o.sock"));
      const a = ctx.genKey("key-a");
      const b = ctx.genKey("key-b");
      ctx.addToAgent(ctx.fixedSock, a);
      ctx.addToAgent(other, b);
      const r = await run(ctx, "lock", {
        tty: false,
        env: { SSH_AUTH_SOCK: other },
      });
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(ctx.agentIds(), []);
      assert.deepEqual(ctx.agentIds(other), [b.id]);
    },
  );

  test("lock with no agent running: exit 0", opts, async (t) => {
    const ctx = setup(t);
    const r = await run(ctx, "lock", { tty: false });
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /not running/);
  });

  test("lock when ssh-add -D fails with 1: exit 4", opts, async (t) => {
    const ctx = setup(t);
    ctx.startAgent(ctx.fixedSock);
    const r = await run(ctx, "lock", {
      tty: false,
      env: { FAKE_SSH_ADD_D_EXIT: "1" },
    });
    assert.equal(r.status, 4, r.err);
  });

  test("lock without XDG_RUNTIME_DIR: exit 2", opts, async (t) => {
    const ctx = setup(t);
    const r = await run(ctx, "lock", {
      tty: false,
      env: { XDG_RUNTIME_DIR: undefined },
    });
    assert.equal(r.status, 2, r.err);
  });

  test(
    "status without a terminal: exit 0 with the state and the key count",
    opts,
    async (t) => {
      const ctx = setup(t);
      ctx.startAgent(ctx.fixedSock);
      const a = ctx.genKey("key-a");
      ctx.addToAgent(ctx.fixedSock, a);
      const r = await run(ctx, "status", { tty: false });
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /agent running, 1 key\(s\)/);
      assert.ok(r.out.includes(a.fp));
      assert.equal(r.out.includes(a.body), false);
    },
  );

  test("status when the agent is not running: exit 0", opts, async (t) => {
    const ctx = setup(t);
    const r = await run(ctx, "status", { tty: false });
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /agent not running/);
  });
});

describe("keys ssh unlock --lifetime", concurrency, () => {
  const lastTime = (ctx) => {
    const m = [...ctx.read("ssh-add.log").matchAll(/-q -t (\d+) -/g)];
    return m.at(-1)?.[1];
  };

  test(
    "--lifetime 30 loads for 1800 s and says 30 minutes",
    opts,
    async (t) => {
      const { ctx, key } = loaded(t);
      const r = await run(ctx, "unlock", { extra: ["--lifetime", "30"] });
      assert.equal(r.status, 0, r.err);
      assert.equal(lastTime(ctx), "1800");
      assert.match(r.out, /1 key\(s\) loaded for 30 minutes/);
      assert.deepEqual(ctx.agentIds(), [key.id]);
    },
  );

  test(
    "without the option the configured lifetime is used",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      const r = await run(ctx, "unlock");
      assert.equal(r.status, 0, r.err);
      assert.equal(lastTime(ctx), String(450 * 60));
      assert.match(r.out, /loaded for 450 minutes/);
    },
  );

  // SSH keys expire only by ssh-add -t; the 8-hour GitHub token cap that
  // bounds agentLifetimeMinutes does not apply here.
  test("the bounds 1 and 1440 are accepted, and 481 too", opts, async (t) => {
    for (const [minutes, seconds] of [
      ["1", "60"],
      ["481", "28860"],
      ["1440", "86400"],
    ]) {
      const { ctx } = loaded(t, setup(t));
      const r = await run(ctx, "unlock", { extra: ["--lifetime", minutes] });
      assert.equal(r.status, 0, r.err);
      assert.equal(lastTime(ctx), seconds);
    }
  });

  test("invalid forms: 64, no op, nothing loaded", opts, async (t) => {
    const { ctx } = loaded(t);
    for (const args of [
      ["--lifetime", "0"],
      ["--lifetime", "1441"],
      ["--lifetime", "abc"],
      ["--lifetime", "1.5"],
      ["--lifetime", ""],
      ["--lifetime", "5", "--lifetime", "6"],
      ["--lifetime"],
      ["extra"],
    ]) {
      const r = await run(ctx, "unlock", { extra: args });
      assert.equal(r.status, 64, `${args.join(" ")}: ${r.err}`);
      assert.match(r.err, /Usage: keys ssh unlock/);
      if (args[1] === "1441") assert.match(r.err, /1 to 1440/);
    }
    assert.deepEqual(ctx.calls(), []);
    assert.deepEqual(ctx.agentIds(), []);
  });

  test("--help mentions --lifetime", opts, async (t) => {
    const ctx = setup(t);
    const r = await run(ctx, "--help", { tty: false });
    assert.match(r.out, /unlock \[--lifetime <minutes>\]/);
  });
});

describe(
  "keys ssh status shows the names from the key list",
  concurrency,
  () => {
    // Like a key out of 1Password: no comment in the private key, so ssh-add
    // shows "(stdin)".
    const stdinLoad = (ctx, key) => {
      const c = spawnSync(
        "/usr/bin/ssh-keygen",
        ["-q", "-c", "-C", "", "-f", key.file],
        { encoding: "utf8" },
      );
      assert.equal(c.status, 0, c.stderr);
      const r = spawnSync("/usr/bin/ssh-add", ["-q", "-"], {
        env: { SSH_AUTH_SOCK: ctx.fixedSock },
        input: fs.readFileSync(key.file),
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
    };
    const short = (key) => key.pub.split(" ").slice(0, 2).join(" ");

    test(
      "a listed key with a comment: the comment, not (stdin)",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.startAgent(ctx.fixedSock);
        const key = ctx.genKey("k1");
        stdinLoad(ctx, key);
        ctx.writeList(`${short(key)} GitHub SSH Key`);
        const r = await run(ctx, "status", { tty: false });
        assert.equal(r.status, 0, r.err);
        assert.match(r.out, /GitHub SSH Key \(ED25519\)/);
        assert.ok(r.out.includes(key.fp));
        assert.doesNotMatch(r.out, /\(stdin\)/);
      },
    );

    test(
      "no list, no comment, or a key not in the list: the agent's line",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.startAgent(ctx.fixedSock);
        const key = ctx.genKey("k1");
        const other = ctx.genKey("k2");
        stdinLoad(ctx, key);
        const missing = await run(ctx, "status", { tty: false });
        assert.equal(missing.status, 0, missing.err);
        assert.match(missing.out, /\(stdin\) \(ED25519\)/);
        ctx.writeList(short(key));
        const bare = await run(ctx, "status", { tty: false });
        assert.match(bare.out, /\(stdin\) \(ED25519\)/);
        ctx.writeList(`${short(other)} Not Loaded`);
        const unlisted = await run(ctx, "status", { tty: false });
        assert.equal(unlisted.status, 0, unlisted.err);
        assert.match(unlisted.out, /\(stdin\) \(ED25519\)/);
        assert.doesNotMatch(unlisted.out, /Not Loaded/);
        fs.writeFileSync(
          path.join(ctx.home, ".config/ssh-route/keys"),
          "garbage\n",
        );
        const broken = await run(ctx, "status", { tty: false });
        assert.equal(broken.status, 0, broken.err);
        assert.match(broken.out, /\(stdin\) \(ED25519\)/);
      },
    );

    test(
      "a control character in the comment is not emitted raw",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.startAgent(ctx.fixedSock);
        const key = ctx.genKey("k1");
        stdinLoad(ctx, key);
        ctx.writeList(`${short(key)} evil\u001b[2Jname`);
        const r = await run(ctx, "status", { tty: false });
        assert.equal(r.status, 0, r.err);
        assert.doesNotMatch(r.out, /\u001b/);
        assert.match(r.out, /evil\?\[2Jname/);
      },
    );
  },
);

describe("the entry point", concurrency, () => {
  test("--help prints usage and exits 0", opts, async (t) => {
    const ctx = setup(t);
    const r = await run(ctx, "--help", { tty: false });
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /Usage: keys ssh <subcommand>/);
  });

  test("an unknown subcommand: exit 64", opts, async (t) => {
    const ctx = setup(t);
    const r = await run(ctx, "frobnicate", { tty: false });
    assert.equal(r.status, 64, r.err);
  });

  test(
    "core dumps are off in the process that runs the TypeScript",
    opts,
    async (t) => {
      const ctx = setup(t);
      ctx.startAgent(ctx.fixedSock);
      // The fake ssh-add runs under the entry's ulimit; `ssh-add -l` is what
      // status starts.
      fs.writeFileSync(
        path.join(ctx.bin, "ssh-add"),
        `#!/bin/bash\nulimit -c > "$FAKE_STATE/core"\nexec /usr/bin/ssh-add "$@"\n`,
        { mode: 0o755 },
      );
      const r = await run(ctx, "status", { tty: false });
      assert.equal(r.status, 0, r.err);
      assert.equal(ctx.read("core").trim(), "0");
    },
  );
});

describe("with git-ssh-route", concurrency, () => {
  const ssh = (ctx, exit) => {
    const r = spawnSync("bash", [gitSshRoute, "host"], {
      env: {
        ...ctx.env,
        SSH_CONNECTION: undefined,
        FAKE_SSH_EXIT: String(exit),
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    return r;
  };

  test(
    "after unlock git-ssh-route uses the fixed socket and adds no hint; after lock it does",
    opts,
    async (t) => {
      const { ctx } = loaded(t);
      const unlocked = await run(ctx, "unlock");
      assert.equal(unlocked.status, 0, unlocked.err);
      let r = ssh(ctx, 255);
      assert.equal(r.status, 255);
      assert.equal(ctx.read("ssh.sock"), ctx.fixedSock);
      assert.doesNotMatch(r.stderr, /keys ssh unlock/);
      const locked = await run(ctx, "lock", { tty: false });
      assert.equal(locked.status, 0, locked.err);
      r = ssh(ctx, 255);
      assert.equal(r.status, 255);
      assert.match(r.stderr, /run: keys ssh unlock/);
      assert.match(r.stderr, /keys ssh wait/);
    },
  );
});

describe("keys ssh wait (functions)", concurrency, () => {
  const simulation = (probes) => {
    let now = 0;
    let n = 0;
    const lines = [];
    const sleeps = [];
    return {
      lines,
      sleeps,
      deps: {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        probe: async () => probes[Math.min(n++, probes.length - 1)],
        write: (line) => lines.push(line),
        intervalMs: 2000,
      },
    };
  };

  test("arguments: default 1440, bounds, and rejects", () => {
    assert.deepEqual(parseWaitArgs([]), { timeoutMinutes: 1440 });
    assert.deepEqual(parseWaitArgs(["--timeout", "1"]), { timeoutMinutes: 1 });
    assert.deepEqual(parseWaitArgs(["--timeout", "1440"]), {
      timeoutMinutes: 1440,
    });
    for (const bad of [
      ["--timeout", "0"],
      ["--timeout", "1441"],
      ["--timeout", "x"],
      ["--timeout"],
      ["--timeout", "5", "--timeout", "6"],
      ["extra"],
      ["--timeout", "5", "extra"],
    ]) {
      assert.throws(() => parseWaitArgs(bad), undefined, bad.join(" "));
    }
  });

  test("a key already there: 0 without sleeping", async () => {
    const sim = simulation(["held"]);
    assert.equal(await waitForKey(60, sim.deps), 0);
    assert.deepEqual(sim.sleeps, []);
    assert.deepEqual(sim.lines, [
      "keys ssh wait: waiting for a key in the agent (up to 60 min); run: keys ssh unlock",
      "keys ssh wait: the agent holds a key",
    ]);
  });

  test("empty and unreachable both keep waiting until a key appears", async () => {
    const sim = simulation(["empty", "unreachable", "held"]);
    assert.equal(await waitForKey(60, sim.deps), 0);
    assert.deepEqual(sim.sleeps, [2000, 2000]);
  });

  test("the limit: 10, after 60 simulated minutes, with the last line saying so", async () => {
    const sim = simulation(["empty"]);
    assert.equal(await waitForKey(60, sim.deps), 10);
    assert.equal(sim.lines.at(-1), "keys ssh wait: timed out");
    assert.equal(
      sim.sleeps.reduce((a, b) => a + b, 0),
      60 * 60_000,
    );
  });

  test("the deadline is judged before the probe", async () => {
    let probed = 0;
    let now = 0;
    const lines = [];
    const code = await waitForKey(1, {
      now: () => now,
      sleep: async () => {
        now += 60_000;
      },
      probe: async () => {
        probed++;
        return "empty";
      },
      write: (l) => lines.push(l),
      intervalMs: 60_000,
    });
    assert.equal(code, 10);
    assert.equal(probed, 1);
  });

  test("a signal gives 130 or 143 and a closing line", async () => {
    for (const [reason, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ]) {
      const sim = simulation(["empty"]);
      const c = new AbortController();
      sim.deps.probe = async () => {
        c.abort(reason);
        return "empty";
      };
      assert.equal(await waitForKey(60, sim.deps, c.signal), code);
      assert.equal(sim.lines.at(-1), "keys ssh wait: interrupted");
    }
  });

  test("a hung ssh-add -l counts as unreachable after its cap", async (t) => {
    const ctx = setup(t);
    fs.writeFileSync(
      path.join(ctx.bin, "ssh-add"),
      "#!/bin/bash\nexec sleep 3\n",
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = ctx.env.PATH;
    t.after(() => {
      process.env.PATH = savedPath;
    });
    const started = Date.now();
    const state = await probeAgent(ctx.fixedSock, process.env, 200);
    assert.equal(state, "unreachable");
    assert.ok(Date.now() - started < 1500, "the cap did not apply");
  });
});

describe("keys ssh wait (process)", concurrency, () => {
  const fast = { SSHK_WAIT_INTERVAL_MS: "50" };
  const wait = (ctx, args = [], env = {}) => {
    const merged = { ...ctx.env, ...fast, ...env };
    for (const k of Object.keys(merged))
      if (merged[k] === undefined) delete merged[k];
    const [cmd, argv] = noTerminal(["bash", entry, "wait", ...args]);
    const child = spawn(cmd, argv, {
      env: merged,
      cwd: ctx.work,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end();
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const done = new Promise((resolve) =>
      child.on("close", (status, signal) => {
        clearTimeout(killer);
        resolve({ status, signal, out, err });
      }),
    );
    return { child, done, out: () => out };
  };

  test(
    "a key is already there: 0, no terminal, no 1Password",
    opts,
    async (t) => {
      const ctx = setup(t);
      ctx.startAgent(ctx.fixedSock);
      const key = ctx.genKey("k");
      ctx.addToAgent(ctx.fixedSock, key);
      const started = Date.now();
      const r = await wait(ctx, ["--timeout", "1440"]).done;
      assert.equal(r.status, 0, r.err);
      assert.ok(Date.now() - started < 1000);
      assert.match(r.out, /holds a key/);
      assert.ok(!r.out.includes(key.body) && !r.out.includes(key.fp));
      assert.deepEqual(ctx.calls(), []);
    },
  );

  test("a key put in 0.3 s later: 0", opts, async (t) => {
    const ctx = setup(t);
    ctx.startAgent(ctx.fixedSock);
    const key = ctx.genKey("k");
    const w = wait(ctx);
    await until(() => w.out().includes("waiting for a key"));
    await new Promise((r) => setTimeout(r, 300));
    ctx.addToAgent(ctx.fixedSock, key);
    const r = await w.done;
    assert.equal(r.status, 0, r.err);
    assert.match(
      r.out,
      /waiting for a key in the agent \(up to 1440 min\); run: keys ssh unlock/,
    );
    assert.match(r.out, /holds a key/);
    assert.deepEqual(ctx.calls(), []);
  });

  test("the agent starts later: 0", opts, async (t) => {
    const ctx = setup(t);
    const key = ctx.genKey("k");
    const w = wait(ctx);
    await until(() => w.out().includes("waiting for a key"));
    await new Promise((r) => setTimeout(r, 200));
    ctx.startAgent(ctx.fixedSock);
    ctx.addToAgent(ctx.fixedSock, key);
    const r = await w.done;
    assert.equal(r.status, 0, r.err);
  });

  test("an unlock holding the lock does not block wait", opts, async (t) => {
    const { ctx } = loaded(t);
    const first = start(ctx, "unlock", { env: { FAKE_OP_HOLD: "1" } });
    await untilExists(path.join(ctx.state, "held"));
    const w = wait(ctx);
    await until(() => w.out().includes("waiting for a key"));
    fs.writeFileSync(path.join(ctx.state, "release"), "");
    assert.equal((await first.done).status, 0);
    const r = await w.done;
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /holds a key/);
  });

  test(
    "SIGTERM: 143, SIGINT: 130, each with a closing line",
    opts,
    async (t) => {
      for (const [sig, code] of [
        ["SIGTERM", 143],
        ["SIGINT", 130],
      ]) {
        const ctx = setup(t);
        ctx.startAgent(ctx.fixedSock);
        const w = wait(ctx);
        await until(() => w.out().includes("waiting for a key"));
        w.child.kill(sig);
        const r = await w.done;
        assert.equal(r.status, code, `${sig}: ${r.err}`);
        assert.match(r.out, /keys ssh wait: interrupted\n$/);
      }
    },
  );

  test("bad arguments: 64", opts, async (t) => {
    const ctx = setup(t);
    for (const args of [
      ["--timeout", "0"],
      ["--timeout", "1441"],
      ["--timeout", "x"],
      ["--timeout", "5", "--timeout", "6"],
      ["extra"],
    ]) {
      const r = await wait(ctx, args).done;
      assert.equal(r.status, 64, args.join(" "));
      assert.match(r.err, /Usage: keys ssh wait/);
      if (args[1] === "1441") assert.match(r.err, /1 to 1440/);
    }
  });

  test("XDG_RUNTIME_DIR unset: 2", opts, async (t) => {
    const ctx = setup(t);
    const r = await wait(ctx, [], { XDG_RUNTIME_DIR: undefined }).done;
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, /XDG_RUNTIME_DIR/);
  });

  test("--help lists wait and its exit codes", opts, async (t) => {
    const ctx = setup(t);
    const r = await run(ctx, "--help", { tty: false });
    assert.match(r.out, /wait \[--timeout <minutes>\]/);
    assert.match(r.out, /wait: 10 timeout, 130 SIGINT, 143 SIGTERM/);
  });

  test("wait never starts op or op.exe", opts, async (t) => {
    const ctx = setup(t);
    ctx.startAgent(ctx.fixedSock);
    const w = wait(ctx);
    await until(() => w.out().includes("waiting for a key"));
    await new Promise((r) => setTimeout(r, 200));
    w.child.kill("SIGTERM");
    await w.done;
    assert.deepEqual(ctx.calls(), []);
  });
});
