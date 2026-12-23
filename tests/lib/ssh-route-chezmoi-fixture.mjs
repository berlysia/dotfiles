// Shared pieces of the tests that render or apply ssh-route's chezmoi source:
// the isolated environment, the platform data, a scratch source tree holding
// only what ssh-route deploys, and a stateful fake launchctl. `chezmoi` runs
// against a scratch destination; the real home and the real launchd are never
// reached.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFakeBin } from "../../home/dot_claude/hooks/tests/support/fake-bin.ts";

export const homeSrc = path.join(import.meta.dirname, "../../home");
export const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;
export const opts = { skip: !hasChezmoi && "needs chezmoi" };

const WSL = "5.15.153.1-microsoft-standard-WSL2";
const LINUX = "6.1.0-generic";
export const USER = {
  name: "u",
  email: "e@example.com",
  git: { signingkey: "key" },
};
export const SERVER = { is_private_machine: true, mac_role: "server" };
export const DESKTOP = { is_private_machine: true, mac_role: "desktop" };

export function makeRoot(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function isolatedEnv(root, home, extraPath = "") {
  return {
    PATH: extraPath ? `${extraPath}:${process.env.PATH}` : process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
  };
}

export function platformData(platform, home, extra = {}) {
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
export function renderTemplate(template, platform, home, extra = {}) {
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
        JSON.stringify(platformData(platform, home, extra)),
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

// The sources a deploy of ssh-route needs, copied into a scratch source tree.
export const SSH_ROUTE_SOURCES = [
  ".chezmoiignore",
  ".chezmoitemplates/is-wsl",
  ".chezmoitemplates/script-path.sh",
  ".chezmoitemplates/ssh-route-mode",
  ".chezmoitemplates/gh-auth-launchd-domain",
  // .chezmoiignore asks it whether the torifune device files are deployed.
  ".chezmoitemplates/torifune-device-enabled",
  ".chezmoitemplates/torifune-device-service",
  "dot_gitconfig.tmpl",
  "dot_gitconfig_gpg_ssh.tmpl",
  "dot_local/share/ssh-route/keys-ssh.sh",
  "dot_local/bin/executable_git-ssh-route",
  "dot_local/bin/executable_git-sign-route",
  "dot_local/share/ssh-route/sshk.ts",
  "dot_local/share/ssh-route/lib/keys.ts",
  "dot_local/share/ssh-route/lib/host.ts",
  "dot_local/share/ssh-route/lib/hostkeys.ts",
  "dot_local/share/ssh-route/lib/launchd.ts",
  "dot_local/share/ssh-route/sign-in-mode.ts",
  "dot_local/share/ssh-route/lib/route.sh",
  "dot_local/share/ssh-route/github_known_hosts",
  "dot_local/share/gh-auth/lib/onepassword.ts",
  "dot_config/private_ssh-route/create_private_keys",
  "dot_config/private_ssh-route/ssh_config",
  "dot_config/systemd/user/ssh-route-agent.service",
  "dot_shell_common/ssh_route_status.sh",
  "Library/LaunchAgents/com.berlysia.ssh-route.agent.plist.tmpl",
  ".chezmoiscripts/run_after_enable-ssh-route-agent.sh.tmpl",
  ".chezmoiscripts/run_after_enable-ssh-route-launchd.sh.tmpl",
  ".chezmoiscripts/run_onchange_after_restart-ssh-route-launchd.sh.tmpl",
  ".chezmoiscripts/run_after_remove-ssh-route-launchd.sh.tmpl",
];

// What each mode deploys (plan 2, T1). A path is true for a mode that gets it.
export const PLACEMENT = [
  {
    wsl: true,
    "mac-server": true,
    none: false,
    paths: [
      ".local/bin/git-ssh-route",
      ".local/share/ssh-route/keys-ssh.sh",
      ".local/share/ssh-route/sshk.ts",
      ".local/share/ssh-route/sign-in-mode.ts",
      ".local/share/ssh-route/lib/host.ts",
      ".local/share/ssh-route/lib/hostkeys.ts",
      ".local/share/ssh-route/lib/keys.ts",
      ".local/share/ssh-route/lib/launchd.ts",
      ".local/share/ssh-route/lib/route.sh",
      ".config/ssh-route/keys",
      ".shell_common/ssh_route_status.sh",
    ],
  },
  {
    wsl: true,
    "mac-server": false,
    none: false,
    paths: [
      ".local/bin/git-sign-route",
      ".config/systemd/user/ssh-route-agent.service",
    ],
  },
  {
    wsl: false,
    "mac-server": true,
    none: false,
    paths: [
      ".local/share/ssh-route/github_known_hosts",
      ".config/ssh-route/ssh_config",
      "Library/LaunchAgents/com.berlysia.ssh-route.agent.plist",
    ],
  },
];

// Stateful: the job exists from bootstrap until bootout. FAKE_* in the
// environment of apply make single calls fail.
const FAKE_LAUNCHCTL = `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/launchctl.log"
case "$1" in
  print)
    [ -z "\${FAKE_PRINT_FAIL:-}" ] && [ -e "$HOME/job" ] && exit 0
    exit 113 ;;
  bootstrap) : > "$HOME/job"; exit 0 ;;
  bootout)
    [ -n "\${FAKE_BOOTOUT_FAIL:-}" ] && exit 5
    rm -f "$HOME/job"; exit 0 ;;
esac
exit 64
`;

export function applyFixture(platform, extraData = {}) {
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
  writeFakeBin(path.join(bin, "launchctl"), FAKE_LAUNCHCTL);
  // The scripts poll with sleep; no test waits for real.
  writeFakeBin(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  const config = path.join(root, "chezmoi.toml");
  fs.writeFileSync(config, "umask = 0o022\n");
  const apply = (data = extraData, env = {}) =>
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
        JSON.stringify(platformData(platform, dst, data)),
      ],
      {
        encoding: "utf8",
        env: { ...isolatedEnv(root, dst, bin), ...env },
        timeout: 20_000,
      },
    );
  return {
    root,
    dst,
    apply,
    exists: (rel) => fs.existsSync(path.join(dst, rel)),
    launchctlCalls: () => {
      const log = path.join(dst, "launchctl.log");
      return fs.existsSync(log)
        ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
        : [];
    },
    sshCommand: () =>
      /sshCommand = "(.*)"/.exec(
        fs.readFileSync(path.join(dst, ".gitconfig"), "utf8"),
      )?.[1],
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// Every regular file and symlink under `dir`, relative to it.
export function filesUnder(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory()
      ? filesUnder(full, base)
      : [path.relative(base, full)];
  });
}

// The platform and extra data that make each mode of ssh-route-mode.
export const MODES = {
  wsl: ["wsl", {}],
  "mac-server": ["darwin", SERVER],
};

// Everything in PLACEMENT, for one mode: a file is deployed exactly where its
// row says so.
export function checkPlacement(f, mode) {
  for (const row of PLACEMENT)
    for (const target of row.paths)
      assert.equal(f.exists(target), row[mode], `${mode}: ${target}`);
}
