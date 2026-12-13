// keys ssh unlock on a Mac: the key goes into the agent with a destination
// constraint (-H, -h github.com), and a signing probe proves the constraint
// holds before the key is left there. The agent, ssh-add and ssh-keygen are
// the real OpenSSH (ssh-add and ssh-keygen through logging wrappers); only
// 1Password (op) is a fake. Every test owns a short directory under /tmp, an
// agent it starts itself, and stops both at its end.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { terminal } from "./terminal-fixture.mjs";
import { linuxShare, seamShare, shareSrc } from "./lib/ssh-route-seam.mjs";

const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
const realBun = which("bun");
const hasTools = Boolean(
  realBun &&
  which("script") &&
  which("perl") &&
  ["ssh-agent", "ssh-add", "ssh-keygen"].every((n) =>
    fs.existsSync(`/usr/bin/${n}`),
  ),
);
const opts = { skip: !hasTools && "needs bun, script, perl and OpenSSH" };
const AGENT_REFUSED = "agent refused operation";

const FAKE_OP = `#!/bin/bash
s=$FAKE_STATE
printf '%s %s\\n' "\${0##*/} $1" "$*" >> "$s/calls"
case "$1" in
  --version|whoami) exit 0 ;;
  account) echo '[{"url":"my.1password.com"}]'; exit 0 ;;
  item) cat "$s/items.json"; exit 0 ;;
  read)
    ref=\${2#op://}; rest=\${ref#*/}; id=\${rest%%/*}; field=\${rest#*/}
    case "$field" in
      public_key) cat "$s/pub-$id"; exit 0 ;;
      private_key*) cat "$s/priv-$id"; exit 0 ;;
    esac ;;
esac
exit 64
`;
// Logging wrappers around the real OpenSSH. FAKE_ADD_FAIL makes a load fail;
// FAKE_ADD_DROP strips the constraint options from a load; FAKE_KEYGEN_MODE
// disturbs the signing probe: other (another message), vanish (the agent loses
// its keys first), sigint and sighup (this keys ssh process is interrupted, or
// its SSH connection drops).
const WRAP_ADD = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_STATE/ssh-add.log"
if [ "\${*: -1}" = - ]; then
  [ -n "\${FAKE_ADD_FAIL:-}" ] && exit 1
  if [ -n "\${FAKE_ADD_DROP:-}" ]; then
    args=(); skip=0
    for a in "$@"; do
      if [ $skip = 1 ]; then skip=0; continue; fi
      case $a in -H|-h) skip=1 ;; *) args+=("$a") ;; esac
    done
    exec /usr/bin/ssh-add "\${args[@]}"
  fi
fi
exec /usr/bin/ssh-add "$@"
`;
const WRAP_KEYGEN = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_STATE/ssh-keygen.log"
if [ "$1" = -Y ]; then
  case "\${FAKE_KEYGEN_MODE:-}" in
    other) echo "something else went wrong" >&2; exit 1 ;;
    vanish) /usr/bin/ssh-add -D >/dev/null 2>&1 ;;
    sigint) kill -INT $PPID; sleep 0.3 ;;
    sighup) kill -HUP $PPID; sleep 0.3 ;;
  esac
fi
exec /usr/bin/ssh-keygen "$@"
`;

const q = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

