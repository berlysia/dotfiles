// The macOS branches of ssh-route, run from copies of the sources whose seam
// lines say "Darwin" (tests/lib/ssh-route-seam.mjs), so that they are checked
// on a Linux CI host too. HOME, XDG and PATH are isolated; the only agent is
// one this test starts on a short /tmp socket and stops again.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  linuxShare,
  rewriteSeams,
  seamLinesOf,
  shareSrc,
} from "./lib/ssh-route-seam.mjs";
import {
  bashWith,
  hasAgent,
  macShare,
  needsAgent,
  realBun,
  scratch,
  which,
} from "./lib/ssh-route-mac-fixture.mjs";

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
      // launchd finds a job by user id, not by HOME: with the real launchctl,
      // lock would restart this user's live agent and drop its keys.
      const bin = path.join(ctx.root, "b");
      const calls = path.join(ctx.root, "launchctl.log");
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, "launchctl"),
        `#!/bin/sh\necho "$*" >> "${calls}"\nexit 113\n`,
        { mode: 0o755 },
      );
      const r = spawnSync(
        "bash",
        [path.join(home, ".local/share/ssh-route/keys-ssh.sh"), "lock"],
        {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            PATH: `${bin}:${path.dirname(realBun)}:/usr/bin:/bin`,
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
      assert.match(fs.readFileSync(calls, "utf8"), /^print user\/\d+\//);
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
      "../../../dot_shell_common/ssh_route_status.sh": [
        "_ssh_route_os=$(uname -s) # ssh-route-seam",
      ],
      "../../../dot_shell_common/prompt/auth_status.sh": [
        "_PROMPT_AUTH_OS=$(uname -s) # ssh-route-seam",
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
      for (const file of [
        "updates/worker.sh",
        "ssh_route_status.sh",
        "prompt/auth_status.sh",
      ]) {
        assert.equal(
          code(`../../../dot_shell_common/${file}`).match(/uname/g).length,
          1,
          file,
        );
      }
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

// ---- the check before apply ----

const darwinCheck = path.resolve(
  import.meta.dirname,
  "../home/.chezmoiscripts/run_before_20-check-ssh-agent-darwin.sh.tmpl",
);
const chezmoiBin = which("chezmoi");

// Renders the check as a Mac of the given role and runs it without a terminal.
function runDarwinCheck(t, { role, withKey }) {
  const ctx = scratch(t);
  const home = path.join(ctx.root, "h");
  const run = path.join(home, ".cache/ssh-route/run");
  fs.mkdirSync(run, { recursive: true, mode: 0o700 });
  const share = macShare(ctx);
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(share, path.join(home, ".local/share/ssh-route"));
  const sock = ctx.startAgent(path.join(run, "agent.sock"));
  if (withKey) {
    const key = path.join(ctx.root, "k");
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
      spawnSync("/usr/bin/ssh-add", [key], { env: { SSH_AUTH_SOCK: sock } })
        .status,
      0,
    );
  }
  const config = path.join(ctx.root, "chezmoi.json");
  fs.writeFileSync(config, "{}");
  const rendered = spawnSync(
    chezmoiBin,
    [
      "execute-template",
      "--source",
      path.resolve(import.meta.dirname, "../home"),
      "--config",
      config,
      "--override-data",
      JSON.stringify({
        chezmoi: { os: "darwin", homeDir: home },
        is_private_machine: true,
        mac_role: role,
      }),
    ],
    {
      input: fs.readFileSync(darwinCheck, "utf8"),
      encoding: "utf8",
      env: { HOME: home, PATH: process.env.PATH },
    },
  );
  assert.equal(rendered.status, 0, rendered.stderr);
  const script = path.join(ctx.root, "check.sh");
  fs.writeFileSync(script, rendered.stdout);
  const r = spawnSync("bash", [script], {
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin",
      SSH_AUTH_SOCK: path.join(ctx.root, "none.sock"),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stderr;
}

describe(
  "the check before apply",
  { skip: !(hasAgent && chezmoiBin) && "needs chezmoi and OpenSSH" },
  () => {
    test("check-ssh-agent-darwin: a held fixed key counts as a ready agent", (t) => {
      // Externals not cloned, the caller's agent has no key.
      assert.equal(runDarwinCheck(t, { role: "server", withKey: true }), "");
      const without = runDarwinCheck(t, { role: "server", withKey: false });
      assert.match(without, /No SSH agent with a key/);
      // A Mac that is not a server never counts the fixed agent.
      assert.match(
        runDarwinCheck(t, { role: "desktop", withKey: true }),
        /No SSH agent with a key/,
      );
    });
  },
);

// ---- the ssh_config snippet for a direct ssh ----

const snippetSource = path.resolve(
  import.meta.dirname,
  "../home/dot_config/private_ssh-route/ssh_config",
);
const OTHER = "/nonexistent/other-agent.sock";

// A home with the Mac copy of the sources, the snippet with %d replaced by it
// (ssh expands %d from the user database, which a test cannot change), and a
// config that reads the snippet before a different IdentityAgent.
function snippetFixture(t, { routeLib = true } = {}) {
  const ctx = scratch(t);
  const home = path.join(ctx.root, "h");
  const run = path.join(home, ".cache/ssh-route/run");
  fs.mkdirSync(run, { recursive: true, mode: 0o700 });
  if (routeLib) {
    fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
    fs.symlinkSync(macShare(ctx), path.join(home, ".local/share/ssh-route"));
  }
  const snippet = path.join(ctx.root, "snippet");
  fs.writeFileSync(
    snippet,
    fs.readFileSync(snippetSource, "utf8").replaceAll("%d", home),
  );
  const config = path.join(ctx.root, "config");
  fs.writeFileSync(
    config,
    `Include ${snippet}\nHost *\n  IdentityAgent ${OTHER}\n`,
  );
  const sock = path.join(run, "agent.sock");
  return {
    ...ctx,
    home,
    sock,
    loadKey() {
      const key = path.join(ctx.root, "k");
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
        spawnSync("/usr/bin/ssh-add", [key], { env: { SSH_AUTH_SOCK: sock } })
          .status,
        0,
      );
    },
    // The IdentityAgent that `ssh -G host` settles on, and how long it took.
    identityAgent(host) {
      const start = performance.now();
      const r = spawnSync("/usr/bin/ssh", ["-T", "-F", config, "-G", host], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", HOME: home },
        timeout: 15_000,
      });
      assert.equal(r.status, 0, r.stderr);
      // The check prints nothing, whatever it finds.
      assert.equal(r.stderr, "", host);
      for (const line of r.stdout.split("\n").filter(Boolean))
        // `ssh -G` prints lower-case keys, and one mixed-case key of its own.
        assert.match(
          line,
          /^([a-z0-9]+|canonicalizePermittedcnames)( |$)/,
          `stray output: ${line}`,
        );
      const value = r.stdout
        .split("\n")
        .find((line) => line.startsWith("identityagent "))
        ?.slice("identityagent ".length);
      return { value, ms: performance.now() - start };
    },
  };
}

describe("the ssh_config snippet", needsAgent, () => {
  test("ssh-route-mac: the ssh_config snippet applies to github.com only while a key is held", (t) => {
    const held = snippetFixture(t);
    held.startAgent(held.sock);
    held.loadKey();
    assert.equal(held.identityAgent("github.com").value, held.sock);
    // Other hosts, and the other name of GitHub, keep what comes after.
    assert.equal(held.identityAgent("example.com").value, OTHER);
    assert.equal(held.identityAgent("ssh.github.com").value, OTHER);

    const empty = snippetFixture(t);
    empty.startAgent(empty.sock);
    assert.equal(empty.identityAgent("github.com").value, OTHER);

    const none = snippetFixture(t);
    assert.equal(none.identityAgent("github.com").value, OTHER);

    // A key is there but route.sh is not: no.
    const noLib = snippetFixture(t, { routeLib: false });
    noLib.startAgent(noLib.sock);
    noLib.loadKey();
    assert.equal(noLib.identityAgent("github.com").value, OTHER);
  });

  test("ssh-route-mac: an agent that never answers does not hold ssh up", (t) => {
    const f = snippetFixture(t);
    // A listener that accepts connections and never answers.
    const server = spawn(
      "perl",
      [
        "-e",
        "use IO::Socket::UNIX; my $s = IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 5) or die; my @c; while (my $c = $s->accept) { push @c, $c }",
        f.sock,
      ],
      { stdio: "ignore" },
    );
    t.after(() => server.kill("SIGKILL"));
    for (let i = 0; i < 100 && !fs.existsSync(f.sock); i += 1)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    assert.ok(fs.existsSync(f.sock), "the listener did not start");
    const r = f.identityAgent("github.com");
    assert.equal(r.value, OTHER);
    assert.ok(r.ms < 4000, `took ${r.ms} ms`);
  });

  test("ssh-route-mac: the snippet names the home directory by %d only", () => {
    const text = fs.readFileSync(snippetSource, "utf8");
    const code = text
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n");
    assert.match(code, /%d/);
    assert.doesNotMatch(code, /~|\$HOME/);
    // Only %d is an ssh token: any other percent sign would be expanded by ssh.
    assert.equal(code.match(/%[^d]/g), null);
  });
});
