// Shared pieces of the ssh-route macOS tests: a scratch root with throwaway
// agents, and a git-ssh-route fixture whose OS and OpenSSH directory come from
// the seam lines (tests/lib/ssh-route-seam.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { seamShare } from "./ssh-route-seam.mjs";

export const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
export const realBun = which("bun");
export const hasAgent =
  fs.existsSync("/usr/bin/ssh-agent") &&
  fs.existsSync("/usr/bin/ssh-add") &&
  fs.existsSync("/usr/bin/ssh-keygen");
export const needsAgent = { skip: !hasAgent && "needs OpenSSH in /usr/bin" };

// A short root under /tmp: unix socket paths are limited to about 100 bytes.
export function scratch(t) {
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

export const macShare = (ctx, name = "mac") =>
  seamShare(path.join(ctx.root, name), { os: "darwin" });

export function bashWith(routeLib, script, env) {
  return spawnSync("bash", ["-c", `. "${routeLib}"; ${script}`], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", ...env },
  });
}

// ---- git-ssh-route on a Mac ----

export const gitSshRoute = path.resolve(
  import.meta.dirname,
  "../../home/dot_local/bin/executable_git-ssh-route",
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

// The fakes are written once per test file and shared by its fixtures: a script
// that is new to the machine costs its first run a few hundred milliseconds
// (measured on macOS), which per-test copies would pay every time.
let tools;
function sharedTools() {
  if (tools) return tools;
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/smt-"));
  process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
  const opensshDir = path.join(root, "openssh");
  const bin = path.join(root, "b");
  fs.mkdirSync(opensshDir);
  fs.mkdirSync(bin);
  // The Mac branch runs the OpenSSH of the seam's directory, not a PATH ssh.
  for (const tool of ["ssh-add", "ssh-keygen"]) {
    fs.symlinkSync(`/usr/bin/${tool}`, path.join(opensshDir, tool));
  }
  fs.writeFileSync(path.join(opensshDir, "ssh"), FAKE_SSH, { mode: 0o755 });
  // A different ssh first on PATH: it must never run.
  fs.writeFileSync(
    path.join(bin, "ssh"),
    '#!/bin/bash\necho run >> "$FAKE_LOG/path-ssh.log"\nexit 99\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(bin, "timeout"), FAKE_TIMEOUT, { mode: 0o755 });
  const bunShim = path.join(root, "bun");
  fs.writeFileSync(bunShim, FAKE_BUN, { mode: 0o755 });
  // OpenSSH reads the real home's config unless told otherwise: every ssh
  // call, including `ssh -G` inside git-ssh-route, gets this one with -F.
  const cfg = path.join(root, "ssh_config");
  fs.writeFileSync(
    cfg,
    'Host *\n  IdentityAgent "/nonexistent/other.sock"\n  AddKeysToAgent yes\n',
  );
  const share = seamShare(path.join(root, "share"), {
    os: "darwin",
    opensshDir,
  });
  tools = { root, opensshDir, bin, bunShim, cfg, share };
  return tools;
}

export function gitFixture(t, { bun = true } = {}) {
  const ctx = scratch(t);
  const root = ctx.root;
  const tools = sharedTools();
  const f = {
    ...ctx,
    home: path.join(root, "h"),
    bin: tools.bin,
    log: path.join(root, "l"),
    cfg: tools.cfg,
    opensshDir: tools.opensshDir,
  };
  for (const dir of [f.home, f.log]) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(f.home, ".local/share"), { recursive: true });
  fs.symlinkSync(tools.share, path.join(f.home, ".local/share/ssh-route"));
  if (bun) {
    const shims = path.join(f.home, ".local/share/mise/shims");
    fs.mkdirSync(shims, { recursive: true });
    fs.symlinkSync(tools.bunShim, path.join(shims, "bun"));
  }
  f.pathSshRuns = () =>
    fs.existsSync(path.join(f.log, "path-ssh.log"))
      ? fs.readFileSync(path.join(f.log, "path-ssh.log"), "utf8")
      : "";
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

export const ORIGINAL = "/nonexistent/original.sock";
export const gitHost = [
  "-o",
  "BatchMode=yes",
  "git@github.com",
  "git-upload-pack 'x/y'",
];
