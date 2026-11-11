// Process test: `dotfiles tailnet-ssh` hands every argument to the deployed
// script and returns its exit code. Fake node/mise record argv so the runner
// choice and the argument boundaries are observable; HOME is isolated.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const DOTFILES = new URL(
  "../home/dot_local/bin/executable_dotfiles",
  import.meta.url,
).pathname;
const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function recorder(path, exitCode) {
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$0" "$@" > "$HOME/argv"\nexit ${exitCode}\n`,
  );
  chmodSync(path, 0o755);
}

function setup({ node, mise, script = true, cat = false }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dotfiles-tailnet-")));
  roots.push(root);
  const home = join(root, "home");
  const pathDir = join(root, "path");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  mkdirSync(pathDir);
  if (script) writeFileSync(join(home, ".local/bin/tailnet-ssh.mts"), "");
  // Help output uses cat; PATH otherwise stays free of node.
  if (cat) symlinkSync(realpathSync("/bin/cat"), join(pathDir, "cat"));
  if (node) recorder(join(pathDir, "node"), 7);
  if (mise) recorder(join(home, ".local/bin/mise"), 9);
  const run = (...args) => {
    const r = spawnSync("/bin/sh", [DOTFILES, ...args], {
      env: { HOME: home, PATH: pathDir },
      encoding: "utf8",
    });
    let argv = null;
    try {
      argv = readFileSync(join(home, "argv"), "utf8").split("\n").slice(0, -1);
    } catch {}
    return { ...r, argv, home };
  };
  return run;
}

test("node on PATH: arguments reach the script unchanged and its exit code is returned", () => {
  const r = setup({ node: true, mise: true })("tailnet-ssh", "a", "b c");
  assert.equal(r.status, 7);
  assert.deepEqual(r.argv.slice(1), [
    join(r.home, ".local/bin/tailnet-ssh.mts"),
    "a",
    "b c",
  ]);
});

test("--help passes through to the script", () => {
  const r = setup({ node: true })("tailnet-ssh", "--help");
  assert.deepEqual(r.argv.slice(1), [
    join(r.home, ".local/bin/tailnet-ssh.mts"),
    "--help",
  ]);
});

test("without node, mise runs it as `mise exec -- node <script> ...`", () => {
  const r = setup({ mise: true })("tailnet-ssh", "plan");
  assert.equal(r.status, 9);
  assert.deepEqual(r.argv.slice(1), [
    "exec",
    "--",
    "node",
    join(r.home, ".local/bin/tailnet-ssh.mts"),
    "plan",
  ]);
});

test("neither node nor mise: error on stderr and non-zero exit", () => {
  const r = setup({})("tailnet-ssh", "plan");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Node\.js is required/);
  assert.equal(r.argv, null);
});

test("missing script: error names the path and exits non-zero", () => {
  const r = setup({ node: true, script: false })("tailnet-ssh", "plan");
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(join(r.home, ".local/bin/tailnet-ssh.mts")));
  assert.equal(r.argv, null);
});

test("help and tools index list tailnet-ssh", () => {
  const run = setup({ cat: true });
  assert.match(run("--help").stdout, /dotfiles tailnet-ssh/);
  assert.match(run("tools").stdout, /dotfiles tailnet-ssh/);
});
