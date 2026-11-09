import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  utimesSync,
  symlinkSync,
  statSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const worker = resolve("home/dot_shell_common/updates/worker.sh");
const common = resolve("home/dot_shell_common/updates/_common.sh");
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shell-updates-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const cache = join(root, "cache", "shell-updates");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cache, { recursive: true });
  mkdirSync(join(root, ".local/bin"), { recursive: true });
  // The first exec of a freshly written script can take 0.1-1.5 s on macOS (security
  // scan), and a time_limit around the stub counts that time. Each stub therefore
  // exits at once when STUB_WARMUP is set and is run that way right after writing, so
  // the scan is paid before any test clock starts.
  const command = (name, body, dir = bin) => {
    const path = join(dir, name);
    writeFileSync(
      path,
      `#!/bin/sh\n[ -z "$STUB_WARMUP" ] || exit 0\n${body}\n`,
      {
        mode: 0o755,
      },
    );
    spawnSync(path, { env: { STUB_WARMUP: "1", PATH: "/usr/bin:/bin" } });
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
  const env = {
    ...process.env,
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

test("worker writes checks and safe update messages", (t) => {
  const f = fixture(t);
  const result = f.run("chezmoi", "mise", "dotfiles");
  assert.equal(result.status, 0, result.stderr);
  for (const name of ["chezmoi", "mise", "dotfiles"])
    assert.ok(existsSync(join(f.cache, `${name}.checked`)));
  assert.match(readFileSync(join(f.cache, "chezmoi.msg"), "utf8"), /v2\.0\.0/);
  assert.match(readFileSync(join(f.cache, "mise.msg"), "utf8"), /2026\.10\.24/);
  assert.equal(existsSync(join(f.cache, "lock")), false);
});

test("failed release fetch preserves notification", (t) => {
  const f = fixture(t);
  f.command("curl", "exit 1");
  writeFileSync(join(f.cache, "chezmoi.msg"), "old\n");
  assert.equal(f.run("chezmoi").status, 0);
  assert.equal(readFileSync(join(f.cache, "chezmoi.msg"), "utf8"), "old\n");
  assert.ok(existsSync(join(f.cache, "chezmoi.checked")));
});

test("live and empty locks are respected; stale locks are reclaimed", (t) => {
  const f = fixture(t);
  const lock = join(f.cache, "lock");
  mkdirSync(lock);
  assert.equal(f.run("chezmoi").status, 0);
  assert.equal(existsSync(join(f.cache, "chezmoi.checked")), false);
  writeFileSync(
    join(lock, "token"),
    `${process.pid} ${Math.floor(Date.now() / 1000)}\n`,
  );
  assert.equal(f.run("chezmoi").status, 0);
  assert.equal(existsSync(join(f.cache, "chezmoi.checked")), false);
  writeFileSync(
    join(lock, "token"),
    `99999999 ${Math.floor(Date.now() / 1000) - 660}\n`,
  );
  assert.equal(f.run("chezmoi").status, 0);
  assert.ok(existsSync(join(f.cache, "chezmoi.checked")));
});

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

test("release data cannot inject escape characters into notifications", (t) => {
  const f = fixture(t);
  f.command("curl", `printf '{"tag_name":"v2.0.0\\033[31m"}\\n'`);
  writeFileSync(join(f.cache, "chezmoi.msg"), "old\n");
  assert.equal(f.run("chezmoi").status, 0);
  assert.doesNotMatch(
    readFileSync(join(f.cache, "chezmoi.msg"), "utf8"),
    /\x1b/,
  );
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

const delay = (ms) =>
  new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
async function until(predicate, message) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail(message);
}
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
// PATH with no timeout, gtimeout or perl, so time_limit has no method at all.
function withoutTimeout(f) {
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

test("worker reclaims dead and old live locks", (t) => {
  const f = fixture(t);
  const lock = join(f.cache, "lock");
  for (const pid of [99999999, process.pid]) {
    mkdirSync(lock);
    writeFileSync(
      join(lock, "token"),
      `${pid} ${Math.floor(Date.now() / 1000) - (pid === process.pid ? 660 : 0)}\n`,
    );
    assert.equal(f.run("chezmoi").status, 0);
    assert.ok(existsSync(join(f.cache, "chezmoi.checked")));
    assert.equal(existsSync(lock), false);
    rmSync(join(f.cache, "chezmoi.checked"));
  }
});

function child(f, ...args) {
  return spawn("/bin/sh", [worker, ...args], { env: f.env, stdio: "ignore" });
}
function finished(proc) {
  return new Promise((resolveExit, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
}

test("concurrent workers reclaim a dead lock only once", async (t) => {
  const f = fixture(t);
  const lock = join(f.cache, "lock");
  mkdirSync(lock);
  writeFileSync(
    join(lock, "token"),
    `99999999 ${Math.floor(Date.now() / 1000)}\n`,
  );
  f.command(
    "curl",
    'printf "called\\n" >> "$HOME/calls"; sleep 0.2; echo \'{"tag_name":"v2.0.0"}\'',
  );
  const a = child(f, "chezmoi"),
    b = child(f, "chezmoi");
  t.after(() => {
    a.kill();
    b.kill();
  });
  const outcomes = await Promise.all([finished(a), finished(b)]);
  assert.ok(outcomes.every((v) => v.code === 0));
  assert.equal(readFileSync(join(f.root, "calls"), "utf8"), "called\n");
  assert.equal(existsSync(lock), false);
});

test("a finishing worker preserves a newer lock token", async (t) => {
  const f = fixture(t);
  const lock = join(f.cache, "lock");
  f.command(
    "curl",
    'touch "$HOME/started"; while [ ! -f "$HOME/release" ]; do sleep 0.01; done; exit 1',
  );
  const a = child(f, "chezmoi");
  const done = finished(a);
  t.after(() => a.kill());
  await until(() => existsSync(join(f.root, "started")), "curl did not start");
  rmSync(lock, { recursive: true });
  mkdirSync(lock);
  writeFileSync(join(lock, "token"), "123 456\n");
  writeFileSync(join(f.root, "release"), "");
  assert.equal((await done).code, 0);
  assert.equal(readFileSync(join(lock, "token"), "utf8"), "123 456\n");
});

test("reclaim restores a lock replaced after the stale token was read", (t) => {
  const f = fixture(t);
  const lock = join(f.cache, "lock");
  mkdirSync(lock);
  writeFileSync(
    join(lock, "token"),
    `99999999 ${Math.floor(Date.now() / 1000)}\n`,
  );
  f.command(
    "mv",
    'case "$1" in */lock) printf "123 456\\n" > "$1/token" ;; esac; exec /usr/bin/mv "$@"',
  );
  const result = f.run("chezmoi");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(lock, "token"), "utf8"), "123 456\n");
  assert.equal(existsSync(join(f.cache, "chezmoi.checked")), false);
});

test("TERM during curl releases lock without starting mise", async (t) => {
  const f = fixture(t);
  f.command("curl", 'touch "$HOME/started"; exec sleep 0.3');
  f.command("mise", 'touch "$HOME/mise-called"', join(f.root, ".local/bin"));
  const a = child(f, "chezmoi", "mise");
  const done = finished(a);
  t.after(() => a.kill());
  await until(() => existsSync(join(f.root, "started")), "curl did not start");
  a.kill("SIGTERM");
  await done;
  assert.equal(existsSync(join(f.cache, "lock")), false);
  assert.equal(existsSync(join(f.root, "mise-called")), false);
});

test("timed out fetch terminates its grandchild and releases lock", async (t) => {
  const f = fixture(t);
  f.env.SHELL_UPDATES_TIMEOUT_SCALE = "0.005";
  f.command(
    "chezmoi",
    'if [ "$1" = git ]; then sleep 10 & echo $! > "$HOME/grandchild"; wait; else echo "$HOME"; fi',
  );
  const result = f.run("dotfiles");
  assert.equal(result.status, 0, result.stderr);
  const pid = Number(readFileSync(join(f.root, "grandchild"), "utf8"));
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  });
  await until(() => {
    try {
      // `ps` instead of /proc, which macOS lacks; empty output means the pid is gone.
      const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
      }).stdout.trim();
      return state === "" || state.startsWith("Z");
    } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
  }, "grandchild still running");
  assert.ok(existsSync(join(f.cache, "dotfiles.checked")));
  assert.equal(existsSync(join(f.cache, "lock")), false);
});

test("worker skips mise and fetch when no timeout command exists", (t) => {
  const f = fixture(t);
  const bin = withoutTimeout(f);
  f.command("chezmoi", 'touch "$HOME/fetch-called"', bin);
  f.command("mise", 'touch "$HOME/mise-called"', join(f.root, ".local/bin"));
  f.env.PATH = bin;
  const result = f.run("mise", "dotfiles");
  assert.equal(result.status, 0, result.stderr);
  for (const name of ["mise", "dotfiles"])
    assert.ok(existsSync(join(f.cache, `${name}.checked`)));
  assert.equal(existsSync(join(f.root, "mise-called")), false);
  assert.equal(existsSync(join(f.root, "fetch-called")), false);
});

test("worker leaves a symlinked cache target untouched", (t) => {
  const f = fixture(t);
  const target = join(f.root, "target");
  mkdirSync(target, { mode: 0o755 });
  rmSync(f.cache, { recursive: true });
  symlinkSync(target, f.cache);
  const result = f.run("chezmoi");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(statSync(target).mode & 0o777, 0o755);
});
