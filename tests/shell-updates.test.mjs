import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  utimesSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  common,
  delay,
  fixture,
  until,
  withoutTimeout,
} from "./lib/shell-updates-fixture.mjs";

test("startup displays cached message without calling worker when checks are fresh", (t) => {
  const f = fixture(t);
  const now = Math.floor(Date.now() / 1000);
  for (const name of ["chezmoi", "mise", "dotfiles"])
    writeFileSync(join(f.cache, `${name}.checked`), `${now}\n`);
  writeFileSync(join(f.cache, "chezmoi.msg"), "cached\n");
  const result = spawnSync(
    "sh",
    ["-c", `. "$1"; _shell_updates_start`, "sh", common],
    { env: f.env, encoding: "utf8" },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "cached\n");
});

test("SSH bridge skips the remote check and throttles its notice", (t) => {
  const f = fixture(t);
  const now = Math.floor(Date.now() / 1000);
  for (const name of ["chezmoi", "mise"])
    writeFileSync(join(f.cache, `${name}.checked`), `${now}\n`);
  const env = {
    ...f.env,
    SSH_CONNECTION: "remote",
    SSH_AUTH_SOCK: "/bridge",
    SHELL_SSH_AGENT_BRIDGE: "/bridge",
  };
  const run = () =>
    spawnSync("sh", ["-c", `. "$1"; _shell_updates_start`, "sh", common], {
      env,
      encoding: "utf8",
    });
  assert.match(run().stdout, /skipped remote check/);
  assert.equal(run().stdout, "");
  assert.equal(existsSync(join(f.cache, "dotfiles.checked")), false);
  writeFileSync(join(f.cache, "dotfiles.skipnote"), `${now - 3660}\n`);
  assert.match(run().stdout, /skipped remote check/);
});

