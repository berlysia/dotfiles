// Process-level tests for step 6 of scripts/hooks/pre-commit (related unit
// tests) and for how step 7 follows it. Each case runs the real hook, runner
// and selector in a throwaway git repo, so the entrypoint wiring is exercised.
// This is heavy because it starts git; unit tests may not.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { OS_ONLY, SLOW_ON } from "../../scripts/os-only-tests.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pre-commit-unit-")));
after(() => rmSync(scratch, { recursive: true, force: true }));

// A PATH without gitleaks and codex, so the hook takes its skip branches for
// them; the other tools are the ones the hook calls.
function hookPath() {
  const bin = join(scratch, "hookbin");
  mkdirSync(bin, { recursive: true });
  const tools =
    "git bun node jq bash sh env grep sed awk head tail cat sort tr cut wc dirname basename mkdir rm cp mktemp od date uname".split(
      " ",
    );
  for (const tool of tools) {
    const found = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], {
      encoding: "utf8",
    }).stdout.trim();
    if (found) {
      try {
        symlinkSync(found, join(bin, tool));
      } catch {
        // already linked by an earlier fixture
      }
    }
  }
  return bin;
}

const PASSING = 'import t from "node:test";\nt("ok", () => {});\n';
const FAILING =
  'import t from "node:test";\nimport a from "node:assert";\nt("no", () => a.fail("x"));\n';
const REMOVE_STUB =
  'import "./lib/chezmoiremove-coverage.mjs";\nconsole.log("CHEZMOIREMOVE-UNIT-RAN");\n';
const REMOVE_HEAVY_STUB = 'console.log("CHEZMOIREMOVE-HEAVY-RAN");\n';

let counter = 0;
function newRepo(files, listed) {
  const dir = join(scratch, `repo${counter++}`);
  mkdirSync(join(dir, "scripts", "hooks"), { recursive: true });
  mkdirSync(join(dir, "tests", "lib"), { recursive: true });
  mkdirSync(join(dir, "tests", "heavy"), { recursive: true });
  const git = (...args) =>
    spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  appendFileSync(
    join(dir, ".git", "info", "exclude"),
    "/home\n/node_modules\n/staged.out\n",
  );
  symlinkSync(join(REPO, "home"), join(dir, "home"));
  symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
  for (const file of [
    "scripts/hooks/pre-commit",
    "scripts/format-staged.sh",
    "scripts/run-unit-tests.mjs",
    "scripts/select-related-tests.mjs",
    "scripts/os-only-tests.mjs",
    ".oxfmtignore",
  ]) {
    copyFileSync(join(REPO, file), join(dir, file));
  }
  writeFileSync(
    join(dir, "scripts", "lint-shell.sh"),
    "#!/usr/bin/env bash\nexit 0\n",
  );
  chmodSync(join(dir, "scripts", "lint-shell.sh"), 0o755);
  // The runner refuses to start when its OS table names a missing file.
  for (const file of new Set([
    ...Object.keys(OS_ONLY),
    ...Object.keys(SLOW_ON),
  ])) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  // The OS-exclusion case replaces the copied table and stages this file.
  writeFileSync(join(dir, "tests", "gh-auth-shell.test.mjs"), "");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "fixture",
        private: true,
        scripts: {
          "format:files":
            "oxfmt --ignore-path .oxfmtignore --no-error-on-unmatched-pattern",
          "lint:oxlint": "true",
          test: `node scripts/run-unit-tests.mjs ${listed.join(" ")}`,
        },
      },
      null,
      2,
    ),
  );
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git("add", "-A");
  assert.equal(git("commit", "-q", "-m", "base").status, 0);
  return { dir, git };
}

function runHook({ dir }, env = {}) {
  const home = join(dir, ".isolated-home");
  mkdirSync(home, { recursive: true });
  const result = spawnSync("bash", ["scripts/hooks/pre-commit"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 90_000,
    env: {
      PATH: hookPath(),
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      TMPDIR: "/tmp",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      ...env,
    },
  });
  return {
    status: result.status,
    out: `${result.stdout}\n${result.stderr}`,
  };
}

function edit(repo, path, text) {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
  repo.git("add", "--", path);
}

const count = (text, needle) => text.split(needle).length - 1;

test("a staged passing test runs alone and the hook exits 0", () => {
  const repo = newRepo({ "tests/p.test.mjs": PASSING }, ["tests/p.test.mjs"]);
  edit(repo, "tests/p.test.mjs", `${PASSING}// changed\n`);
  const r = runHook(repo);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /running 1 related unit test file\(s\) of 1/);
});

test("a staged failing test stops the commit with exit 1", () => {
  const repo = newRepo({ "tests/f.test.mjs": PASSING }, ["tests/f.test.mjs"]);
  edit(repo, "tests/f.test.mjs", FAILING);
  const r = runHook(repo);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Unit tests failed/);
});

test("a document alone runs no test and says so", () => {
  const repo = newRepo({ "tests/p.test.mjs": PASSING }, ["tests/p.test.mjs"]);
  edit(repo, "docs/a.md", "# doc\n");
  const r = runHook(repo);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /no unit test is related to the staged files/);
  assert.doesNotMatch(r.out, /running \d+ related/);
});

