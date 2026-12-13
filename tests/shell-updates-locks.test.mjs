import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  statSync,
  readdirSync,
  utimesSync,
} from "node:fs";
import { chmodSync, copyFileSync, realpathSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fixture, withoutTimeout } from "./lib/shell-updates-fixture.mjs";
import { seamFile, seamShare } from "./lib/ssh-route-seam.mjs";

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

test("a lock left without a token is reclaimed once it is old", (t) => {
  const f = fixture(t);
  const lock = join(f.cache, "lock");
  mkdirSync(lock);
  // What a worker leaves when another worker moved its lock away between the
  // token write and the rename, then moved it back.
  writeFileSync(join(lock, "token.123"), "123 456\n");
  const old = Date.now() / 1000 - 660;
  utimesSync(lock, old, old);
  const result = f.run("chezmoi");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(f.cache, "chezmoi.checked")));
  assert.equal(existsSync(lock), false);
});

test("a worker that cannot record its token exits 0 without checking", (t) => {
  const f = fixture(t);
  f.command(
    "mv",
    'case "$1" in */lock/token.*) exit 1 ;; esac; exec /usr/bin/mv "$@"',
  );
  const result = f.run("chezmoi");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(f.cache, "chezmoi.checked")), false);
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

// ---- the dotfiles fetch on a server Mac ----

const commonDir = resolve("home/dot_shell_common");

// What git does with GIT_SSH_COMMAND: the shell runs it with the host and the
// remote command appended. FAKE_LOG says where the fakes record.
function fetchingFixture(t, os, home = undefined) {
  const f = fixture(t);
  const copy = join(f.root, "copy");
  mkdirSync(join(copy, "updates"), { recursive: true });
  copyFileSync(join(commonDir, "time_limit.sh"), join(copy, "time_limit.sh"));
  copyFileSync(
    join(commonDir, "updates/_common.sh"),
    join(copy, "updates/_common.sh"),
  );
  const worker = join(copy, "updates/worker.sh");
  // os null: the file as it is, for the test that pins today's behavior.
  if (os === null) copyFileSync(join(commonDir, "updates/worker.sh"), worker);
  else seamFile("dot_shell_common/updates/worker.sh", worker, { os });
  f.log = join(f.root, "log");
  mkdirSync(f.log);
  f.env.FAKE_LOG = f.log;
  if (home !== undefined) {
    mkdirSync(home, { recursive: true });
    f.env.HOME = home;
  }
  f.command(
    "chezmoi",
    `case "$1" in git) sh -c "$GIT_SSH_COMMAND git@github.com 'git-upload-pack x'" ;; source-path) printf '%s\\n' "$HOME" ;; esac`,
  );
  f.command(
    "ssh",
    `printf '%s' "\${SSH_AUTH_SOCK-<unset>}" > "$FAKE_LOG/ssh.sock"; printf '%s\\0' "$@" > "$FAKE_LOG/ssh.args"; exit 0`,
  );
  f.fetch = () =>
    spawnSync("sh", [worker, "dotfiles"], {
      env: f.env,
      encoding: "utf8",
      timeout: 5000,
      cwd: f.root,
    });
  return f;
}

test("shell-updates: the fetch reaches the SSH_AUTH_SOCK it is given", (t) => {
  // Pins what a worker does today, on Linux and on a Mac that is not a server:
  // GIT_SSH_COMMAND names plain ssh and the caller's agent reaches it.
  for (const os of [null]) {
    const f = fetchingFixture(t, os);
    f.env.SSH_AUTH_SOCK = "/nonexistent/caller.sock";
    const r = f.fetch();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      readFileSync(join(f.log, "ssh.sock"), "utf8"),
      "/nonexistent/caller.sock",
      os,
    );
    assert.deepEqual(
      readFileSync(join(f.log, "ssh.args"), "utf8").split("\0").slice(0, 5),
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "git@github.com"],
    );
  }
});

