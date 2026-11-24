#!/usr/bin/env node
// Runs `node --test` over the given test files, leaving out the files whose
// code is not deployed on this OS (the table is scripts/os-only-tests.mjs).
//
// With --related-staged=<file> (a `git diff --cached --name-status -z` dump) it
// runs only the files the staged paths can affect; see select-related-tests.mjs.
// This script never starts git: unit tests forbid it, and the pre-commit hook
// is the one that reads the index.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OS_ONLY, SLOW_ON } from "./os-only-tests.mjs";
import { DEFAULT_LIMIT, selectRelatedTests } from "./select-related-tests.mjs";

const PRELOAD = "./home/dot_claude/hooks/tests/preload-test-env.mjs";

// Tests override the platform to exercise the OS exclusion on any host.
const platform = process.env.RUN_UNIT_TESTS_PLATFORM || process.platform;

const args = process.argv.slice(2);
const RELATED_STAGED = "--related-staged=";
const RELATED_LIMIT = "--related-limit=";
const relatedStaged = args
  .find((arg) => arg.startsWith(RELATED_STAGED))
  ?.slice(RELATED_STAGED.length);
const limitText = args
  .find((arg) => arg.startsWith(RELATED_LIMIT))
  ?.slice(RELATED_LIMIT.length);
// The runner consumes its own options: node would reject them or, worse, read
// them as test names.
const passArgs = args.filter(
  (arg) => !arg.startsWith(RELATED_STAGED) && !arg.startsWith(RELATED_LIMIT),
);
const flags = passArgs.filter((arg) => arg.startsWith("-"));
// A file can itself spawn many shells and PTYs. CPU count is not a safe
// process budget on macOS: overlapping files starved short-lived fixtures.
// Keep the host default serial; an explicit caller limit still takes precedence.
if (
  process.platform === "darwin" &&
  !flags.some((arg) => arg.startsWith("--test-concurrency="))
) {
  flags.push("--test-concurrency=1");
}
const files = passArgs.filter((arg) => !arg.startsWith("-"));

// A renamed or deleted file would leave a stale entry that silently stops
// excluding anything, so the table is checked on every run.
for (const [file, entry] of Object.entries(SLOW_ON)) {
  if (
    Object.hasOwn(OS_ONLY, file) ||
    !entry ||
    !Array.isArray(entry.platforms) ||
    entry.platforms.length === 0 ||
    entry.platforms.some(
      (value) => typeof value !== "string" || !value.trim(),
    ) ||
    typeof entry.reason !== "string" ||
    !entry.reason.trim() ||
    typeof entry.measured !== "string" ||
    !entry.measured.trim()
  ) {
    console.error(
      `run-unit-tests: invalid or duplicate SLOW_ON entry: ${file}`,
    );
    process.exit(2);
  }
}
const stale = [
  ...new Set([...Object.keys(OS_ONLY), ...Object.keys(SLOW_ON)]),
].filter((file) => !existsSync(file));
if (stale.length > 0) {
  console.error(
    `run-unit-tests: test tables name missing files: ${stale.join(", ")}`,
  );
  process.exit(2);
}

// None of these says the tests passed: a commit that reaches them was not
// checked by this run, and the message must not read as if it was.
function stopWithoutRunning(lines) {
  for (const line of lines) console.error(`run-unit-tests: ${line}`);
  process.exit(0);
}

function reportExcluded(excluded) {
  return excluded
    .filter((entry) => !entry.slow)
    .map(
      ({ file, os, reason }) =>
        `skipping ${file} on ${platform} (${os.join(", ")} only: ${reason})`,
    );
}

function reportSlow(count) {
  if (count > 0)
    console.error(
      `run-unit-tests: skipped ${count} slow file(s) on ${platform} to keep the unit time budget; run them with RUN_SLOW_TESTS=1 bun run test`,
    );
}

function stopOverLimit(result) {
  const subject =
    result.path !== undefined
      ? `${result.path} affects every test file`
      : result.count !== undefined
        ? `${result.count} related unit test files`
        : result.reason;
  stopWithoutRunning([
    `NOT RUN: ${subject}; limit is ${result.limit} files, so no unit test was run here.`,
    ...(result.failed ? [`reason: ${result.reason}`] : []),
    "CI's `Tests (unit)` checks this change; run `bun run test` to check it locally.",
  ]);
}

