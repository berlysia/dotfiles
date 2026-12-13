// The one place that says which test files belong to which suite. package.json
// only names the suite, so adding a test touches no shared list and two branches
// that each add one do not conflict.
//
// A suite takes every test file directly under its directories. A file that
// cannot follow that rule is named in `except` (leave it out) or `extra` (add
// it), with the reason.
import { readdirSync } from "node:fs";
import { posix } from "node:path";

const HOOK_TESTS = "home/dot_claude/hooks/tests";
const TEST_FILE = /\.test\.(?:mjs|ts)$/;

// They drive a pseudo terminal, which waits on real time.
const PTY_TESTS = [
  "tests/gh-auth-wrapper.test.mjs",
  "tests/gh-auth-pty-unlock.test.ts",
  "tests/gh-auth-pty-safety.test.ts",
];

export const SUITES = {
  unit: {
    dirs: ["tests", `${HOOK_TESTS}/unit`],
    except: PTY_TESTS,
    extra: [],
    // "1" puts a git shim first in PATH that fails any test that starts git.
    env: { CLAUDE_TEST_FORBID_GIT: "1" },
  },
  perf: {
    dirs: [`${HOOK_TESTS}/perf`],
    except: [],
    extra: [],
    // Empty, not absent: a value leaked from the caller must not reach them.
    env: { CLAUDE_TEST_FORBID_GIT: "" },
  },
  heavy: {
    dirs: [`${HOOK_TESTS}/heavy`, "tests/heavy"],
    except: [],
    extra: [
      ...PTY_TESTS,
      // Unit files whose slow cases run only with the env below.
      "tests/gh-auth-lifetime.test.ts",
      "tests/gh-auth-chezmoi.test.mjs",
    ],
    env: { CLAUDE_TEST_FORBID_GIT: "", GH_AUTH_LAUNCHD_PROCESS_TESTS: "1" },
  },
};

/**
 * The files of a suite, repo-relative and in a stable order. A name in `except`
 * or `extra` that no longer exists throws: a stale one would silently put a
 * renamed file in the wrong suite.
 */
export function suiteFiles(suite, readDir = readdirSync) {
  const listed = (dir) =>
    readDir(dir)
      .filter((name) => TEST_FILE.test(name))
      .map((name) => posix.join(dir, name));
  const missing = [...suite.except, ...suite.extra].filter(
    (file) => !listed(posix.dirname(file)).includes(file),
  );
  if (missing.length > 0) {
    throw new Error(`test suites name missing files: ${missing.join(", ")}`);
  }
  const found = suite.dirs.flatMap((dir) => {
    const files = listed(dir);
    if (files.length === 0) throw new Error(`no test file in ${dir}`);
    return files;
  });
  return [
    ...new Set([
      ...found.filter((file) => !suite.except.includes(file)),
      ...suite.extra,
    ]),
  ].sort();
}
