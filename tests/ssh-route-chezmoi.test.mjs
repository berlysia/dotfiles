// How ssh-route is deployed: the gitconfig templates switch git to the
// dispatchers only on WSL and only once they are on disk, the unit and the key
// list template are shaped as the scripts expect, and nothing of it reaches a
// machine that is not WSL. Templates are rendered with `chezmoi
// execute-template` and the deploy is run as `chezmoi apply` into an isolated
// HOME and destination; the real home is never touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { pathToFileURL } from "node:url";
import { linuxShare } from "./lib/ssh-route-seam.mjs";

// The Linux copy: the unit file this test reads is the Linux one.
const { fixedSocket } = await import(
  pathToFileURL(path.join(linuxShare(), "sshk.ts")).href
);

const homeSrc = path.join(import.meta.dirname, "../home");
const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;
const opts = { skip: !hasChezmoi && "needs chezmoi" };

const WSL = "5.15.153.1-microsoft-standard-WSL2";
const LINUX = "6.1.0-generic";
const USER = { name: "u", email: "e@example.com", git: { signingkey: "key" } };
const WINDOWS_SIGNER =
  "/mnt/c/Users/u/AppData/Local/Microsoft/WindowsApps/op-ssh-sign-wsl.exe";

function makeRoot(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function isolatedEnv(root, home, extraPath = "") {
  return {
    PATH: extraPath ? `${extraPath}:${process.env.PATH}` : process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
  };
}

function platformData(platform, home, extra = {}) {
  const chezmoi = { os: platform, homeDir: home };
  if (platform === "wsl") {
    chezmoi.os = "linux";
    chezmoi.kernel = { osrelease: WSL };
  } else if (platform === "linux") {
    chezmoi.kernel = { osrelease: LINUX };
  }
  return { chezmoi, user: USER, ...extra };
}

// Renders one template of the real source tree. `home` plays the destination:
// the templates look for the deployed dispatchers under it.
function renderTemplate(template, platform, home) {
  const root = makeRoot("ssh-route-render-");
  try {
    const config = path.join(root, "chezmoi.json");
    fs.writeFileSync(config, "{}");
    const result = spawnSync(
      "chezmoi",
      [
        "execute-template",
        "--source",
        homeSrc,
        "--config",
        config,
        "--override-data",
        JSON.stringify(platformData(platform, home)),
      ],
      {
        input: fs.readFileSync(path.join(homeSrc, template), "utf8"),
        encoding: "utf8",
        env: isolatedEnv(root, root),
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A destination home holding (or not) what the second apply looks for.
function deployedHome(root, { bin = true, exec = true, lib = true } = {}) {
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local/share/ssh-route/lib"), {
    recursive: true,
  });
  if (bin)
    for (const name of ["git-ssh-route", "git-sign-route"]) {
      const file = path.join(home, ".local/bin", name);
      fs.writeFileSync(file, "#!/bin/sh\n");
      fs.chmodSync(file, exec ? 0o755 : 0o644);
    }
  if (lib)
    fs.writeFileSync(
      path.join(home, ".local/share/ssh-route/lib/route.sh"),
      "# route\n",
    );
  return home;
}

const sshCommandLine = (text) =>
  text.split("\n").find((line) => line.includes("sshCommand"));
const signerLine = (text) =>
  text.split("\n").find((line) => line.includes("program"));

function renderBoth(platform, home) {
  return {
    git: renderTemplate("dot_gitconfig.tmpl", platform, home),
    sign: renderTemplate("dot_gitconfig_gpg_ssh.tmpl", platform, home),
  };
}

describe("gitconfig switches to the dispatchers", opts, () => {
  test("on WSL with nothing deployed yet, both keep today's values", () => {
    const root = makeRoot("ssh-route-gc-");
    try {
      const home = deployedHome(root, { bin: false, lib: false });
      const { git, sign } = renderBoth("wsl", home);
      assert.equal(sshCommandLine(git), '  sshCommand = "ssh"');
      assert.equal(signerLine(sign), `  program = "${WINDOWS_SIGNER}"`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("on WSL with the dispatchers and route.sh deployed, both use the dispatchers", () => {
    const root = makeRoot("ssh-route-gc-");
    try {
      const home = deployedHome(root);
      const { git, sign } = renderBoth("wsl", home);
      assert.equal(
        sshCommandLine(git),
        `  sshCommand = "${home}/.local/bin/git-ssh-route"`,
      );
      assert.equal(
        signerLine(sign),
        `  program = "${home}/.local/bin/git-sign-route"`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("on WSL a dispatcher without the execute bit keeps today's values", () => {
    const root = makeRoot("ssh-route-gc-");
    try {
      const home = deployedHome(root, { exec: false });
      const { git, sign } = renderBoth("wsl", home);
      assert.equal(sshCommandLine(git), '  sshCommand = "ssh"');
      assert.equal(signerLine(sign), `  program = "${WINDOWS_SIGNER}"`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("on WSL without route.sh the dispatchers are not used", () => {
    const root = makeRoot("ssh-route-gc-");
    try {
      const home = deployedHome(root, { lib: false });
      const { git, sign } = renderBoth("wsl", home);
      assert.equal(sshCommandLine(git), '  sshCommand = "ssh"');
      assert.equal(signerLine(sign), `  program = "${WINDOWS_SIGNER}"`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Expected text is written out here, not read from the previous commit.
  const SIGN_BY_PLATFORM = {
    linux: '[gpg "ssh"]\n',
    darwin:
      '[gpg "ssh"]\n  program = "/Applications/1Password.app/Contents/MacOS/op-ssh-sign"\n',
    windows:
      '[gpg "ssh"]\n  program = "C:/Users/u/AppData/Local/Microsoft/WindowsApps/op-ssh-sign.exe"\n',
  };
  const SSH_BY_PLATFORM = {
    linux: '  sshCommand = "ssh"',
    darwin: '  sshCommand = "ssh"',
    windows: '  sshCommand = "C:/Windows/System32/OpenSSH/ssh.exe"',
  };
  for (const platform of ["linux", "darwin", "windows"]) {
    test(`on ${platform} the output ignores deployed dispatchers`, () => {
      const root = makeRoot("ssh-route-gc-");
      try {
        // Fully deployed, so only the platform condition can keep them out.
        const home = deployedHome(root);
        const { git, sign } = renderBoth(platform, home);
        assert.equal(sign, SIGN_BY_PLATFORM[platform]);
        assert.equal(sshCommandLine(git), SSH_BY_PLATFORM[platform]);
        assert.ok(!git.includes("ssh-route"));
        assert.ok(!git.includes("git-sign-route"));
        assert.ok(!sign.includes("ssh-route"));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

// The sources a deploy of ssh-route needs, copied into a scratch source tree.
const SSH_ROUTE_SOURCES = [
  ".chezmoiignore",
  ".chezmoitemplates/is-wsl",
  ".chezmoitemplates/script-path.sh",
  "dot_local/share/ssh-route/keys-ssh.sh",
  "dot_local/bin/executable_git-ssh-route",
  "dot_local/bin/executable_git-sign-route",
  "dot_local/share/ssh-route/sshk.ts",
  "dot_local/share/ssh-route/lib/keys.ts",
  "dot_local/share/ssh-route/lib/host.ts",
  "dot_local/share/ssh-route/sign-in-mode.ts",
  "dot_local/share/ssh-route/lib/route.sh",
  "dot_local/share/gh-auth/lib/onepassword.ts",
  "dot_config/private_ssh-route/create_private_keys",
  "dot_config/systemd/user/ssh-route-agent.service",
  "dot_shell_common/ssh_route_status.sh",
  ".chezmoiscripts/run_after_enable-ssh-route-agent.sh.tmpl",
  // Files for the Mac server, not deployed anywhere yet.
  "dot_local/share/ssh-route/github_known_hosts",
  ".chezmoitemplates/ssh-route-mode",
  ".chezmoitemplates/gh-auth-launchd-domain",
  "Library/LaunchAgents/com.berlysia.ssh-route.agent.plist.tmpl",
  ".chezmoiscripts/run_after_enable-ssh-route-launchd.sh.tmpl",
  ".chezmoiscripts/run_onchange_after_restart-ssh-route-launchd.sh.tmpl",
];

function applyFixture(platform, extraData = {}) {
  const root = makeRoot("ssh-route-apply-");
  const src = path.join(root, "src");
  const dst = path.join(root, "dst");
  const bin = path.join(root, "bin");
  fs.mkdirSync(dst);
  fs.mkdirSync(bin);
  for (const rel of SSH_ROUTE_SOURCES) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.copyFileSync(path.join(homeSrc, rel), path.join(src, rel));
  }
  // A systemd user instance that logs what it is asked to do.
  writeFakeBin(
    path.join(bin, "systemctl"),
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/systemctl.log"\nexit 0\n',
  );
  // A launchd that logs what it is asked to do; the real one is never reached.
  writeFakeBin(
    path.join(bin, "launchctl"),
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/launchctl.log"\nexit 0\n',
  );
  const config = path.join(root, "chezmoi.json");
  fs.writeFileSync(config, "{}");
  const apply = () =>
    spawnSync(
      "chezmoi",
      [
        "apply",
        "--source",
        src,
        "--destination",
        dst,
        "--config",
        config,
        "--override-data",
        JSON.stringify(platformData(platform, dst, extraData)),
      ],
      {
        encoding: "utf8",
        env: isolatedEnv(root, dst, bin),
        timeout: 20_000,
      },
    );
  return {
    root,
    dst,
    apply,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const ROUTE_TARGETS = [
  ".local/share/ssh-route/keys-ssh.sh",
  ".local/bin/git-ssh-route",
  ".local/bin/git-sign-route",
  ".local/share/ssh-route/sshk.ts",
  ".local/share/ssh-route/lib/keys.ts",
  ".local/share/ssh-route/lib/host.ts",
  ".local/share/ssh-route/sign-in-mode.ts",
  ".local/share/ssh-route/lib/route.sh",
  ".config/ssh-route/keys",
  ".config/systemd/user/ssh-route-agent.service",
  ".shell_common/ssh_route_status.sh",
];

// Files that exist for the Mac server and reach no machine until the plan that
// switches the destination on.
const NOT_YET_DEPLOYED = [
  ".local/share/ssh-route/github_known_hosts",
  "Library/LaunchAgents/com.berlysia.ssh-route.agent.plist",
];

describe("deploying ssh-route", opts, () => {
  const MAC_SERVER = { is_private_machine: true, mac_role: "server" };
  for (const [platform, data] of [
    ["wsl", {}],
    ["linux", {}],
    ["darwin", MAC_SERVER],
    ["windows", {}],
  ]) {
    test(`the new ssh-route files are deployed to no platform yet: ${platform}`, (t) => {
      const f = applyFixture(platform, data);
      t.after(f.cleanup);
      const result = f.apply();
      assert.equal(result.status, 0, result.stderr);
      for (const target of NOT_YET_DEPLOYED)
        assert.equal(fs.existsSync(path.join(f.dst, target)), false, target);
      // Nor do the launchd scripts run.
      assert.equal(fs.existsSync(path.join(f.dst, "launchctl.log")), false);
    });
  }

  for (const platform of ["linux", "darwin", "windows"]) {
    test(`a ${platform} host gets none of it`, (t) => {
      const f = applyFixture(platform);
      t.after(f.cleanup);
      const result = f.apply();
      assert.equal(result.status, 0, result.stderr);
      for (const target of ROUTE_TARGETS)
        assert.equal(fs.existsSync(path.join(f.dst, target)), false, target);
      assert.equal(fs.existsSync(path.join(f.dst, ".config/ssh-route")), false);
      assert.equal(fs.existsSync(path.join(f.dst, "systemctl.log")), false);
    });
  }

  test("a WSL host gets all of it, including what keys ssh imports", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    for (const target of [
      ...ROUTE_TARGETS,
      ".local/share/gh-auth/lib/onepassword.ts",
    ])
      assert.ok(fs.existsSync(path.join(f.dst, target)), target);
  });

  test("the key list is private, and an existing one is never overwritten", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    assert.equal(f.apply().status, 0);
    const dir = path.join(f.dst, ".config/ssh-route");
    const keys = path.join(dir, "keys");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(keys).mode & 0o777, 0o600);
    const lines = fs.readFileSync(keys, "utf8").split("\n").filter(Boolean);
    assert.ok(lines.length > 0 && lines.every((line) => line.startsWith("#")));
    const mine = "ssh-ed25519 AAAAC3Nza-fixture me@example.com\n";
    fs.writeFileSync(keys, mine);
    assert.equal(f.apply().status, 0);
    assert.equal(fs.readFileSync(keys, "utf8"), mine);
  });

  test("the enable script starts the unit and tells the user to apply once more", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    fs.writeFileSync(
      path.join(f.dst, ".gitconfig"),
      '[core]\n  sshCommand = "ssh"\n',
    );
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    const log = fs.readFileSync(path.join(f.dst, "systemctl.log"), "utf8");
    assert.match(log, /^--user daemon-reload$/m);
    assert.match(log, /^--user enable --now ssh-route-agent\.service$/m);
    assert.match(
      result.stdout,
      /^\[ssh-route\] run chezmoi apply once more to switch git to the Linux ssh-agent$/m,
    );
  });

  test("the enable script stays quiet once git already uses the dispatcher", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    fs.writeFileSync(
      path.join(f.dst, ".gitconfig"),
      `[core]\n  sshCommand = "${f.dst}/.local/bin/git-ssh-route"\n`,
    );
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes("run chezmoi apply once more"));
  });

  test("without a systemd user instance the enable script warns and exits 0", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    writeFakeBin(path.join(f.root, "bin", "systemctl"), "#!/bin/sh\nexit 1\n");
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stderr,
      /\[ssh-route\] WARNING: no systemd user instance/,
    );
  });
});

describe("the unit", () => {
  const unit = fs.readFileSync(
    path.join(homeSrc, "dot_config/systemd/user/ssh-route-agent.service"),
    "utf8",
  );
  const lines = unit.split("\n");

  test("keeps keys private and limited", () => {
    assert.ok(lines.includes("LimitCORE=0"));
    assert.ok(lines.includes("RuntimeDirectory=ssh-route"));
    assert.ok(lines.includes("RuntimeDirectoryMode=0700"));
    assert.ok(lines.includes("Restart=on-failure"));
    assert.ok(lines.includes("WantedBy=default.target"));
    assert.ok(!lines.some((line) => line.startsWith("RuntimeMaxSec")));
  });

  test("runs the ssh-agent by absolute path and clears a stale socket first", () => {
    const start = lines.find((line) => line.startsWith("ExecStart="));
    assert.match(start, /^ExecStart=\/usr\/bin\/ssh-agent -D -a \S+$/);
    const pre = lines.find((line) => line.startsWith("ExecStartPre="));
    const socket = start.split(" ").at(-1);
    assert.ok(pre.endsWith(` ${socket}`), pre);
    assert.match(pre, /rm -f /);
  });

  test("listens where route.sh and keys ssh look for the fixed socket", () => {
    const start = lines.find((line) => line.startsWith("ExecStart="));
    const unitSocket = start.split(" ").at(-1);
    // %t is the runtime directory: $XDG_RUNTIME_DIR for a user instance.
    const runtime = "/run/user/4242";
    const fromUnit = unitSocket.replace("%t", runtime);
    assert.ok(!fromUnit.includes("%"), fromUnit);

    const fromSshk = fixedSocket({ XDG_RUNTIME_DIR: runtime });
    const bash = spawnSync(
      "bash",
      [
        "-c",
        `. "${path.join(linuxShare(), "lib/route.sh")}"; route_fixed_sock`,
      ],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, XDG_RUNTIME_DIR: runtime },
      },
    );
    assert.equal(bash.status, 0, bash.stderr);
    assert.equal(fromUnit, fromSshk);
    assert.equal(fromUnit, bash.stdout.trim());
  });
});

test("is-wsl is the only place that names the WSL kernel marker", () => {
  const names = [
    ".chezmoiignore",
    "dot_gitconfig.tmpl",
    "dot_gitconfig_gpg_ssh.tmpl",
    ".chezmoiscripts/run_after_enable-ssh-route-agent.sh.tmpl",
  ];
  for (const name of names) {
    const text = fs.readFileSync(path.join(homeSrc, name), "utf8");
    assert.ok(
      !/microsoft/i.test(text.replace(/Microsoft\/WindowsApps/g, "")),
      name,
    );
    assert.ok(text.includes('includeTemplate "is-wsl"'), name);
  }
});
