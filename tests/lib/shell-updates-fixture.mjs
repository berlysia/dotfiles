import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { writeFakeBin } from "../../home/dot_claude/hooks/tests/support/fake-bin.ts";

export const worker = resolve("home/dot_shell_common/updates/worker.sh");
export const common = resolve("home/dot_shell_common/updates/_common.sh");
export function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shell-updates-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const cache = join(root, "cache", "shell-updates");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cache, { recursive: true });
  mkdirSync(join(root, ".local/bin"), { recursive: true });
  const command = (name, body, dir = bin) => {
    const path = join(dir, name);
    writeFakeBin(path, `#!/bin/sh\n${body}\n`);
  };
  command(
    "chezmoi",
    'case "$1" in --version) echo "chezmoi version v1.0.0" ;; source-path) printf "%s\\n" "$HOME" ;; esac',
  );
  command("curl", 'echo \'{"tag_name":"v2.0.0"}\'');
  command(
    "mise",
    'echo "2026.1.1 linux"; echo "mise WARN  mise version 2026.10.24 available" >&2',
    join(root, ".local/bin"),
  );
  // A run started over SSH with the agent bridge inherits these three, and the code
  // under test then skips the dotfiles check. Tests that want the bridge set them again.
  const {
    SSH_CONNECTION: _sshConnection,
    SSH_AUTH_SOCK: _sshAuthSock,
    SHELL_SSH_AGENT_BRIDGE: _sshAgentBridge,
    ...inherited
  } = process.env;
  const env = {
    ...inherited,
    HOME: root,
    XDG_CACHE_HOME: join(root, "cache"),
    PATH: `${bin}:/usr/bin:/bin`,
    SHELL_COMMON: resolve("home/dot_shell_common"),
    // The first exec of a freshly written script takes 100-400 ms on macOS (security
    // scan), and that time counts against the limit. The scale must stay well above it
    // for tests that expect the command to finish; the test that expects expiry warms
    // its stub first and shrinks the scale.
    SHELL_UPDATES_TIMEOUT_SCALE: "0.05",
  };
  const run = (...args) =>
    spawnSync("sh", [worker, ...args], {
      env,
      encoding: "utf8",
      timeout: 2000,
    });
  return { root, bin, cache, command, env, run };
}

export const delay = (ms) =>
  new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
export async function until(predicate, message) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail(message);
}

// PATH with no timeout, gtimeout or perl, so time_limit has no method at all.
export function withoutTimeout(f) {
  const bin = join(f.root, "limited");
  mkdirSync(bin);
  for (const name of [
    "sh",
    "date",
    "mkdir",
    "chmod",
    "cat",
    "rm",
    "mv",
    "awk",
    "dirname",
    "grep",
    "head",
    "mktemp",
  ])
    // Where a tool lives differs between distros (/usr/bin/cat vs /bin/cat), so look it up.
    symlinkSync(
      ["/usr/bin", "/bin"]
        .map((dir) => join(dir, name))
        .find((path) => existsSync(path)),
      join(bin, name),
    );
  return bin;
}