function setup(t, { os = "darwin" } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/sc-"));
  const agents = [];
  const children = [];
  t.after(() => {
    for (const child of children) child.kill("SIGKILL");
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
    openssh: path.join(root, "o"),
    state: path.join(root, "s"),
  };
  for (const dir of [ctx.home, ctx.xdg, ctx.bin, ctx.openssh, ctx.state]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  ctx.runDir =
    os === "darwin"
      ? path.join(ctx.home, ".cache/ssh-route/run")
      : path.join(ctx.xdg, "ssh-route");
  fs.mkdirSync(ctx.runDir, { recursive: true, mode: 0o700 });
  ctx.fixedSock = path.join(ctx.runDir, "agent.sock");
  ctx.share =
    os === "darwin"
      ? seamShare(path.join(root, "share"), { os, opensshDir: ctx.openssh })
      : linuxShare();
  const configDir = path.join(ctx.home, ".config");
  fs.mkdirSync(path.join(ctx.home, ".local/share"), { recursive: true });
  fs.symlinkSync(ctx.share, path.join(ctx.home, ".local/share/ssh-route"));
  fs.symlinkSync(
    path.join(shareSrc, "gh-auth"),
    path.join(ctx.home, ".local/share/gh-auth"),
  );
  fs.mkdirSync(path.join(configDir, "gh-auth"), { recursive: true });
  fs.mkdirSync(path.join(configDir, "ssh-route"), { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "gh-auth", "config.json"),
    JSON.stringify({
      agentLifetimeMinutes: 450,
      onePassword: { vault: "v", orgOauthItem: "o", defaultPatItem: "p" },
      promptOnShellStart: false,
    }),
  );
  fs.writeFileSync(path.join(ctx.bin, "op"), FAKE_OP, { mode: 0o755 });
  for (const [name, text] of [
    ["ssh-add", WRAP_ADD],
    ["ssh-keygen", WRAP_KEYGEN],
  ]) {
    fs.writeFileSync(path.join(ctx.openssh, name), text, { mode: 0o755 });
    // Linux finds them through PATH.
    fs.symlinkSync(path.join(ctx.openssh, name), path.join(ctx.bin, name));
  }
  fs.writeFileSync(path.join(ctx.state, "calls"), "");
  fs.writeFileSync(path.join(ctx.state, "ssh-add.log"), "");
  fs.writeFileSync(path.join(ctx.state, "ssh-keygen.log"), "");
  ctx.env = {
    PATH: `${ctx.bin}:${path.dirname(realBun)}:/usr/bin:/bin`,
    HOME: ctx.home,
    XDG_RUNTIME_DIR: ctx.xdg,
    FAKE_STATE: ctx.state,
    GIT_CONFIG_NOSYSTEM: "1",
    SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22",
  };
  const agent = spawnSync("/usr/bin/ssh-agent", ["-a", ctx.fixedSock], {
    encoding: "utf8",
  });
  const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(agent.stdout)?.[1]);
  assert.ok(pid, `ssh-agent failed: ${agent.stderr}`);
  agents.push(pid);
  const key = path.join(root, "k1");
  const gen = spawnSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-t", "ed25519", "-N", "", "-C", "k1", "-f", key],
    { encoding: "utf8" },
  );
  assert.equal(gen.status, 0, gen.stderr);
  const pub = fs.readFileSync(`${key}.pub`, "utf8").trim();
  const [type, body] = pub.split(" ");
  ctx.key = { file: key, type, body, id: `${type} ${body}` };
  fs.writeFileSync(
    path.join(configDir, "ssh-route", "keys"),
    `${ctx.key.id} listed\n`,
  );
  fs.writeFileSync(
    path.join(ctx.state, "items.json"),
    JSON.stringify([
      { id: "item1", title: "Git key", vault: { id: "vault1" } },
    ]),
  );
  fs.writeFileSync(path.join(ctx.state, "pub-item1"), `${pub}\n`);
  fs.copyFileSync(key, path.join(ctx.state, "priv-item1"));
  ctx.heldIds = () => {
    const r = spawnSync("/usr/bin/ssh-add", ["-L"], {
      env: { SSH_AUTH_SOCK: ctx.fixedSock },
      encoding: "utf8",
    });
    if (r.status === 1) return [];
    assert.equal(r.status, 0, r.stderr);
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ").slice(0, 2).join(" "));
  };
  ctx.log = (name) =>
    fs
      .readFileSync(path.join(ctx.state, name), "utf8")
      .split("\n")
      .filter(Boolean);
  ctx.loads = () => ctx.log("ssh-add.log").filter((l) => l.endsWith(" -"));
  ctx.probeFiles = () =>
    fs.readdirSync(ctx.runDir).filter((name) => name.endsWith(".pub"));
  // Runs `keys ssh unlock` with a terminal; resolves { status, out, err }.
  ctx.unlock = (args = [], env = {}) =>
    new Promise((resolve) => {
      const outFile = path.join(
        root,
        `out-${Math.random().toString(36).slice(2, 8)}`,
      );
      const errFile = `${outFile}.err`;
      const entry = path.join(ctx.share, "keys-ssh.sh");
      const [cmd, argv] = terminal(
        `exec bash ${q(entry)} unlock ${args.map(q).join(" ")} >${q(outFile)} 2>${q(errFile)}`,
      );
      const merged = { ...ctx.env, ...env };
      for (const k of Object.keys(merged))
        if (merged[k] === undefined) delete merged[k];
      const child = spawn(cmd, argv, {
        env: merged,
        stdio: ["pipe", "ignore", "ignore"],
      });
      children.push(child);
      child.stdin.end();
      const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      child.on("close", (status) => {
        clearTimeout(killer);
        const read = (f) =>
          fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
        resolve({ status, out: read(outFile), err: read(errFile) });
      });
    });
  return ctx;
}

