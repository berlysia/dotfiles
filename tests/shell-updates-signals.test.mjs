import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fixture, until, worker } from "./lib/shell-updates-fixture.mjs";

function child(f, ...args) {
  return spawn("/bin/sh", [worker, ...args], { env: f.env, stdio: "ignore" });
}

function finished(proc) {
  return new Promise((resolveExit, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
}

// Each test owns its fixture and writes no shared state; the waits are on child
// processes, so they overlap when run concurrently. A test that blocks the event
// loop (spawnSync) stays outside: it would delay the TERM another test sends.
describe("worker signals and lock hand-off", { concurrency: true }, () => {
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
    await until(
      () => existsSync(join(f.root, "started")),
      "curl did not start",
    );
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
    writeFileSync(join(lock, "token"), "123 456\n");
    writeFileSync(join(f.root, "release"), "");
    assert.equal((await done).code, 0);
    assert.equal(readFileSync(join(lock, "token"), "utf8"), "123 456\n");
  });

  test("TERM during curl releases lock without starting mise", async (t) => {
    const f = fixture(t);
    f.command("curl", 'touch "$HOME/started"; exec sleep 0.3');
    f.command("mise", 'touch "$HOME/mise-called"', join(f.root, ".local/bin"));
    const a = child(f, "chezmoi", "mise");
    const done = finished(a);
    t.after(() => a.kill());
    await until(
      () => existsSync(join(f.root, "started")),
      "curl did not start",
    );
    a.kill("SIGTERM");
    await done;
    assert.equal(existsSync(join(f.cache, "lock")), false);
    assert.equal(existsSync(join(f.root, "mise-called")), false);
  });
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
