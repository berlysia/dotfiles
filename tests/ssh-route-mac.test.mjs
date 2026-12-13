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
