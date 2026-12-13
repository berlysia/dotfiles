// The macOS branches of ssh-route, run from copies of the sources whose seam
// lines say "Darwin" (tests/lib/ssh-route-seam.mjs), so that they are checked
// on a Linux CI host too. HOME, XDG and PATH are isolated; the only agent is
// one this test starts on a short /tmp socket and stops again.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  linuxShare,
  rewriteSeams,
  seamLinesOf,
  seamShare,
  shareSrc,
} from "./lib/ssh-route-seam.mjs";

const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
const realBun = which("bun");
const hasAgent =
  fs.existsSync("/usr/bin/ssh-agent") &&
  fs.existsSync("/usr/bin/ssh-add") &&
  fs.existsSync("/usr/bin/ssh-keygen");
const needsAgent = { skip: !hasAgent && "needs OpenSSH in /usr/bin" };

// A short root under /tmp: unix socket paths are limited to about 100 bytes.
function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/sm-"));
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
    startAgent(sock) {
      const r = spawnSync("/usr/bin/ssh-agent", ["-a", sock], {
        encoding: "utf8",
      });
      const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(r.stdout)?.[1]);
      assert.ok(pid, `ssh-agent failed: ${r.stderr}`);
      agents.push(pid);
      return sock;
    },
  };
  return ctx;
}

const macShare = (ctx, name = "mac") =>
  seamShare(path.join(ctx.root, name), { os: "darwin" });

function bashWith(routeLib, script, env) {
  return spawnSync("bash", ["-c", `. "${routeLib}"; ${script}`], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", ...env },
  });
}