describe("ssh-route-constraint", opts, () => {
  test("ssh-route-constraint: a constrained load passes -H and -h and survives the probe", async (t) => {
    const ctx = setup(t);
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err + r.out);
    const loads = ctx.loads();
    assert.equal(loads.length, 1, loads.join("\n"));
    const m = /^-q -t 27000 -H (\S+) -h github\.com -$/.exec(loads[0]);
    assert.ok(m, loads[0]);
    assert.equal(
      fs.realpathSync(m[1]),
      fs.realpathSync(path.join(ctx.share, "github_known_hosts")),
    );
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
    assert.deepEqual(ctx.probeFiles(), []);
    assert.ok(ctx.log("ssh-keygen.log").some((l) => l.startsWith("-Y sign")));
    // The real agent does refuse to sign with the loaded key.
    const probe = path.join(ctx.root, "probe.pub");
    fs.copyFileSync(`${ctx.key.file}.pub`, probe);
    const sign = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-Y", "sign", "-n", "check", "-f", probe],
      { env: { SSH_AUTH_SOCK: ctx.fixedSock }, input: "x\n", encoding: "utf8" },
    );
    assert.notEqual(sign.status, 0);
    assert.ok(sign.stderr.includes(AGENT_REFUSED), sign.stderr);
  });

  test("ssh-route-constraint: a failed constrained load clears the agent and never retries plain", async (t) => {
    const ctx = setup(t);
    const r = await ctx.unlock([], { FAKE_ADD_FAIL: "1" });
    assert.equal(r.status, 4, r.err);
    assert.equal(ctx.loads().length, 1);
    assert.deepEqual(ctx.heldIds(), []);
  });

  describe("a key that can sign, or an unclear probe, is removed", () => {
    for (const [name, env, code] of [
      ["the wrapper drops -H and -h", { FAKE_ADD_DROP: "1" }, 4],
      [
        "the probe fails with another message",
        { FAKE_KEYGEN_MODE: "other" },
        4,
      ],
      ["the key vanishes before the probe", { FAKE_KEYGEN_MODE: "vanish" }, 4],
      ["SIGINT arrives during the probe", { FAKE_KEYGEN_MODE: "sigint" }, 130],
      ["SIGHUP arrives during the probe", { FAKE_KEYGEN_MODE: "sighup" }, 129],
    ]) {
      test(name, async (t) => {
        const ctx = setup(t);
        const r = await ctx.unlock([], env);
        assert.equal(r.status, code, r.err);
        assert.deepEqual(ctx.heldIds(), []);
        assert.deepEqual(ctx.probeFiles(), []);
      });
    }
  });

  test("ssh-route-hostkeys: any other line stops unlock before op runs", async (t) => {
    const good = fs.readFileSync(
      path.join(shareSrc, "ssh-route/github_known_hosts"),
      "utf8",
    );
    const [first, ...rest] = good.trimEnd().split("\n");
    const variants = {
      comment: `# note\n${good}`,
      "cert-authority": `@cert-authority github.com ssh-ed25519 AAAA\n${good}`,
      "two hosts": `${first.replace("github.com", "github.com,gitlab.example")}\n${rest.join("\n")}\n`,
      wildcard: `${first.replace("github.com", "*.github.com")}\n${rest.join("\n")}\n`,
      hashed: `${first.replace("github.com", "|1|salt|hash")}\n${rest.join("\n")}\n`,
      unreadable: null,
    };
    for (const [name, text] of Object.entries(variants)) {
      const ctx = setup(t);
      const file = path.join(ctx.share, "github_known_hosts");
      if (text === null) fs.rmSync(file);
      else fs.writeFileSync(file, text);
      const r = await ctx.unlock();
      assert.equal(r.status, 2, `${name}: ${r.err}`);
      assert.deepEqual(ctx.log("calls"), [], name);
      assert.deepEqual(ctx.loads(), [], name);
      assert.match(r.err, /ssh-route\.md/, name);
    }
  });

  test("ssh-route-constraint: --lifetime reaches -t on the Mac path", async (t) => {
    for (const [minutes, seconds] of [
      ["5", "300"],
      ["1440", "86400"],
    ]) {
      const ctx = setup(t);
      const r = await ctx.unlock(["--lifetime", minutes]);
      assert.equal(r.status, 0, r.err);
      assert.match(ctx.loads()[0], new RegExp(`^-q -t ${seconds} `));
    }
    for (const bad of ["0", "1441", "a"]) {
      const ctx = setup(t);
      const r = await ctx.unlock(["--lifetime", bad]);
      assert.equal(r.status, 64, r.err);
      assert.deepEqual(ctx.log("calls"), []);
    }
  });

  test("ssh-route-constraint: Linux keeps the plain load", async (t) => {
    const ctx = setup(t, { os: "linux" });
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(ctx.loads(), ["-q -t 27000 -"]);
    assert.ok(!ctx.log("ssh-keygen.log").some((l) => l.startsWith("-Y")));
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
  });
});