test("more related files than the limit exits 0 with the over-limit message", () => {
  const names = Array.from({ length: 11 }, (_, i) => `tests/t${i}.test.mjs`);
  const repo = newRepo(
    Object.fromEntries(names.map((name) => [name, PASSING])),
    names,
  );
  for (const name of names) edit(repo, name, `${PASSING}// changed\n`);
  const r = runHook(repo);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /NOT RUN: 11 related unit test files/);
  assert.match(r.out, /Tests \(unit\)/);
});

test("an OS-excluded selection runs no test", () => {
  const repo = newRepo({ "tests/p.test.mjs": PASSING }, [
    "tests/p.test.mjs",
    "tests/gh-auth-shell.test.mjs",
  ]);
  writeFileSync(
    join(repo.dir, "scripts/os-only-tests.mjs"),
    `export const OS_ONLY = { "tests/gh-auth-shell.test.mjs": { os: ["linux"], reason: "fixture" } }; export const SLOW_ON = {};\n`,
  );
  edit(repo, "tests/gh-auth-shell.test.mjs", "// changed\n");
  const r = runHook(repo, { RUN_UNIT_TESTS_PLATFORM: "darwin" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /skipping tests\/gh-auth-shell\.test\.mjs on darwin/);
  assert.match(r.out, /every related unit test is excluded/);
});

test("a staged package.json is over-limit, not a full run", () => {
  const repo = newRepo({ "tests/f.test.mjs": FAILING }, ["tests/f.test.mjs"]);
  const pkg = JSON.parse(
    spawnSync("cat", [join(repo.dir, "package.json")], { encoding: "utf8" })
      .stdout,
  );
  pkg.description = "changed";
  edit(repo, "package.json", JSON.stringify(pkg, null, 2));
  const r = runHook(repo);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /package\.json affects every test file/);
});

test("FORCE_HOOK_TESTS=1 runs the whole suite even for a document", () => {
  const repo = newRepo({ "tests/p.test.mjs": PASSING }, ["tests/p.test.mjs"]);
  edit(repo, "docs/a.md", "# doc\n");
  const r = runHook(repo, { FORCE_HOOK_TESTS: "1" });
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /related unit test|NOT RUN/);
  assert.match(r.out, /pass 1/);
});

const CHEZMOIREMOVE_FILES = {
  "tests/chezmoiremove-coverage.test.mjs": REMOVE_STUB,
  "tests/lib/chezmoiremove-coverage.mjs": "export {};\n",
  "tests/heavy/chezmoiremove-coverage.test.mjs": REMOVE_HEAVY_STUB,
};

test("step 7 runs the chezmoiremove unit file itself when step 6 only ran related tests", () => {
  const repo = newRepo(CHEZMOIREMOVE_FILES, [
    "tests/chezmoiremove-coverage.test.mjs",
  ]);
  edit(repo, "tests/lib/chezmoiremove-coverage.mjs", "export const x = 1;\n");
  const r = runHook(repo);
  assert.equal(r.status, 0, r.out);
  // Once from step 6 (selected through its import) and once from step 7.
  assert.equal(count(r.out, "CHEZMOIREMOVE-UNIT-RAN"), 2, r.out);
  assert.equal(count(r.out, "CHEZMOIREMOVE-HEAVY-RAN"), 1, r.out);
});

test("step 7 skips the chezmoiremove unit file only when FORCE_HOOK_TESTS=1 ran the whole suite", () => {
  const repo = newRepo(CHEZMOIREMOVE_FILES, [
    "tests/chezmoiremove-coverage.test.mjs",
  ]);
  edit(repo, "tests/lib/chezmoiremove-coverage.mjs", "export const x = 1;\n");
  const r = runHook(repo, { FORCE_HOOK_TESTS: "1" });
  assert.equal(r.status, 0, r.out);
  assert.equal(count(r.out, "CHEZMOIREMOVE-UNIT-RAN"), 1, r.out);
  assert.equal(count(r.out, "CHEZMOIREMOVE-HEAVY-RAN"), 1, r.out);
});

test("a staged slow test reports the exclusion without running it", () => {
  const repo = newRepo({ "tests/p.test.mjs": PASSING }, ["tests/p.test.mjs"]);
  writeFileSync(
    join(repo.dir, "scripts/os-only-tests.mjs"),
    `export const OS_ONLY = {}; export const SLOW_ON = { "tests/p.test.mjs": { platforms: ["darwin"], reason: "budget", measured: "1s" } };\n`,
  );
  edit(repo, "tests/p.test.mjs", FAILING);
  const r = runHook(repo, { RUN_UNIT_TESTS_PLATFORM: "darwin" });
  assert.equal(r.status, 0, r.out);
  assert.match(
    r.out,
    /skipped 1 slow file\(s\) on darwin.*RUN_SLOW_TESTS=1 bun run test/,
  );
  assert.doesNotMatch(r.out, /Unit tests failed/);
});