describe("ssh-route-mac", () => {
  test(
    "ssh-route-mac: the 1Password socket never counts as a forwarded agent",
    needsAgent,
    (t) => {
      const ctx = scratch(t);
      const sock = ctx.startAgent(path.join(ctx.root, "a.sock"));
      const key = path.join(ctx.root, "k");
      assert.equal(
        spawnSync(
          "/usr/bin/ssh-keygen",
          ["-q", "-t", "ed25519", "-N", "", "-f", key],
          { encoding: "utf8" },
        ).status,
        0,
      );
      assert.equal(
        spawnSync("/usr/bin/ssh-add", [key], {
          env: { SSH_AUTH_SOCK: sock },
          encoding: "utf8",
        }).status,
        0,
      );
      const home = path.join(ctx.root, "h");
      fs.mkdirSync(path.join(home, ".config/ssh-route"), { recursive: true });
      fs.copyFileSync(`${key}.pub`, path.join(home, ".config/ssh-route/keys"));
      const env = {
        HOME: home,
        XDG_RUNTIME_DIR: path.join(ctx.root, "x"),
        SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22",
        SSH_AUTH_SOCK: sock,
      };
      const probe =
        "route_is_forwarded_agent && route_agent_holds_listed_key && echo forwarded || echo local";
      const mac = bashWith(
        path.join(macShare(ctx), "lib/route.sh"),
        probe,
        env,
      );
      assert.equal(mac.stdout.trim(), "local", mac.stderr);
      const linux = bashWith(
        path.join(linuxShare(), "lib/route.sh"),
        probe,
        env,
      );
      assert.equal(linux.stdout.trim(), "forwarded", linux.stderr);
    },
  );

  test("ssh-route-mac: the fixed socket follows the platform", async (t) => {
    const ctx = scratch(t);
    const mac = macShare(ctx);
    const linux = linuxShare();
    const env = { HOME: "/tmp/h", XDG_RUNTIME_DIR: "/tmp/x" };
    const fixed = (share, e) =>
      bashWith(path.join(share, "lib/route.sh"), "route_fixed_sock", e);

    assert.equal(
      fixed(mac, env).stdout.trim(),
      "/tmp/h/.cache/ssh-route/run/agent.sock",
    );
    assert.equal(fixed(mac, { ...env, HOME: "" }).stdout, "");
    assert.equal(
      fixed(linux, env).stdout.trim(),
      "/tmp/x/ssh-route/agent.sock",
    );

    const load = async (share) =>
      (await import(pathToFileURL(path.join(share, "lib/host.ts")).href))
        .fixedSocket;
    const macSocket = await load(mac);
    const linuxSocket = await load(linux);
    assert.equal(macSocket(env), "/tmp/h/.cache/ssh-route/run/agent.sock");
    assert.equal(macSocket({ ...env, HOME: "" }), undefined);
    assert.equal(macSocket({ XDG_RUNTIME_DIR: "/tmp/x" }), undefined);
    assert.equal(linuxSocket(env), "/tmp/x/ssh-route/agent.sock");
    assert.equal(linuxSocket({ HOME: "/tmp/h" }), undefined);
  });

  test(
    "ssh-route-mac: keys ssh takes its lock under the run directory on a Mac",
    {
      skip:
        (!realBun || !which("perl") || !hasAgent) &&
        "needs bun, perl and OpenSSH",
    },
    (t) => {
      const ctx = scratch(t);
      const home = path.join(ctx.root, "h");
      const xdg = path.join(ctx.root, "x");
      fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
      fs.mkdirSync(xdg);
      fs.symlinkSync(macShare(ctx), path.join(home, ".local/share/ssh-route"));
      fs.symlinkSync(
        path.join(shareSrc, "gh-auth"),
        path.join(home, ".local/share/gh-auth"),
      );
      const r = spawnSync(
        "bash",
        [path.join(home, ".local/share/ssh-route/keys-ssh.sh"), "lock"],
        {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            PATH: `${path.dirname(realBun)}:/usr/bin:/bin`,
            HOME: home,
            XDG_RUNTIME_DIR: xdg,
          },
        },
      );
      // lock may fail for lack of an agent; where the lock lives is the point.
      const lockDir = path.join(home, ".cache/ssh-route/run/sshk");
      assert.ok(fs.statSync(lockDir).isDirectory(), r.stderr);
      assert.equal(fs.statSync(lockDir).mode & 0o777, 0o700);
      assert.deepEqual(fs.readdirSync(xdg), []);
    },
  );

  test(
    "ssh-route-mac: keys ssh stops with 2 when route.sh is unreadable",
    {
      skip: !realBun && "needs bun",
    },
    (t) => {
      const ctx = scratch(t);
      const home = path.join(ctx.root, "h");
      const share = macShare(ctx);
      fs.rmSync(path.join(share, "lib/route.sh"));
      fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
      fs.symlinkSync(share, path.join(home, ".local/share/ssh-route"));
      const r = spawnSync(
        "bash",
        [path.join(home, ".local/share/ssh-route/keys-ssh.sh"), "lock"],
        {
          encoding: "utf8",
          timeout: 20_000,
          env: { PATH: `${path.dirname(realBun)}:/usr/bin:/bin`, HOME: home },
        },
      );
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /route\.sh/);
    },
  );

  test("ssh-route-mac: route_openssh names the system OpenSSH only on a Mac", (t) => {
    const ctx = scratch(t);
    const probe = "route_openssh ssh-add";
    assert.equal(
      bashWith(
        path.join(macShare(ctx), "lib/route.sh"),
        probe,
        {},
      ).stdout.trim(),
      "/usr/bin/ssh-add",
    );
    assert.equal(
      bashWith(
        path.join(linuxShare(), "lib/route.sh"),
        probe,
        {},
      ).stdout.trim(),
      "ssh-add",
    );
  });

  describe("the seam lines", () => {
    const EXPECTED = {
      "lib/route.sh": [
        "route_host_os=$(uname -s) # ssh-route-seam",
        "route_openssh_dir=/usr/bin # ssh-route-seam",
      ],
      "../../../dot_shell_common/updates/worker.sh": [
        "_ssh_route_os=$(uname -s) # ssh-route-seam",
      ],
      "lib/host.ts": [
        "export const HOST_PLATFORM: NodeJS.Platform = process.platform; // ssh-route-seam",
        'export const OPENSSH_DIR = "/usr/bin"; // ssh-route-seam',
      ],
    };
    const original = (rel) =>
      fs.readFileSync(path.join(shareSrc, "ssh-route", rel), "utf8");

    test("ssh-route-mac: the seam lines read nothing from the environment", () => {
      for (const [rel, want] of Object.entries(EXPECTED)) {
        const lines = seamLinesOf(original(rel));
        assert.deepEqual(lines, want, rel);
        for (const line of lines) {
          assert.ok(!/process\.env|\$\{|\$[A-Za-z_]/.test(line), line);
        }
      }
      // The OS is asked once, on the marked line.
      const code = (rel) =>
        original(rel)
          .split("\n")
          .filter((line) => !/^\s*(#|\/\/)/.test(line))
          .join("\n");
      assert.equal(code("lib/route.sh").match(/uname/g).length, 1);
      assert.equal(code("lib/host.ts").match(/process\.platform/g).length, 1);
      assert.equal(
        code("../../../dot_shell_common/updates/worker.sh").match(/uname/g)
          .length,
        1,
      );
    });

    test("ssh-route-mac: the copy helper refuses a different number of seam lines", () => {
      const text = original("lib/route.sh");
      const opts = { os: "linux" };
      assert.throws(() =>
        rewriteSeams("lib/route.sh", `${text}x # ssh-route-seam\n`, opts),
      );
      assert.throws(() =>
        rewriteSeams(
          "lib/route.sh",
          text.replace(" # ssh-route-seam", ""),
          opts,
        ),
      );
      assert.throws(() =>
        rewriteSeams(
          "lib/route.sh",
          text.replace(
            "/usr/bin # ssh-route-seam",
            "/opt/bin # ssh-route-seam",
          ),
          opts,
        ),
      );
    });
  });
});

// ---- git-ssh-route on a Mac ----

const gitSshRoute = path.resolve(
  import.meta.dirname,
  "../home/dot_local/bin/executable_git-ssh-route",
);

// A fake ssh: -G answers from FAKE_G_*; other calls are recorded (arguments
// NUL-separated, plus the agent socket the call saw) and exit with FAKE_EXIT.
// Every ssh call is logged, so a call that must not happen shows.
const FAKE_SSH = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_LOG/ssh.all"
for a in "$@"; do
  if [ "$a" = -G ]; then
    [ -n "\${FAKE_G_FAIL:-}" ] && exit 255
    [ -n "\${FAKE_G_HOSTNAME:-}" ] && { echo "hostname $FAKE_G_HOSTNAME"; exit 0; }
    exec /usr/bin/ssh "$@"
  fi
done
printf '%s\\0' "$@" > "$FAKE_LOG/ssh.args"
printf '%s' "\${SSH_AUTH_SOCK-<unset>}" > "$FAKE_LOG/ssh.sock"
exit "\${FAKE_EXIT:-0}"
`;
// A fake bun: prints the sign-in mode it is told to, and logs that it ran.
const FAKE_BUN = `#!/bin/bash
echo run >> "$FAKE_LOG/bun.log"
[ -n "\${FAKE_BUN_FAIL:-}" ] && exit 1
printf '%s\\n' "\${FAKE_MODE:-terminal}"
`;
// A fake timeout: expires the calls named by FAKE_TIMEOUT_ON (-G, sign-in).
const FAKE_TIMEOUT = `#!/bin/bash
shift
case "$*" in
  *" -G "*|"ssh -G"*) [ "\${FAKE_TIMEOUT_ON:-}" = g ] && exit 124 ;;
  *sign-in-mode*) [ "\${FAKE_TIMEOUT_ON:-}" = mode ] && exit 124 ;;