test("shell-updates: a server Mac fetches through git-ssh-route", (t) => {
  // A HOME that a careless quoting would turn into code.
  const base = realpathSync(mkdtempSync("/tmp/su-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "we ird'$(touch x) h");
  const f = fetchingFixture(t, "darwin", home);
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  const dispatcher = join(home, ".local/bin/git-ssh-route");
  writeFileSync(
    dispatcher,
    `#!/bin/sh\nprintf '%s\\n' "$0" > "$FAKE_LOG/dispatcher"\nprintf '%s\\0' "$@" > "$FAKE_LOG/dispatcher.args"\nexit 0\n`,
  );
  chmodSync(dispatcher, 0o755);
  const r = f.fetch();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    readFileSync(join(f.log, "dispatcher"), "utf8").trim(),
    dispatcher,
  );
  assert.deepEqual(
    readFileSync(join(f.log, "dispatcher.args"), "utf8")
      .split("\0")
      .slice(0, 5),
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "git@github.com"],
  );
  assert.equal(
    existsSync(join(f.root, "x")),
    false,
    "nothing in HOME ran as code",
  );
  assert.equal(existsSync(join(base, "x")), false);

  // Not executable, or not a Mac: the string stays what it was.
  chmodSync(dispatcher, 0o644);
  rmSync(join(f.log, "ssh.sock"), { force: true });
  assert.equal(f.fetch().status, 0);
  assert.ok(existsSync(join(f.log, "ssh.sock")), "plain ssh ran");
  const linux = fetchingFixture(t, "linux", join(base, "linux-home"));
  mkdirSync(join(linux.env.HOME, ".local/bin"), { recursive: true });
  writeFileSync(
    join(linux.env.HOME, ".local/bin/git-ssh-route"),
    "#!/bin/sh\nexit 0\n",
    { mode: 0o755 },
  );
  assert.equal(linux.fetch().status, 0);
  assert.ok(existsSync(join(linux.log, "ssh.sock")), "plain ssh ran on Linux");
});

test("shell-updates: a server Mac without a key opens no 1Password and prints nothing", (t) => {
  const base = realpathSync(mkdtempSync("/tmp/su-"));
  const decoy = join(base, "d.sock");
  const agent = spawnSync("/usr/bin/ssh-agent", ["-a", decoy], {
    encoding: "utf8",
  });
  const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(agent.stdout)?.[1]);
  assert.ok(pid, agent.stderr);
  t.after(() => {
    try {
      process.kill(pid);
    } catch {
      // gone
    }
    rmSync(base, { recursive: true, force: true });
  });
  const home = join(base, "h");
  const f = fetchingFixture(t, "darwin", home);
  // The real dispatcher with a Mac copy of its library; a fake bun says terminal.
  // The Mac dispatcher runs the OpenSSH of its seam directory; the fake lives there.
  const openssh = join(base, "openssh");
  mkdirSync(openssh);
  const share = seamShare(join(base, "share"), {
    os: "darwin",
    opensshDir: openssh,
  });
  symlinkSync("/usr/bin/ssh-add", join(openssh, "ssh-add"));
  mkdirSync(join(home, ".local/share"), { recursive: true });
  symlinkSync(share, join(home, ".local/share/ssh-route"));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  copyFileSync(
    resolve("home/dot_local/bin/executable_git-ssh-route"),
    join(home, ".local/bin/git-ssh-route"),
  );
  chmodSync(join(home, ".local/bin/git-ssh-route"), 0o755);
  mkdirSync(join(home, ".local/share/mise/shims"), { recursive: true });
  writeFileSync(
    join(home, ".local/share/mise/shims/bun"),
    "#!/bin/sh\necho terminal\n",
    { mode: 0o755 },
  );
  // ssh -G answers; the fetch itself is recorded. -F keeps the real ~/.ssh/config out.
  writeFileSync(
    join(openssh, "ssh"),
    `#!/bin/sh
case " $* " in *" -G "*) echo "hostname github.com"; exit 0 ;; esac
printf '%s' "\${SSH_AUTH_SOCK-<unset>}" > "$FAKE_LOG/ssh.sock"; exit 255
`,
    { mode: 0o755 },
  );
  f.env.SSH_AUTH_SOCK = decoy;
  // The worker's own call has no -F; git-ssh-route's ssh -G is the fake above.
  const r = f.fetch();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
  assert.equal(
    readFileSync(join(f.log, "ssh.sock"), "utf8"),
    join(home, ".cache/ssh-route/run/agent.sock"),
  );
});