let candidates = files;
if (relatedStaged !== undefined) {
  const limit = limitText === undefined ? DEFAULT_LIMIT : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1) {
    console.error(`run-unit-tests: invalid --related-limit=${limitText}`);
    process.exit(2);
  }
  let nameStatusZ;
  try {
    nameStatusZ = readFileSync(relatedStaged, "utf8");
  } catch (error) {
    stopOverLimit({
      limit,
      reason: `could not read ${relatedStaged}: ${error.message}`,
      failed: true,
    });
  }
  const result = selectRelatedTests({
    nameStatusZ,
    testFiles: files,
    readFile: (path) => readFileSync(path, "utf8"),
    platform,
    osOnly: OS_ONLY,
    slowOn: SLOW_ON,
    runSlow: process.env.RUN_SLOW_TESTS === "1",
    limit,
  });
  if (result.kind === "none") {
    stopWithoutRunning([
      "NOT RUN: no unit test is related to the staged files.",
    ]);
  }
  if (result.excluded)
    reportSlow(result.excluded.filter((entry) => entry.slow).length);
  if (result.kind === "os-excluded") {
    stopWithoutRunning([
      ...reportExcluded(result.excluded),
      `NOT RUN: every related unit test is excluded on ${platform}.`,
    ]);
  }
  if (result.kind === "over-limit") stopOverLimit(result);
  for (const line of reportExcluded(result.excluded)) {
    console.error(`run-unit-tests: ${line}`);
  }
  console.error(
    `run-unit-tests: running ${result.files.length} related unit test file(s) of ${files.length}`,
  );
  candidates = result.files;
}

let slowCount = 0;
const selected = candidates.filter((file) => {
  const entry = OS_ONLY[file];
  if (
    (!entry || entry.os.includes(platform)) &&
    relatedStaged === undefined &&
    process.env.RUN_SLOW_TESTS !== "1" &&
    SLOW_ON[file]?.platforms.includes(platform)
  ) {
    slowCount++;
    return false;
  }
  if (!entry || entry.os.includes(platform)) return true;
  if (relatedStaged === undefined) {
    console.error(
      `run-unit-tests: skipping ${file} on ${platform} (${entry.os.join(", ")} only: ${entry.reason})`,
    );
  }
  return false;
});

reportSlow(slowCount);

// node --test with no file arguments searches the working directory for every
// test, so an empty list must not reach it.
if (selected.length === 0) {
  stopWithoutRunning(["NOT RUN: no test file is left to run on this OS."]);
}

// Fixtures put Unix sockets up to about 65 bytes below the per-file temp dir
// (e.g. dotfiles-test-XXXXXX/gh-auth-shell-XXXXXX/run/gh-auth/agent.sock), and
// sun_path holds 104 bytes on macOS and 108 on Linux. A base longer than this
// makes listen() and connect() fail with EINVAL. macOS's per-user TMPDIR
// (/var/folders/xx/.../T/, about 50 bytes) is one; /tmp is short everywhere.
// Why decide by length and not by OS: the length is the actual constraint, and
// a short TMPDIR the caller chose on purpose is kept.
// Why here and not in the preload: tests that check the preload set TMPDIR for
// their own child runs and expect it to be honoured.
const MAX_TMP_BASE = 32;
const inheritedTmp = realpathSync(tmpdir());
const tmpBase =
  inheritedTmp.length <= MAX_TMP_BASE ? inheritedTmp : realpathSync("/tmp");

// Isolated workers repeatedly compile the same preload and shared modules.
// Share Node's code cache within this run, including descendant Node commands;
// keep it private and temporary so no cache state survives into another run.
const compileCache = mkdtempSync(join(tmpBase, "unit-compile-cache-"));
let result;
try {
  result = spawnSync(
    process.execPath,
    ["--import", PRELOAD, "--test", ...flags, ...selected],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        TMPDIR: tmpBase,
        NODE_COMPILE_CACHE: compileCache,
      },
    },
  );
} finally {
  rmSync(compileCache, { recursive: true, force: true });
}
if (result.error) {
  console.error(`run-unit-tests: could not start node: ${result.error}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
