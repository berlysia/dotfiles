// How ssh-route is deployed: the gitconfig templates switch git to the
// dispatchers only on WSL and only once they are on disk, the unit and the key
// list template are shaped as the scripts expect, and nothing of it reaches a
// machine that is not WSL. Templates are rendered with `chezmoi
// execute-template` and the deploy is run as `chezmoi apply` into an isolated
// HOME and destination; the real home is never touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import {
  applyFixture,
  checkPlacement,
  MODES,
  homeSrc,
  makeRoot,
  opts,
  renderTemplate,
  SERVER,
} from "./lib/ssh-route-chezmoi-fixture.mjs";
import { linuxShare } from "./lib/ssh-route-seam.mjs";

// The Linux copy: the unit file this test reads is the Linux one.
const { fixedSocket } = await import(
  pathToFileURL(path.join(linuxShare(), "sshk.ts")).href
);

const WINDOWS_SIGNER =
  "/mnt/c/Users/u/AppData/Local/Microsoft/WindowsApps/op-ssh-sign-wsl.exe";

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

function renderBoth(platform, home, extra = {}) {
  return {
    git: renderTemplate("dot_gitconfig.tmpl", platform, home, extra),
    sign: renderTemplate("dot_gitconfig_gpg_ssh.tmpl", platform, home, extra),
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

  const OP_SIGN =
    '  program = "/Applications/1Password.app/Contents/MacOS/op-ssh-sign"';

  test("ssh-route-chezmoi: a server Mac switches git only after the route is deployed", () => {
    const root = makeRoot("ssh-route-gc-");
    try {
      const before = deployedHome(root, { bin: false, lib: false });
      assert.equal(
        sshCommandLine(renderBoth("darwin", before, SERVER).git),
        '  sshCommand = "ssh"',
      );
      const after = deployedHome(makeRoot("ssh-route-gc2-"));
      try {
        assert.equal(
          sshCommandLine(renderBoth("darwin", after, SERVER).git),
          `  sshCommand = "${after}/.local/bin/git-ssh-route"`,
        );
      } finally {
        fs.rmSync(path.dirname(after), { recursive: true, force: true });
      }
      for (const [name, options] of [
        ["a dispatcher without the execute bit", { exec: false }],
        ["no route.sh", { lib: false }],
      ]) {
        const home = deployedHome(makeRoot("ssh-route-gc3-"), options);
        try {
          assert.equal(
            sshCommandLine(renderBoth("darwin", home, SERVER).git),
            '  sshCommand = "ssh"',
            name,
          );
        } finally {
          fs.rmSync(path.dirname(home), { recursive: true, force: true });
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("ssh-route-chezmoi: a server Mac keeps op-ssh-sign", () => {
    const root = makeRoot("ssh-route-gc-");
    try {
      // Everything deployed: the signer must still be 1Password's.
      const home = deployedHome(root);
      const { sign } = renderBoth("darwin", home, SERVER);
      assert.equal(signerLine(sign), OP_SIGN);
      assert.ok(!sign.includes("git-sign-route"));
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

describe("deploying ssh-route to a server Mac and WSL", opts, () => {
  test("ssh-route-chezmoi: a server Mac gets the route without the signer", (t) => {
    const f = applyFixture(...MODES["mac-server"]);
    t.after(f.cleanup);
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    checkPlacement(f, "mac-server");
    const mode = (rel) => fs.statSync(path.join(f.dst, rel)).mode & 0o777;
    assert.equal(mode(".config/ssh-route"), 0o700);
    assert.equal(mode(".config/ssh-route/keys"), 0o600);
    // ssh runs the command in this file, so nobody else may write to it.
    assert.equal(mode(".config/ssh-route/ssh_config") & 0o022, 0);
    assert.ok(f.launchctlCalls().some((c) => c.startsWith("bootstrap ")));
  });
  test("the enable script starts the unit and tells the user to apply once more", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    // The first apply deploys the dispatcher, so git still uses plain ssh.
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
    // dot_gitconfig.tmpl asks the mode, which asks is-wsl.
    assert.ok(
      text.includes('includeTemplate "is-wsl"') ||
        text.includes('includeTemplate "ssh-route-mode"'),
      name,
    );
  }
});
