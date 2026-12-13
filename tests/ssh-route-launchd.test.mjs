// The launchd side of ssh-route on a Mac that serves SSH: which machines get
// the job (ssh-route-mode), what the plist says, and what its start command
// does to the run directory. Templates are rendered with `chezmoi
// execute-template`; the start command runs against a throwaway HOME under
// /tmp with a throwaway ssh-agent that is stopped again. launchctl, the real
// home and the resident agents are never touched.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const homeSrc = path.join(import.meta.dirname, "../home");
const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;
const hasAgent = fs.existsSync("/usr/bin/ssh-agent");
const chezmoiOpts = { skip: !hasChezmoi && "needs chezmoi" };
const agentOpts = { skip: !hasAgent && "needs /usr/bin/ssh-agent" };

const WSL = "5.15.153.1-microsoft-standard-WSL2";
const LABEL = "com.berlysia.ssh-route.agent";
const PLIST_SOURCE = `Library/LaunchAgents/${LABEL}.plist.tmpl`;

function dataFor(platform, extra = {}) {
  const chezmoi = { os: platform, homeDir: "/Users/test" };
  if (platform === "wsl") {
    chezmoi.os = "linux";
    chezmoi.kernel = { osrelease: WSL };
  } else if (platform === "linux") {
    chezmoi.kernel = { osrelease: "6.1.0-generic" };
  }
  return { chezmoi, ...extra };
}

