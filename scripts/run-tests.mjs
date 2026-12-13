#!/usr/bin/env node
// Runs one suite of scripts/test-suites.mjs: `node scripts/run-tests.mjs unit`.
// Further arguments go to the runner unchanged; pre-commit passes
// --related-staged this way.
import { spawnSync } from "node:child_process";
import { SUITES, suiteFiles } from "./test-suites.mjs";

const PRELOAD = "./home/dot_claude/hooks/tests/preload-test-env.mjs";
const [name, ...args] = process.argv.slice(2);

if (name === undefined || !Object.hasOwn(SUITES, name)) {
  console.error(
    `usage: node scripts/run-tests.mjs <${Object.keys(SUITES).join("|")}> [runner options]`,
  );
  process.exit(2);
}

const suite = SUITES[name];
let files;
try {
  files = suiteFiles(suite);
} catch (error) {
  console.error(`run-tests: ${error.message}`);
  process.exit(2);
}

// Only unit goes through run-unit-tests.mjs: its OS and slow-file exclusions
// keep the unit time budget, and perf and heavy must run every file, serially.
const runner =
  name === "unit"
    ? ["scripts/run-unit-tests.mjs"]
    : ["--import", PRELOAD, "--test", "--test-concurrency=1"];
const result = spawnSync(process.execPath, [...runner, ...args, ...files], {
  stdio: "inherit",
  env: { ...process.env, ...suite.env },
});
if (result.error) {
  console.error(`run-tests: could not start node: ${result.error}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
