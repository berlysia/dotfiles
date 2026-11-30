// Process test for ~/.local/bin/casm: it runs src/cli.ts of the casm clone with
// node, passes every argument through, and tells how to recover when the clone
// is missing. The clone is a private external, so a stand-in cli.ts is used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPER = join(REPO, "home/dot_local/bin/executable_casm");
const root = realpathSync(mkdtempSync(join(tmpdir(), "casm-wrapper-")));
after(() => rmSync(root, { recursive: true, force: true }));

const run = (env, args) =>
  spawnSync("sh", [WRAPPER, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });

function fakeClone(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src/cli.ts"),
    "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
  );
}

test("without a clone it exits 1 and names chezmoi apply", () => {
  const home = join(root, "empty-home");
  mkdirSync(home);
  const r = run({ HOME: home }, ["--help"]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /no clone at .*\.local\/share\/casm/);
  assert.match(r.stderr, /chezmoi apply/);
});

test("runs the clone under HOME and passes arguments unchanged", () => {
  const home = join(root, "home");
  fakeClone(join(home, ".local/share/casm"));
  const args = ["spawn", "codex", "--", "two words; $(not run)"];
  const r = run({ HOME: home }, args);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), args);
});

test("CASM_SRC selects another clone", () => {
  const src = join(root, "other");
  fakeClone(src);
  const r = run({ HOME: join(root, "empty-home"), CASM_SRC: src }, ["ls"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ["ls"]);
});