// Renders `input` against the real source tree.
function render(input, platform, extra) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "srl-")));
  try {
    fs.writeFileSync(path.join(root, "chezmoi.json"), "{}");
    return spawnSync(
      "chezmoi",
      [
        "execute-template",
        "--source",
        homeSrc,
        "--config",
        path.join(root, "chezmoi.json"),
        "--override-data",
        JSON.stringify(dataFor(platform, extra)),
      ],
      {
        input,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: root,
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_STATE_HOME: path.join(root, "state"),
        },
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const SERVER = { is_private_machine: true, mac_role: "server" };
const mode = (platform, extra) =>
  render('{{ includeTemplate "ssh-route-mode" . }}', platform, extra);
const plistText = (platform, extra) =>
  render(
    fs.readFileSync(path.join(homeSrc, PLIST_SOURCE), "utf8"),
    platform,
    extra,
  );

describe("ssh-route-mode", chezmoiOpts, () => {
  test("ssh-route-mode: the mode follows the platform and the Mac role", () => {
    const cases = [
      ["wsl", {}, "wsl"],
      ["darwin", SERVER, "mac-server"],
      ["darwin", { is_private_machine: true, mac_role: "desktop" }, "none"],
      ["darwin", { is_private_machine: true }, "none"],
      ["darwin", { is_private_machine: false, mac_role: "server" }, "none"],
      ["darwin", { mac_role: "server" }, "none"],
      ["linux", SERVER, "none"],
      ["windows", SERVER, "none"],
      // Not a Mac: the value is never looked at, so a bad one does not fail.
      ["linux", { is_private_machine: "false", mac_role: "server" }, "none"],
    ];
    for (const [platform, extra, want] of cases) {
      const r = mode(platform, extra);
      assert.equal(
        r.status,
        0,
        `${platform} ${JSON.stringify(extra)}: ${r.stderr}`,
      );
      assert.equal(
        r.stdout.trim(),
        want,
        `${platform} ${JSON.stringify(extra)}`,
      );
    }
    const bad = mode("darwin", {
      is_private_machine: "false",
      mac_role: "server",
    });
    assert.notEqual(bad.status, 0, bad.stdout);
  });
});

function xmlUnescape(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

// The start command: the third ProgramArguments string, run as `sh -c`.
function startCommand(text) {
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
    text,
  );
  assert.ok(args, "ProgramArguments");
  const strings = [...args[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map(
    (m) => xmlUnescape(m[1]),
  );
  assert.deepEqual(strings.slice(0, 2), ["/bin/sh", "-c"]);
  assert.equal(strings.length, 3);
  return strings[2];
}

describe("ssh-route-launchd", chezmoiOpts, () => {
  test("ssh-route-launchd: the plist runs the agent in the user domain with private paths", () => {
    const r = plistText("darwin", SERVER);
    assert.equal(r.status, 0, r.stderr);
    const text = r.stdout;
    const has = (pattern) => assert.match(text, pattern);
    has(new RegExp(`<key>Label</key>\\s*<string>${LABEL}</string>`));
    has(/<key>LimitLoadToSessionType<\/key>\s*<string>Background<\/string>/);
    has(/<key>KeepAlive<\/key>\s*<true\/>/);
    has(/<key>RunAtLoad<\/key>\s*<true\/>/);
    for (const limit of ["HardResourceLimits", "SoftResourceLimits"])
      has(
        new RegExp(
          `<key>${limit}</key>\\s*<dict>\\s*<key>Core</key>\\s*<integer>0</integer>`,
        ),
      );
    for (const key of ["StandardOutPath", "StandardErrorPath"])
      has(
        new RegExp(
          `<key>${key}</key>\\s*<string>/Users/test/Library/Logs/ssh-route-agent\\.log</string>`,
        ),
      );
    has(/<key>HOME<\/key>\s*<string>\/Users\/test<\/string>/);
    // HOME reaches the command through the environment only, never spliced in.
    const command = startCommand(text);
    assert.ok(!command.includes("/Users/test"), command);
    assert.match(command, /^umask 077$/m);
    assert.match(
      command,
      /exec \/usr\/bin\/ssh-agent -D -a "\$run\/agent\.sock"$/m,
    );
    const lint = spawnSync("plutil", ["-lint", "-"], {
      input: text,
      encoding: "utf8",
    });
    if (!lint.error) assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  });

  test("ssh-route-launchd: nothing is rendered outside a server Mac", () => {
    for (const [platform, extra] of [
      ["wsl", {}],
      ["linux", SERVER],
      ["windows", SERVER],
      ["darwin", { is_private_machine: true, mac_role: "desktop" }],
      ["darwin", { is_private_machine: false, mac_role: "server" }],
      ["darwin", {}],
    ]) {
      const r = plistText(platform, extra);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), "", `${platform} ${JSON.stringify(extra)}`);
    }
  });
});

// Runs the start command against a throwaway HOME. The agent it ends in is
// stopped whatever happens.
function startAgentIn(t, prepare, { home = "h" } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/sl-"));
  const homeDir = path.join(root, home);
  fs.mkdirSync(homeDir, { recursive: true });
  const run = path.join(homeDir, ".cache/ssh-route/run");
  const rendered = plistText("darwin", SERVER);
  assert.equal(rendered.status, 0, rendered.stderr);
  const command = startCommand(rendered.stdout);
  prepare({ root, home: homeDir, run });
  const child = spawn("/bin/sh", ["-c", command], {
    env: { PATH: "/usr/bin:/bin", HOME: homeDir },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  t.after(() => {
    child.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, home: homeDir, run, child, exited, stderr: () => stderr };
}

// Resolves null when the process is still running after `ms`: a guard that
// fails to stop the start command must fail the test, not hang it.
async function exitedWithin(exited, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([exited, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function socketAppears(file, exited) {
  for (let i = 0; i < 100; i++) {
    try {
      if (fs.statSync(file).isSocket()) return true;
    } catch {
      // not yet
    }
    const state = await exitedWithin(exited, 50);
    if (state !== null) return false;
  }
  return false;
}

describe(
  "ssh-route-launchd start command",
  { ...chezmoiOpts, ...agentOpts },
  () => {
    test("ssh-route-launchd: a loose run directory is tightened or the agent does not start", async (t) => {
      await t.test(
        "0777 directory becomes 0700 and the socket appears",
        async (t) => {
          const f = startAgentIn(t, ({ run }) => {
            fs.mkdirSync(run, { recursive: true });
            fs.chmodSync(run, 0o777);
          });
          assert.ok(
            await socketAppears(path.join(f.run, "agent.sock"), f.exited),
            f.stderr(),
          );
          assert.equal(fs.statSync(f.run).mode & 0o777, 0o700);
        },
      );

      await t.test(
        "a regular file named agent.sock is replaced by a socket",
        async (t) => {
          const f = startAgentIn(t, ({ run }) => {
            fs.mkdirSync(run, { recursive: true });
            fs.writeFileSync(path.join(run, "agent.sock"), "stale");
          });
          assert.ok(
            await socketAppears(path.join(f.run, "agent.sock"), f.exited),
            f.stderr(),
          );
        },
      );

      await t.test(
        "a HOME with a space and a quote still holds the socket",
        async (t) => {
          const f = startAgentIn(t, () => {}, { home: "my h'ome" });
          assert.ok(
            await socketAppears(path.join(f.run, "agent.sock"), f.exited),
            f.stderr(),
          );
          assert.ok(f.run.includes("my h'ome"));
        },
      );

      await t.test(
        "a symlinked parent is followed and the run directory is 0700",
        async (t) => {
          const f = startAgentIn(t, ({ root, home }) => {
            const elsewhere = path.join(root, "elsewhere");
            fs.mkdirSync(elsewhere);
            fs.mkdirSync(path.join(home, ".cache"));
            fs.symlinkSync(elsewhere, path.join(home, ".cache/ssh-route"));
          });
          assert.ok(
            await socketAppears(path.join(f.run, "agent.sock"), f.exited),
            f.stderr(),
          );
          assert.equal(fs.statSync(f.run).mode & 0o777, 0o700);
        },
      );

      await t.test(
        "a symlinked run directory: exit 1, no socket, the target untouched",
        async (t) => {
          const f = startAgentIn(t, ({ root, run }) => {
            const target = path.join(root, "target");
            fs.mkdirSync(target, { mode: 0o755 });
            fs.chmodSync(target, 0o755);
            fs.mkdirSync(path.dirname(run), { recursive: true });
            fs.symlinkSync(target, run);
          });
          const end = await exitedWithin(f.exited, 5000);
          assert.notEqual(end, null, "the start command kept running");
          assert.equal(end.code, 1, f.stderr());
          const target = path.join(f.root, "target");
          assert.deepEqual(fs.readdirSync(target), []);
          assert.equal(fs.statSync(target).mode & 0o777, 0o755);
        },
      );

      await t.test("a file where the parent should be: exit 1", async (t) => {
        const f = startAgentIn(t, ({ home }) => {
          fs.mkdirSync(path.join(home, ".cache"));
          fs.writeFileSync(path.join(home, ".cache/ssh-route"), "file");
        });
        const end = await exitedWithin(f.exited, 5000);
        assert.notEqual(end, null, "the start command kept running");
        assert.equal(end.code, 1, f.stderr());
        assert.equal(
          fs.statSync(path.join(f.home, ".cache/ssh-route")).isFile(),
          true,
        );
      });
    });
  },
);

// The two chezmoi scripts that register and restart the job. launchctl is a
// fake that keeps "registered" as a file, so the real launchd is never called.
const ENABLE = ".chezmoiscripts/run_after_enable-ssh-route-launchd.sh.tmpl";
const RESTART =
  ".chezmoiscripts/run_onchange_after_restart-ssh-route-launchd.sh.tmpl";

const FAKE_LAUNCHCTL = `#!/bin/sh
echo "$*" >> "$HOME/launchctl.log"
case "$1" in
  print) [ -e "$HOME/registered" ] && exit 0; exit 113 ;;
  bootstrap) [ -n "$FAKE_BOOTSTRAP_EXIT" ] && exit "$FAKE_BOOTSTRAP_EXIT"; : > "$HOME/registered"; exit 0 ;;
  bootout) rm -f "$HOME/registered"; exit 0 ;;
esac
exit 64
`;

function runScript(
  t,
  template,
  { registered = false, plist = true, env = {}, gitconfig = null } = {},
) {
  const rendered = render(
    fs.readFileSync(path.join(homeSrc, template), "utf8"),
    "darwin",
    SERVER,
  );
  assert.equal(rendered.status, 0, rendered.stderr);
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/ss-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const home = path.join(root, "h");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, "Library/LaunchAgents"), { recursive: true });
  fs.writeFileSync(path.join(bin, "launchctl"), FAKE_LAUNCHCTL, {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  if (plist)
    fs.writeFileSync(
      path.join(home, `Library/LaunchAgents/${LABEL}.plist`),
      "x",
    );
  if (registered) fs.writeFileSync(path.join(home, "registered"), "");
  if (gitconfig !== null)
    fs.writeFileSync(path.join(home, ".gitconfig"), gitconfig);
  const r = spawnSync("bash", ["-c", rendered.stdout], {
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...env },
  });
  const log = path.join(home, "launchctl.log");
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
    : [];
  return {
    r,
    calls,
    bootstraps: calls.filter((c) => c.startsWith("bootstrap")),
  };
}

describe("ssh-route-launchd scripts", chezmoiOpts, () => {
  test("ssh-route-launchd: the enable and restart scripts act only on a server Mac", (t) => {
    const missing = runScript(t, ENABLE);
    assert.equal(missing.r.status, 0, missing.r.stderr);
    assert.equal(missing.bootstraps.length, 1, missing.calls.join("\n"));
    assert.match(
      missing.bootstraps[0],
      /^bootstrap user\/\d+ \S+ssh-route\.agent\.plist$/,
    );

    const there = runScript(t, ENABLE, { registered: true });
    assert.equal(there.r.status, 0, there.r.stderr);
    assert.equal(there.bootstraps.length, 0);

    const failing = runScript(t, ENABLE, { env: { FAKE_BOOTSTRAP_EXIT: "5" } });
    assert.equal(failing.r.status, 0, "a failed bootstrap only warns");
    assert.match(failing.r.stderr, /WARNING/);

    const noPlist = runScript(t, ENABLE, { plist: false });
    assert.equal(noPlist.r.status, 0);
    assert.equal(noPlist.bootstraps.length, 0);

    for (const template of [ENABLE, RESTART]) {
      for (const [platform, extra] of [
        ["wsl", {}],
        ["linux", SERVER],
        ["darwin", { is_private_machine: true, mac_role: "desktop" }],
        ["darwin", {}],
      ]) {
        const r = render(
          fs.readFileSync(path.join(homeSrc, template), "utf8"),
          platform,
          extra,
        );
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout.trim(), "", `${template} ${platform}`);
      }
    }
  });

  test("ssh-route-launchd: the restart script reloads a registered job and says the keys are gone", (t) => {
    const there = runScript(t, RESTART, { registered: true });
    assert.equal(there.r.status, 0, there.r.stderr);
    assert.ok(
      there.calls.some((c) => c.startsWith("bootout")),
      there.calls.join("\n"),
    );
    assert.equal(there.bootstraps.length, 1);
    assert.match(there.r.stdout, /keys ssh unlock/);

    const none = runScript(t, RESTART);
    assert.equal(none.r.status, 0, none.r.stderr);
    assert.equal(none.bootstraps.length, 0);
    assert.doesNotMatch(none.r.stdout, /keys ssh unlock/);
  });

  test("ssh-route-launchd: the enable script says what to do next until git uses the dispatcher", (t) => {
    const line = /^\[ssh-route\] next: keys ssh unlock, .*apply once more/m;
    for (const [name, gitconfig] of [
      ["plain ssh", '[core]\n  sshCommand = "ssh"\n'],
      ["no gitconfig", null],
    ]) {
      const { r } = runScript(t, ENABLE, { gitconfig });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim().split("\n").length, 1, name);
      assert.match(r.stdout, line, name);
    }
    const done = runScript(t, ENABLE, {
      gitconfig:
        '[core]\n  sshCommand = "/Users/test/.local/bin/git-ssh-route"\n',
    });
    assert.equal(done.r.stdout, "");
  });
});
