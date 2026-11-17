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
import { join } from "node:path";
import { fixture, withoutTimeout } from "./lib/shell-updates-fixture.mjs";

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