esac
exec "$@"
`;

function gitFixture(t, { bun = true } = {}) {
  const ctx = scratch(t);
  const root = ctx.root;
  const f = {
    ...ctx,
    home: path.join(root, "h"),
    bin: path.join(root, "b"),
    log: path.join(root, "l"),
    cfg: path.join(root, "ssh_config"),
  };
  for (const dir of [f.home, f.bin, f.log]) fs.mkdirSync(dir);
  const share = seamShare(path.join(root, "share"), { os: "darwin" });
  fs.mkdirSync(path.join(f.home, ".local/share"), { recursive: true });
  fs.symlinkSync(share, path.join(f.home, ".local/share/ssh-route"));
  const shims = path.join(f.home, ".local/share/mise/shims");
  if (bun) {
    fs.mkdirSync(shims, { recursive: true });
    fs.writeFileSync(path.join(shims, "bun"), FAKE_BUN, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(f.bin, "ssh"), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(path.join(f.bin, "timeout"), FAKE_TIMEOUT, { mode: 0o755 });
  // OpenSSH reads the real home's config unless told otherwise: every ssh
  // call, including `ssh -G` inside git-ssh-route, gets this one with -F.
  fs.writeFileSync(
    f.cfg,
    'Host *\n  IdentityAgent "/nonexistent/other.sock"\n  AddKeysToAgent yes\n',
  );
  f.run = (args, env = {}) => {
    const full = {
      HOME: f.home,
      PATH: `${f.bin}:/usr/bin:/bin`,
      FAKE_LOG: f.log,
      FAKE_G_HOSTNAME: "github.com",
      ...env,
    };
    for (const k of Object.keys(full))
      if (full[k] === undefined) delete full[k];
    return spawnSync("bash", [gitSshRoute, "-F", f.cfg, ...args], {
      env: full,
      encoding: "utf8",
      timeout: 10_000,
    });
  };
  f.fixedSock = path.join(f.home, ".cache/ssh-route/run/agent.sock");
  f.startFixed = (withKey) => {
    fs.mkdirSync(path.dirname(f.fixedSock), { recursive: true, mode: 0o700 });
    f.startAgent(f.fixedSock);
    if (withKey) {
      const key = path.join(root, "k");
      assert.equal(
        spawnSync("/usr/bin/ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-f",
          key,
        ]).status,
        0,
      );
      assert.equal(
        spawnSync("/usr/bin/ssh-add", [key], {
          env: { SSH_AUTH_SOCK: f.fixedSock },
        }).status,
        0,
      );
    }
  };
  f.sshArgs = () =>
    fs.existsSync(path.join(f.log, "ssh.args"))
      ? fs
          .readFileSync(path.join(f.log, "ssh.args"), "utf8")
          .split("\0")
          .slice(0, -1)
      : null;
  f.sshSock = () =>
    fs.existsSync(path.join(f.log, "ssh.sock"))
      ? fs.readFileSync(path.join(f.log, "ssh.sock"), "utf8")
      : null;
  f.bunRuns = () =>
    fs.existsSync(path.join(f.log, "bun.log"))
      ? fs
          .readFileSync(path.join(f.log, "bun.log"), "utf8")
          .split("\n")
          .filter(Boolean).length
      : 0;
  return f;
}

const ORIGINAL = "/nonexistent/original.sock";
const gitHost = [
  "-o",
  "BatchMode=yes",
  "git@github.com",
  "git-upload-pack 'x/y'",
];

describe("git-ssh-route on a Mac", needsAgent, () => {
  test("ssh-route-mac: only github.com uses the fixed agent", (t) => {
    for (const host of ["github.com", "GITHUB.COM"]) {
      const f = gitFixture(t);
      f.startFixed(true);
      const r = f.run(gitHost, {
        FAKE_G_HOSTNAME: host,
        SSH_AUTH_SOCK: ORIGINAL,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(f.sshSock(), f.fixedSock);
      const args = f.sshArgs();
      assert.ok(args.includes("IdentityAgent=SSH_AUTH_SOCK"), args.join("|"));
      assert.ok(args.includes("AddKeysToAgent=no"), args.join("|"));
      assert.deepEqual(args.slice(-4), gitHost);
      assert.equal(f.bunRuns(), 0, "a held key needs no sign-in decision");
    }
    for (const [name, env, extra] of [
      ["another host", { FAKE_G_HOSTNAME: "gitlab.example" }, []],
      ["ssh.github.com", { FAKE_G_HOSTNAME: "ssh.github.com" }, []],
      ["ssh -G fails", { FAKE_G_FAIL: "1" }, []],
      ["ssh -G times out", { FAKE_TIMEOUT_ON: "g" }, []],
    ]) {
      const f = gitFixture(t);
      f.startFixed(true);
      const r = f.run([...extra, ...gitHost], {
        ...env,
        SSH_AUTH_SOCK: ORIGINAL,
      });
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      assert.deepEqual(f.sshArgs(), ["-F", f.cfg, ...gitHost], name);
      assert.equal(f.sshSock(), ORIGINAL, name);
    }
    const f = gitFixture(t);
    f.startFixed(true);
    const withG = f.run(["-G", ...gitHost], { SSH_AUTH_SOCK: ORIGINAL });
    assert.equal(withG.status, 0, withG.stderr);
    const calls = fs
      .readFileSync(path.join(f.log, "ssh.all"), "utf8")
      .split("\n")
      .filter(Boolean);
    assert.equal(
      calls.length,
      1,
      "-G goes straight through, without an ssh -G of its own",
    );
  });

  test("ssh-route-mac: the route library comes from HOME only", (t) => {
    const f = gitFixture(t);
    f.startFixed(true);
    const marker = path.join(f.root, "sourced");
    const evil = path.join(f.root, "evil.sh");
    fs.writeFileSync(evil, `touch ${marker}\n`);
    const r = f.run(gitHost, { SSH_ROUTE_LIB: evil });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(marker), false);
  });

  test("ssh-route-mac: IdentityAgent and AddKeysToAgent are overridden", (t) => {
    const f = gitFixture(t);
    f.startFixed(true);
    const r = f.run(gitHost);
    assert.equal(r.status, 0, r.stderr);
    // The real ssh resolves what the recorded arguments mean under the test's
    // own configuration (-F), which sets both to something else.
    const resolved = spawnSync("/usr/bin/ssh", ["-G", ...f.sshArgs()], {
      encoding: "utf8",
    });
    assert.equal(resolved.status, 0, resolved.stderr);
    const value = (name) =>
      resolved.stdout
        .split("\n")
        .find((l) => l.startsWith(`${name} `))
        ?.slice(name.length + 1);
    // ssh takes the agent from the environment, which names the fixed socket.
    assert.equal(value("identityagent"), "SSH_AUTH_SOCK");
    assert.equal(f.sshSock(), f.fixedSock);
    assert.equal(value("addkeystoagent"), "false");
  });

  describe("without a key", () => {
    const emptyKinds = [
      ["an empty agent", (f) => f.startFixed(false)],
      ["no socket", () => {}],
    ];
    for (const [kind, prepare] of emptyKinds) {
      test(`ssh-route-mac: without a key (${kind}) the desk keeps 1Password and SSH fails with a hint`, (t) => {
        // The desk keeps 1Password: arguments and environment stay as they were.
        const app = gitFixture(t);
        prepare(app);
        const a = app.run(gitHost, {
          FAKE_MODE: "app",
          FAKE_EXIT: "255",
          SSH_AUTH_SOCK: ORIGINAL,
        });
        assert.equal(a.status, 255);
        assert.deepEqual(app.sshArgs(), ["-F", app.cfg, ...gitHost]);
        assert.equal(app.sshSock(), ORIGINAL);
        assert.equal(a.stderr, "");

        // A terminal: the fixed socket, and one hint line after a 255.
        const term = gitFixture(t);
        prepare(term);
        const b = term.run(gitHost, {
          FAKE_MODE: "terminal",
          FAKE_EXIT: "255",
          SSH_AUTH_SOCK: ORIGINAL,
        });
        assert.equal(b.status, 255);
        assert.equal(term.sshSock(), term.fixedSock);
        const lines = b.stderr.split("\n").filter(Boolean);
        assert.equal(lines.length, 1, b.stderr);
        assert.match(lines[0], /keys ssh unlock/);
        assert.doesNotMatch(lines[0], /systemctl/);

        for (const code of ["0", "1"]) {
          const quiet = gitFixture(t);
          prepare(quiet);
          const r = quiet.run(gitHost, {
            FAKE_MODE: "terminal",
            FAKE_EXIT: code,
          });
          assert.equal(r.status, Number(code));
          assert.equal(r.stderr, "", `exit ${code}`);
        }

        // Anything but a clear "app" counts as a terminal.
        for (const [name, env, opts] of [
          ["another word", { FAKE_MODE: "maybe" }, {}],
          ["bun fails", { FAKE_BUN_FAIL: "1" }, {}],
          ["the decision times out", { FAKE_TIMEOUT_ON: "mode" }, {}],
          ["bun is missing", {}, { bun: false }],
        ]) {
          const f = gitFixture(t, opts);
          prepare(f);
          const r = f.run(gitHost, {
            ...env,
            FAKE_EXIT: "255",
            SSH_AUTH_SOCK: ORIGINAL,
          });
          assert.equal(r.status, 255, name);
          assert.equal(f.sshSock(), f.fixedSock, name);
          assert.equal(r.stderr.split("\n").filter(Boolean).length, 1, name);
        }
      });
    }
  });

  test("ssh-route-mac: a network failure with a key gives no hint", (t) => {
    const f = gitFixture(t);
    f.startFixed(true);
    const r = f.run(gitHost, { FAKE_EXIT: "255" });
    assert.equal(r.status, 255);
    assert.equal(r.stderr, "");
  });
});
