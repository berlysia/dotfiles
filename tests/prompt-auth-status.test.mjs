import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { linuxShare, seamCommon } from "./lib/ssh-route-seam.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const common = path.join(repo, "home/dot_shell_common");
for (const shell of ["bash", "zsh"]) {
  test(`${shell}: auth states, cache and fixed agent`, (t) => {
    const root = fs.mkdtempSync("/tmp/pas-");
    let pid;
    t.after(() => {
      if (pid) {
        try {
          process.kill(pid);
        } catch {}
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    // This test describes the Linux branch; a Mac host must not pick the Mac one.
    const linuxCommon = seamCommon(path.join(root, "lc"), { os: "linux" });
    const home = path.join(root, "h");
    const bin = path.join(root, "bin");
    const runtime = path.join(root, "r");
    for (const dir of [
      bin,
      path.join(home, ".config/gh-auth"),
      path.join(home, ".local/share/gh-auth"),
      path.join(home, ".local/share/ssh-route/lib"),
      path.join(runtime, "ssh-route"),
    ])
      fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(home, ".config/gh-auth/config.json"),
      '{"promptOnShellStart":true}',
    );
    fs.writeFileSync(
      path.join(home, ".local/share/gh-auth/shell-status.ts"),
      "",
    );
    fs.copyFileSync(
      path.join(linuxShare(), "lib/route.sh"),
      path.join(home, ".local/share/ssh-route/lib/route.sh"),
    );
    fs.writeFileSync(
      path.join(bin, "bun"),
      '#!/bin/sh\necho x >> "$HOME/calls"\ncat "$HOME/status"\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(home, "status"),
      "ghtkn=unlocked org=closed pat=token\n",
    );
    const agent = spawnSync(
      "/usr/bin/ssh-agent",
      ["-a", path.join(runtime, "ssh-route/agent.sock")],
      { encoding: "utf8" },
    );
    pid = Number(/SSH_AGENT_PID=(\d+)/.exec(agent.stdout)?.[1]);
    assert.ok(pid, agent.stderr);
    const env = {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      XDG_RUNTIME_DIR: runtime,
      SSH_AUTH_SOCK: "/x",
    };
    const script = `. "${linuxCommon}/time_limit.sh"; . "${linuxCommon}/prompt/auth_status.sh"; __prompt_auth_status; printf '%s %s %s %s %s\\n' "$PROMPT_AUTH_GH_MINE" "$PROMPT_AUTH_GH_ORG" "$PROMPT_AUTH_GH_PAT" "$PROMPT_AUTH_SSH" "$SSH_AUTH_SOCK"; __prompt_auth_status; __prompt_auth_status ' keys gh unlock mine'; wc -l < "$HOME/calls"`;
    const run = spawnSync(shell, ["-c", script], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /ok off ok off \/x\n\s*2/);
    fs.writeFileSync(
      path.join(home, "status"),
      "ghtkn=locked org=stopped pat=no-answer\n",
    );
    const again = spawnSync(
      shell,
      [
        "-c",
        `. "${linuxCommon}/time_limit.sh"; . "${linuxCommon}/prompt/auth_status.sh"; __prompt_auth_status; echo "$PROMPT_AUTH_GH_MINE $PROMPT_AUTH_GH_ORG $PROMPT_AUTH_GH_PAT"`,
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(again.stdout.trim(), "off warn warn");
    const probe = ` . "${linuxCommon}/time_limit.sh"; . "${linuxCommon}/prompt/auth_status.sh"; false; __prompt_auth_status; echo "$?/$PROMPT_AUTH_GH_MINE/$PROMPT_AUTH_GH_ORG/$PROMPT_AUTH_GH_PAT/$PROMPT_AUTH_SSH"`;
    const check = (extra = {}) =>
      spawnSync(shell, ["-c", probe], {
        env: { ...env, ...extra },
        encoding: "utf8",
      }).stdout.trim();
    fs.writeFileSync(path.join(home, "status"), "");
    assert.equal(check(), "1/warn/warn/warn/off");
    const key = path.join(root, "key");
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
    const sock = path.join(runtime, "ssh-route/agent.sock");
    assert.equal(
      spawnSync("/usr/bin/ssh-add", [key], {
        env: { ...env, SSH_AUTH_SOCK: sock },
      }).status,
      0,
    );
    assert.equal(check(), "1/warn/warn/warn/ok");
    assert.equal(
      spawnSync("/usr/bin/ssh-add", ["-D"], {
        env: { ...env, SSH_AUTH_SOCK: sock },
      }).status,
      0,
    );
    const forward = path.join(root, "forward.sock");
    const other = spawnSync("/usr/bin/ssh-agent", ["-a", forward], {
      encoding: "utf8",
    });
    const otherPid = Number(/SSH_AGENT_PID=(\d+)/.exec(other.stdout)?.[1]);
    assert.ok(otherPid, other.stderr);
    t.after(() => {
      try {
        process.kill(otherPid);
      } catch {}
    });
    assert.equal(
      spawnSync("/usr/bin/ssh-add", [key], {
        env: { ...env, SSH_AUTH_SOCK: forward },
      }).status,
      0,
    );
    fs.mkdirSync(path.join(home, ".config/ssh-route"), { recursive: true });
    fs.copyFileSync(`${key}.pub`, path.join(home, ".config/ssh-route/keys"));
    assert.equal(
      check({ SSH_AUTH_SOCK: forward, SSH_CONNECTION: "remote" }),
      "1/warn/warn/warn/ok",
    );
    assert.equal(
      spawnSync("/usr/bin/ssh-add", ["-D"], {
        env: { ...env, SSH_AUTH_SOCK: forward },
      }).status,
      0,
    );
    assert.equal(
      check({ SSH_AUTH_SOCK: forward, SSH_CONNECTION: "remote" }),
      "1/warn/warn/warn/off",
    );
    fs.unlinkSync(sock);
    assert.equal(check(), "1/warn/warn/warn/warn");
    fs.unlinkSync(path.join(home, ".local/share/ssh-route/lib/route.sh"));
    assert.equal(check(), "1/warn/warn/warn/");
    fs.writeFileSync(
      path.join(home, ".config/gh-auth/config.json"),
      '{"promptOnShellStart":false}',
    );
    assert.equal(check(), "1////");
  });
}

for (const shell of ["bash", "zsh"]) {
  test(`${shell}: prompt displays selected auth states`, (t) => {
    const home = fs.mkdtempSync("/tmp/par-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(home, ".shell_common"));
    fs.symlinkSync(
      path.join(common, "prompt"),
      path.join(home, ".shell_common/prompt"),
    );
    const source =
      shell === "bash"
        ? "home/dot_shell_common/prompt/bash.sh"
        : "home/dot_zsh/prompt.zsh";
    const render =
      shell === "bash"
        ? '__prompt_bash_build; printf "%s\\n" "${PS1@P}"'
        : '__prompt_render 0; print -P "$PROMPT"';
    const script = `. "${repo}/${source}"; __prompt_auth_status() { :; }; PROMPT_AUTH_GH_MINE=ok PROMPT_AUTH_GH_ORG=off PROMPT_AUTH_GH_PAT=ok PROMPT_AUTH_SSH=off; ${render}`;
    const result = spawnSync(shell, ["-c", script], {
      cwd: home,
      env: { HOME: home, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const plain = result.stdout
      .replace(/\x1b\[[0-9;]*m/g, "")
      .replace(/[\x01\x02]/g, "");
    assert.match(plain, /gh:mine✓ org✗ pat✓ ssh✗/);
    const emptyScript = `. "${repo}/${source}"; __prompt_auth_status() { :; }; PROMPT_AUTH_GH_MINE='' PROMPT_AUTH_GH_ORG='' PROMPT_AUTH_GH_PAT='' PROMPT_AUTH_SSH=''; ${render}`;
    const empty = spawnSync(shell, ["-c", emptyScript], {
      cwd: home,
      env: { HOME: home, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
      encoding: "utf8",
    });
    assert.equal(empty.status, 0, empty.stderr);
    assert.doesNotMatch(empty.stdout, /gh:|ssh/);
  });
}

for (const [shell, line, refreshes] of [
  ["bash", " keys gh unlock mine", true],
  ["zsh", " keys gh unlock mine", true],
  // bash's DEBUG trap fires once per simple command; keys must not be lost
  // to the command that follows it on the same line.
  ["bash", " keys gh unlock mine && true", true],
  // keys unlock and keys lock act on gh too; other lines, the retired ghk
  // name included, keep the cached answer for 30 s.
  ["bash", " keys unlock", true],
  ["zsh", " keys unlock --lifetime 600", true],
  ["bash", " keys lock", true],
  ["bash", " keys ssh unlock", false],
  ["bash", " ghk unlock mine", false],
  ["zsh", " true", false],
]) {
  test(`${shell}: '${line}' ${refreshes ? "refreshes" : "keeps the cache"} after execution`, (t) => {
    const home = fs.mkdtempSync("/tmp/paf-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const dir of [
      ".shell_common",
      ".config/gh-auth",
      ".local/share/gh-auth",
      "bin",
    ])
      fs.mkdirSync(path.join(home, dir), { recursive: true });
    fs.symlinkSync(
      path.join(common, "prompt"),
      path.join(home, ".shell_common/prompt"),
    );
    fs.writeFileSync(
      path.join(home, ".config/gh-auth/config.json"),
      '{"promptOnShellStart":true}',
    );
    fs.writeFileSync(
      path.join(home, ".local/share/gh-auth/shell-status.ts"),
      "",
    );
    fs.writeFileSync(
      path.join(home, "status"),
      "ghtkn=locked org=closed pat=closed\n",
    );
    fs.writeFileSync(
      path.join(home, "bin/bun"),
      '#!/bin/sh\ncat "$HOME/status"\n',
      { mode: 0o755 },
    );
    for (const name of ["ghk", "keys"])
      fs.writeFileSync(
        path.join(home, "bin", name),
        '#!/bin/sh\necho "ghtkn=unlocked org=closed pat=closed" > "$HOME/status"\n',
        { mode: 0o755 },
      );
    const source =
      shell === "bash"
        ? "home/dot_shell_common/prompt/bash.sh"
        : "home/dot_zsh/prompt.zsh";
    const input = `. "${repo}/${source}"\n${line}\nexit\n`;
    const result = spawnSync(shell, ["-i"], {
      input,
      cwd: home,
      env: {
        HOME: home,
        ZDOTDIR: home,
        PATH: `${home}/bin:/usr/bin:/bin`,
        LC_ALL: "C.UTF-8",
        HISTCONTROL: "ignorespace",
      },
      encoding: "utf8",
      timeout: 2000,
    });
    assert.equal(result.status, 0, result.stderr);
    const plain = result.stderr
      .replace(/\x1b\[[0-9;]*m/g, "")
      .replace(/[\x01\x02]/g, "");
    assert.match(plain, /mine✗/);
    if (refreshes) assert.match(plain, /mine✓/);
    else assert.doesNotMatch(plain, /mine✓/);
  });
}

test("prompt-auth-status: a server Mac asks the fixed agent by HOME", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/pam-"));
  const pids = [];
  t.after(() => {
    for (const pid of pids) {
      try {
        process.kill(pid);
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const macCommon = seamCommon(path.join(root, "mc"), { os: "darwin" });
  const home = path.join(root, "h");
  const bin = path.join(root, "bin");
  const run = path.join(home, ".cache/ssh-route/run");
  const ghConfig = path.join(home, ".config", "gh-auth");
  for (const dir of [
    bin,
    run,
    ghConfig,
    path.join(home, ".local/share/ssh-route/lib"),
  ])
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(ghConfig, "config.json"),
    '{"promptOnShellStart":true}',
  );
  fs.copyFileSync(
    path.join(linuxShare(), "lib/route.sh"),
    path.join(home, ".local/share/ssh-route/lib/route.sh"),
  );
  const env = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    SSH_AUTH_SOCK: "/x",
    // A Mac has no runtime directory; one that is set must not be used.
    XDG_RUNTIME_DIR: path.join(root, "elsewhere"),
  };
  const probe = `. "${macCommon}/time_limit.sh"; . "${macCommon}/prompt/auth_status.sh"; __prompt_auth_status; echo "$PROMPT_AUTH_SSH"`;
  const check = () =>
    spawnSync("bash", ["-c", probe], { env, encoding: "utf8" }).stdout.trim();
  assert.equal(check(), "warn", "no agent");
  const sock = path.join(run, "agent.sock");
  const agent = spawnSync("/usr/bin/ssh-agent", ["-a", sock], {
    encoding: "utf8",
  });
  pids.push(Number(/SSH_AGENT_PID=(\d+)/.exec(agent.stdout)?.[1]));
  assert.ok(pids[0], agent.stderr);
  assert.equal(check(), "off", "empty agent");
  const key = path.join(root, "key");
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
      env: { ...env, SSH_AUTH_SOCK: sock },
    }).status,
    0,
  );
  assert.equal(check(), "ok", "agent with a key");
});

test("prompt-auth-status: the host OS is asked once per shell, not per prompt", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/pau-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "h");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  // The original file, unrewritten: uname is a fake that counts its calls.
  fs.writeFileSync(
    path.join(bin, "uname"),
    '#!/bin/sh\necho x >> "$HOME/uname-calls"\necho Darwin\n',
    { mode: 0o755 },
  );
  const script = `. "${common}/time_limit.sh"; . "${common}/prompt/auth_status.sh"; __prompt_auth_status; __prompt_auth_status; __prompt_auth_status; echo done`;
  const r = spawnSync("bash", ["-c", script], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    fs
      .readFileSync(path.join(home, "uname-calls"), "utf8")
      .split("\n")
      .filter(Boolean).length,
    1,
  );
});
