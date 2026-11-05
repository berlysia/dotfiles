// Renders home/.chezmoiignore through chezmoi for a Linux host, a macOS host
// and an agent-vm, and checks which gh credential targets each one deploys.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repoIgnore = path.join(import.meta.dirname, "../home/.chezmoiignore");

// Every target this work adds. When a later task adds a target, add it here.
const TARGETS = [
  ".config/gh-auth/config.json",
  ".config/ghtkn/ghtkn.yaml",
  ".config/mise/conf.d/gh-auth.toml",
  ".config/systemd/user/ghtkn-agent.service",
  ".config/systemd/user/ghtkn-agent.service.d/override.conf",
  ".config/systemd/user/gh-org-agent.service",
  ".config/systemd/user/gh-org-agent.service.d/override.conf",
  ".local/share/gh-auth/agent.ts",
  ".local/share/gh-auth/lib/config.ts",
  ".local/bin/ghtkn-unlock",
  ".local/bin/gh-unlock-org",
  ".local/bin/gh-auth-login-org",
  ".local/bin/gh-auth-revoke-old",
  ".shell_common/gh_auth_unlock.sh",
  ".shell_common/keyring_health.sh",
];
// The agent-vm allowlist keeps .shell_common/** and chezmoi lets an exclude
// win over an ignore, so these reach the VM; they stay inert there because
// ~/.config/gh-auth/config.json does not.
const VM_SHELL_FILES = new Set([
  ".shell_common/gh_auth_unlock.sh",
  ".shell_common/keyring_health.sh",
]);

const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;

function sourceName(target) {
  return target
    .split("/")
    .map((part) => (part.startsWith(".") ? `dot_${part.slice(1)}` : part))
    .join("/");
}

function managed(overrideData) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-chezmoi-")),
  );
  try {
    const src = path.join(root, "src");
    const dst = path.join(root, "dst");
    fs.mkdirSync(dst, { recursive: true });
    for (const target of TARGETS) {
      const file = path.join(src, sourceName(target));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "x\n");
    }
    fs.copyFileSync(repoIgnore, path.join(src, ".chezmoiignore"));
    const config = path.join(root, "chezmoi.json");
    fs.writeFileSync(config, "{}");
    const result = spawnSync(
      "chezmoi",
      [
        "managed",
        "--include=files",
        "--source",
        src,
        "--destination",
        dst,
        "--config",
        config,
        "--override-data",
        JSON.stringify(overrideData),
      ],
      {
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
    assert.equal(result.status, 0, result.stderr);
    return new Set(result.stdout.split("\n").filter(Boolean));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test(
  "a Linux host deploys every gh credential target",
  { skip: !hasChezmoi },
  () => {
    const got = managed({ chezmoi: { os: "linux" } });
    for (const target of TARGETS) assert.ok(got.has(target), target);
  },
);

test("a macOS host deploys none of them", { skip: !hasChezmoi }, () => {
  const got = managed({ chezmoi: { os: "darwin" } });
  for (const target of TARGETS) assert.ok(!got.has(target), target);
});

test(
  "an agent-vm deploys only the two inert shell files",
  { skip: !hasChezmoi },
  () => {
    const got = managed({ chezmoi: { os: "linux" }, agent_vm: true });
    for (const target of TARGETS) {
      assert.equal(got.has(target), VM_SHELL_FILES.has(target), target);
    }
  },
);
