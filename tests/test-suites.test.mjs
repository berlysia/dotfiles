import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { SUITES, suiteFiles } from "../scripts/test-suites.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_TESTS = "home/dot_claude/hooks/tests";
const inRepo = (dir) => readdirSync(join(REPO, dir));
const files = (name) => suiteFiles(SUITES[name], inRepo);
const testsIn = (dir) =>
  inRepo(dir)
    .filter((name) => /\.test\.\w+$/.test(name))
    .map((name) => `${dir}/${name}`);

test("every test file belongs to a suite", () => {
  const covered = new Set(Object.keys(SUITES).flatMap(files));
  const all = [
    "tests",
    "tests/heavy",
    ...["unit", "perf", "heavy"].map((name) => `${HOOK_TESTS}/${name}`),
  ].flatMap(testsIn);
  assert.deepEqual(
    all.filter((file) => !covered.has(file)),
    [],
  );
});

test("a file left out of unit runs in heavy", () => {
  const heavy = files("heavy");
  const unit = files("unit");
  for (const file of SUITES.unit.except) {
    assert.ok(heavy.includes(file), file);
    assert.ok(!unit.includes(file), file);
  }
});

test("only unit forbids git, and the others clear a leaked value", () => {
  assert.equal(SUITES.unit.env.CLAUDE_TEST_FORBID_GIT, "1");
  assert.equal(SUITES.perf.env.CLAUDE_TEST_FORBID_GIT, "");
  assert.equal(SUITES.heavy.env.CLAUDE_TEST_FORBID_GIT, "");
});

test("a new test file joins its suite, and other files do not", () => {
  const suite = { dirs: ["t"], except: ["t/b.test.ts"], extra: [], env: {} };
  const read = () => ["c.test.mjs", "a.test.ts", "b.test.ts", "helper.mjs"];
  assert.deepEqual(suiteFiles(suite, read), ["t/a.test.ts", "t/c.test.mjs"]);
});

test("a stale name and an empty directory are errors", () => {
  const read = () => ["a.test.mjs"];
  const base = { dirs: ["t"], except: [], extra: [], env: {} };
  assert.throws(
    () => suiteFiles({ ...base, except: ["t/gone.test.mjs"] }, read),
    /missing files: t\/gone\.test\.mjs/,
  );
  assert.throws(
    () => suiteFiles({ ...base, extra: ["t/gone.test.mjs"] }, read),
    /missing files/,
  );
  assert.throws(() => suiteFiles(base, () => []), /no test file in t/);
});

const dir = realpathSync(mkdtempSync(join(tmpdir(), "run-tests-")));
after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "scripts"));
for (const file of ["run-tests.mjs", "test-suites.mjs"])
  copyFileSync(join(REPO, "scripts", file), join(dir, "scripts", file));
for (const file of [
  ...Object.values(SUITES).flatMap((suite) => [
    ...suite.except,
    ...suite.extra,
    ...suite.dirs.map((path) => `${path}/sample.test.mjs`),
  ]),
]) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), "");
}
writeFileSync(
  join(dir, "scripts/run-unit-tests.mjs"),
  "console.log(JSON.stringify({ args: process.argv.slice(2), git: process.env.CLAUDE_TEST_FORBID_GIT })); process.exit(7);\n",
);
const run = (...args) =>
  spawnSync(process.execPath, ["scripts/run-tests.mjs", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: dir, CLAUDE_TEST_FORBID_GIT: "" },
  });

test("unit hands its files, the options and the env to the runner, and returns its exit code", () => {
  const result = run("unit", "--related-staged=/x y");
  assert.equal(result.status, 7, result.stderr);
  const seen = JSON.parse(result.stdout);
  assert.equal(seen.git, "1");
  assert.deepEqual(seen.args.slice(0, 1), ["--related-staged=/x y"]);
  assert.ok(seen.args.includes("tests/sample.test.mjs"));
});

test("an unknown or absent suite runs nothing", () => {
  for (const args of [[], ["all"], ["toString"]]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage: .*<unit\|perf\|heavy>/);
  }
});
