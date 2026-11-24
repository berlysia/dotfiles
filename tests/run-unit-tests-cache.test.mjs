import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const scratch = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "unit-cache-test-")),
);
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const cacheDump = `import fs from "node:fs";
import { getCompileCacheDir } from "node:module";
import t from "node:test";
const dir = process.env.NODE_COMPILE_CACHE;
const compiled = getCompileCacheDir();
console.log("CACHE:" + JSON.stringify({ dir, mode: dir ? fs.statSync(dir).mode & 0o777 : null, ready: compiled !== undefined && fs.readdirSync(compiled).length > 0 }));
t("ok", () => {});
`;

for (const failing of [false, true]) {
  test(`workers share a private cache and remove it after ${failing ? "failure" : "success"}`, () => {
    const dir = path.join(scratch, String(failing));
    for (const name of ["scripts", "tests", "isolated-home"])
      fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.symlinkSync(path.join(repo, "home"), path.join(dir, "home"));
    for (const name of ["run-unit-tests.mjs", "select-related-tests.mjs"])
      fs.copyFileSync(
        path.join(repo, "scripts", name),
        path.join(dir, "scripts", name),
      );
    // The real OS table names repository test files this fixture lacks.
    fs.writeFileSync(
      path.join(dir, "scripts/os-only-tests.mjs"),
      "export const OS_ONLY = {}; export const SLOW_ON = {};\n",
    );
    fs.writeFileSync(path.join(dir, "tests/a.test.mjs"), cacheDump);
    fs.writeFileSync(
      path.join(dir, "tests/b.test.mjs"),
      cacheDump +
        (failing ? 't("fails", () => { throw new Error("expected"); });' : ""),
    );
    const result = spawnSync(
      process.execPath,
      ["scripts/run-unit-tests.mjs", "tests/a.test.mjs", "tests/b.test.mjs"],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: path.join(dir, "isolated-home"),
          XDG_CONFIG_HOME: path.join(dir, "config"),
          XDG_DATA_HOME: path.join(dir, "data"),
          XDG_STATE_HOME: path.join(dir, "state"),
          TMPDIR: "/tmp",
        },
      },
    );
    assert.equal(result.status, failing ? 1 : 0, result.stderr);
    const caches = [...result.stdout.matchAll(/CACHE:(\{[^\n]+\})/g)].map(
      (match) => JSON.parse(match[1]),
    );
    assert.equal(caches.length, 2, result.stdout);
    for (const cache of caches) {
      assert.equal(typeof cache.dir, "string");
      assert.match(path.basename(cache.dir), /^unit-compile-cache-/);
      assert.equal(cache.mode, 0o700);
      assert.equal(
        cache.ready,
        true,
        "workers started before the preload cache was written",
      );
      assert.equal(fs.existsSync(cache.dir), false, "cache survived the run");
    }
    assert.equal(caches[0].dir, caches[1].dir);
  });
}

for (const [platform, override, expected] of [
  // Process-heavy suites also spawn children within each file. On macOS,
  // run one file at a time unless the caller explicitly chooses otherwise.
  ["darwin", [], ["--test-concurrency=1"]],
  ["darwin", ["--test-concurrency=2"], ["--test-concurrency=2"]],
  ["linux", [], []],
]) {
  test(`${platform} worker default with ${override.length ? "an override" : "no override"} reaches node`, () => {
    const dir = path.join(scratch, `workers-${platform}-${override.length}`);
    for (const name of ["scripts", "tests", "isolated-home"])
      fs.mkdirSync(path.join(dir, name), { recursive: true });
    for (const name of ["run-unit-tests.mjs", "select-related-tests.mjs"])
      fs.copyFileSync(
        path.join(repo, "scripts", name),
        path.join(dir, "scripts", name),
      );
    // The real OS table names repository test files this fixture lacks.
    fs.writeFileSync(
      path.join(dir, "scripts/os-only-tests.mjs"),
      "export const OS_ONLY = {}; export const SLOW_ON = {};\n",
    );
    const runner = path.join(dir, "scripts/run-unit-tests.mjs");
    fs.writeFileSync(
      runner,
      `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\nprocess.execPath = process.env.FAKE_NODE;\n${fs.readFileSync(runner, "utf8").replace(/^#!.*\n/, "")}`,
    );
    const fakeNode = path.join(dir, "node");
    fs.writeFileSync(fakeNode, '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(dir, "tests/a.test.mjs"), "");
    const result = spawnSync(
      process.execPath,
      [runner, ...override, "tests/a.test.mjs"],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: path.join(dir, "isolated-home"),
          XDG_CONFIG_HOME: path.join(dir, "config"),
          XDG_DATA_HOME: path.join(dir, "data"),
          XDG_STATE_HOME: path.join(dir, "state"),
          TMPDIR: "/tmp",
          FAKE_NODE: fakeNode,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.stdout
        .split("\n")
        .filter((arg) => arg.startsWith("--test-concurrency=")),
      expected,
    );
  });
}