test("detached worker completes after its parent shell exits", (t) => {
  const f = fixture(t);
  const env = { ...f.env, SHELL_COMMON: resolve("home/dot_shell_common") };
  const result = spawnSync(
    "sh",
    ["-c", '. "$1"; _shell_updates_start', "sh", common],
    {
      env,
      encoding: "utf8",
      timeout: 1000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const wait = spawnSync(
    "sh",
    [
      "-c",
      'i=0; while [ "$i" -lt 100 ]; do [ -f "$1/dotfiles.checked" ] && [ ! -d "$1/lock" ] && exit 0; sleep 0.01; i=$((i+1)); done; exit 1',
      "sh",
      f.cache,
    ],
    {
      env,
      timeout: 2000,
    },
  );
  assert.equal(wait.status, 0);
  for (const name of ["chezmoi", "mise", "dotfiles"])
    assert.ok(existsSync(join(f.cache, `${name}.checked`)));
});

function fresh(f, names = ["chezmoi", "mise", "dotfiles"]) {
  for (const name of names)
    writeFileSync(
      join(f.cache, `${name}.checked`),
      `${Math.floor(Date.now() / 1000)}\n`,
    );
}

function startup(f, extra = {}) {
  return spawnSync(
    "/bin/sh",
    ["-c", '. "$1"; _shell_updates_start', "sh", common],
    {
      env: { ...f.env, ...extra },
      encoding: "utf8",
      timeout: 1000,
    },
  );
}

function fakeWorker(f, body) {
  const dir = join(f.root, "shell", "updates");
  mkdirSync(dir, { recursive: true });
  f.command("worker.sh", body, dir);
  return join(f.root, "shell");
}

test("startup suppresses a notification older than its binary", (t) => {
  const f = fixture(t);
  fresh(f);
  const msg = join(f.cache, "chezmoi.msg");
  writeFileSync(msg, "stale\n");
  utimesSync(msg, new Date(1000), new Date(1000));
  const result = startup(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

test("startup detaches one worker with all due names", async (t) => {
  let calls;
  t.after(() => {
    if (calls && existsSync(calls)) {
      for (const line of readFileSync(calls, "utf8").trim().split("\n")) {
        try {
          process.kill(Number(line.split(" ")[0]), "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
  });
  const f = fixture(t);
  calls = join(f.root, "calls");
  const shell = fakeWorker(
    f,
    'printf "%s\\n" "$$ $*" >> "$HOME/calls"; exec sleep 2',
  );
  const start = performance.now();
  const result = startup(f, { SHELL_COMMON: shell });
  assert.ok(performance.now() - start < 300);
  assert.equal(result.status, 0, result.stderr);
  await until(() => existsSync(calls), "worker did not start");
  assert.match(readFileSync(calls, "utf8"), /^\d+ chezmoi mise dotfiles\n$/);
});

test("startup ignores unavailable or up-to-date dotfiles and avoids unbounded git", (t) => {
  const f = fixture(t);
  fresh(f);
  const dirfile = join(f.cache, "dotfiles.dir");
  f.command(
    "git",
    'printf "called\\n" >> "$HOME/git-calls"; case "$GIT_RESULT" in zero) echo 0 ;; behind) echo 2 ;; *) exit 1 ;; esac',
  );
  for (const dir of [null, join(f.root, "missing"), f.root]) {
    if (dir) writeFileSync(dirfile, `${dir}\n`);
    for (const value of dir === f.root
      ? ["missing-upstream", "zero"]
      : ["zero"]) {
      const result = startup(f, { GIT_RESULT: value });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
    }
  }
  const behind = startup(f, { GIT_RESULT: "behind" });
  assert.equal(behind.status, 0, behind.stderr);
  assert.match(behind.stdout, /dotfiles: 2 commit\(s\) behind remote/);
  rmSync(join(f.root, "git-calls"));
  const bin = withoutTimeout(f);
  symlinkSync(join(f.bin, "git"), join(bin, "git"));
  const result = startup(f, { PATH: bin });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(existsSync(join(f.root, "git-calls")), false);
});

test("startup forwards dotfiles and socket only when bridge skip does not apply", async (t) => {
  const f = fixture(t);
  fresh(f, ["chezmoi", "mise"]);
  const calls = join(f.root, "calls");
  const shell = fakeWorker(
    f,
    'printf "%s|%s\\n" "$*" "$SSH_AUTH_SOCK" >> "$HOME/calls"',
  );
  const base = { SHELL_COMMON: shell, SSH_AUTH_SOCK: "/sock" };
  let result = startup(f, {
    ...base,
    SSH_CONNECTION: "remote",
    SHELL_SSH_AGENT_BRIDGE: "/sock",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipped remote check/);
  await delay(30);
  assert.equal(existsSync(calls), false);
  let count = 0;
  for (const extra of [
    { SSH_CONNECTION: "remote", SHELL_SSH_AGENT_BRIDGE: "" },
    { SSH_CONNECTION: "remote", SHELL_SSH_AGENT_BRIDGE: "/other" },
    { SSH_CONNECTION: "", SHELL_SSH_AGENT_BRIDGE: "/sock" },
  ]) {
    result = startup(f, { ...base, ...extra });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    count++;
    await until(
      () =>
        existsSync(calls) &&
        readFileSync(calls, "utf8").trim().split("\n").length >= count,
      "worker did not start",
    );
  }
  await until(
    () =>
      existsSync(calls) &&
      readFileSync(calls, "utf8").trim().split("\n").length === 3,
    "workers did not start",
  );
  assert.equal(
    readFileSync(calls, "utf8"),
    "dotfiles|/sock\ndotfiles|/sock\ndotfiles|/sock\n",
  );
});

test("SSH bridge passes only the other due checks to the worker", async (t) => {
  const f = fixture(t);
  const calls = join(f.root, "calls");
  const shell = fakeWorker(f, 'printf "%s\\n" "$*" >> "$HOME/calls"');
  const env = {
    SHELL_COMMON: shell,
    SSH_CONNECTION: "remote",
    SSH_AUTH_SOCK: "/bridge",
    SHELL_SSH_AGENT_BRIDGE: "/bridge",
  };
  const result = startup(f, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipped remote check/);
  await until(() => existsSync(calls), "worker did not start");
  assert.equal(readFileSync(calls, "utf8"), "chezmoi mise\n");
  assert.equal(existsSync(join(f.cache, "dotfiles.checked")), false);
  assert.equal(startup(f, env).stdout, "");
  await until(
    () => readFileSync(calls, "utf8").split("\n").length === 3,
    "second worker did not start",
  );
});
