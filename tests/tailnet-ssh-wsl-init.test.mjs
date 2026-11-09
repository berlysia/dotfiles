import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { spawnSync } from "node:child_process";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { createTailnetFixture } from "./lib/tailnet-ssh-fixture.mjs";

const fx = createTailnetFixture();
after(() => fx.cleanup());
const { fixture } = fx;

function wslInitFixture(t) {
  const home = fixture(t);
  const bin = join(home, "wsl-test-bin");
  const shell = join(home, "wsl-test-shell");
  mkdirSync(bin, { recursive: true });
  mkdirSync(shell, { recursive: true });
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  const command = (path, body) => writeFakeBin(path, `#!/bin/sh\n${body}\n`);
  command(join(bin, "uname"), "echo Linux");
  command(
    join(bin, "grep"),
    'for a do [ "$a" = /proc/version ] && exit 0; done; exec /usr/bin/grep "$@"',
  );
  command(
    join(bin, "ssh-add"),
    'echo called >> "$HOME/ssh-add-calls"; if [ "$PROBE" = sleep ]; then exec sleep 0.25; fi; exit "${PROBE:-0}"',
  );
  command(
    join(home, ".local/bin/wsl2-ssh-agent"),
    'echo called >> "$HOME/bridge-calls"; echo "export SSH_AUTH_SOCK=/bridge"',
  );
  symlinkSync(
    new URL("../home/dot_shell_common/wsl_ssh_agent.sh", import.meta.url)
      .pathname,
    join(shell, "wsl_ssh_agent.sh"),
  );
  symlinkSync(
    new URL("../home/dot_shell_common/time_limit.sh", import.meta.url).pathname,
    join(shell, "time_limit.sh"),
  );
  const init = new URL("../home/dot_shell_common/init.sh", import.meta.url)
    .pathname;
  const env = {
    ...process.env,
    HOME: home,
    XDG_CACHE_HOME: join(home, "cache"),
    SHELL_COMMON: shell,
    PATH: `${bin}:/usr/bin:/bin`,
    SSH_CONNECTION: "remote",
    SSH_AUTH_SOCK: "/forwarded",
    SHELL_SSH_AGENT_TIMEOUT: "0.15",
    HAS_MISE: "0",
    HAS_OPAM: "0",
  };
  delete env.SHELL_SSH_AGENT_BRIDGE;
  const run = (extra = {}) =>
    spawnSync(
      "/bin/bash",
      [
        "-c",
        '. "$1"; printf "%s|%s" "${SSH_AUTH_SOCK-unset}" "${SHELL_SSH_AGENT_BRIDGE-unset}"',
        "sh",
        init,
      ],
      { env: { ...env, ...extra }, encoding: "utf8", timeout: 2000 },
    );
  return { home, bin, shell, env, run, command };
}

test("WSL init preserves forwarded agents with and without keys", (t) => {
  for (const probe of ["0", "1"]) {
    const f = wslInitFixture(t);
    const result = f.run({ PROBE: probe });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "/forwarded|unset");
    assert.equal(
      readFileSync(join(f.home, "ssh-add-calls"), "utf8"),
      "called\n",
    );
    assert.equal(existsSync(join(f.home, "bridge-calls")), false);
  }
});

test("WSL init starts the bridge when forwarded agent fails or times out", (t) => {
  for (const probe of ["2", "sleep"]) {
    const f = wslInitFixture(t);
    const result = f.run({ PROBE: probe });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "/bridge|/bridge");
    assert.equal(
      readFileSync(join(f.home, "bridge-calls"), "utf8"),
      "called\n",
    );
    assert.equal(
      readFileSync(join(f.home, "ssh-add-calls"), "utf8"),
      "called\n",
    );
  }
});

test("WSL init does not probe without timeout or outside SSH", (t) => {
  const f = wslInitFixture(t);
  // Only these three commands: no timeout, gtimeout or perl, so time_limit has no method.
  const limited = join(f.home, "limited");
  mkdirSync(limited);
  for (const name of ["uname", "grep", "ssh-add"])
    symlinkSync(join(f.bin, name), join(limited, name));
  let result = f.run({ PATH: limited });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "/bridge|/bridge");
  assert.equal(existsSync(join(f.home, "ssh-add-calls")), false);
  result = f.run({ SSH_CONNECTION: "" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "/bridge|/bridge");
  assert.equal(existsSync(join(f.home, "ssh-add-calls")), false);
  assert.equal(
    readFileSync(join(f.home, "bridge-calls"), "utf8"),
    "called\ncalled\n",
  );
});

test("WSL child keeps bridge marker and skips dotfiles without probing", (t) => {
  const f = wslInitFixture(t);
  const common = new URL(
    "../home/dot_shell_common/updates/_common.sh",
    import.meta.url,
  ).pathname;
  mkdirSync(join(f.shell, "updates"));
  f.command(
    join(f.shell, "updates/worker.sh"),
    'echo "$*" >> "$HOME/worker-calls"',
  );
  f.command(join(f.bin, "chezmoi"), "exit 0");
  mkdirSync(join(f.home, "cache/shell-updates"), { recursive: true });
  writeFileSync(
    join(f.home, "cache/shell-updates/chezmoi.checked"),
    `${Math.floor(Date.now() / 1000)}\n`,
  );
  const init = new URL("../home/dot_shell_common/init.sh", import.meta.url)
    .pathname;
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      '. "$1"; . "$2"; _shell_updates_start; printf "%s|%s" "$SSH_AUTH_SOCK" "$SHELL_SSH_AGENT_BRIDGE"',
      "sh",
      init,
      common,
    ],
    {
      env: {
        ...f.env,
        SSH_AUTH_SOCK: "/bridge",
        SHELL_SSH_AGENT_BRIDGE: "/bridge",
      },
      encoding: "utf8",
      timeout: 2000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipped remote check/);
  assert.match(result.stdout, /\/bridge\|\/bridge$/);
  assert.equal(existsSync(join(f.home, "ssh-add-calls")), false);
  assert.equal(existsSync(join(f.home, "worker-calls")), false);
});

test("WSL init clears a stale bridge marker before accepting forwarded agent", (t) => {
  const f = wslInitFixture(t);
  const result = f.run({ SHELL_SSH_AGENT_BRIDGE: "/old", PROBE: "0" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "/forwarded|unset");
});
