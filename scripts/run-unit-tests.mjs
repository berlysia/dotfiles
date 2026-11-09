#!/usr/bin/env node
// Runs `node --test` over the given test files, leaving out the files whose
// code is not deployed on this OS.
//
// This table is the one place that says a test file belongs to one OS. Test
// files do not check process.platform themselves: a check scattered across
// files is easy to add for a symptom and never removed, and nobody can see at a
// glance which suites a macOS run leaves out.
// Why not derive the table from home/.chezmoiignore: a file there names deployed
// paths, not the test files that exercise them, and the mapping would still have
// to be written somewhere.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";

const OS_ONLY = {
  "tests/gh-auth-pty-unlock.test.ts": {
    os: ["linux"],
    reason:
      "gh-auth is deployed only on Linux (home/.chezmoiignore); pty-unlock drives util-linux script and reads /proc",
  },
  "tests/gh-auth-shell.test.mjs": {
    os: ["linux"],
    reason:
      "gh_auth_unlock.sh is deployed only on Linux (home/.chezmoiignore); the test runs it under util-linux script",
  },
};

const PRELOAD = "./home/dot_claude/hooks/tests/preload-test-env.mjs";

const args = process.argv.slice(2);
const flags = args.filter((arg) => arg.startsWith("-"));
const files = args.filter((arg) => !arg.startsWith("-"));

// A renamed or deleted file would leave a stale entry that silently stops
// excluding anything, so the table is checked on every run.
const stale = Object.keys(OS_ONLY).filter((file) => !existsSync(file));
if (stale.length > 0) {
  console.error(
    `run-unit-tests: OS_ONLY names missing files: ${stale.join(", ")}`,
  );
  process.exit(2);
}

const selected = files.filter((file) => {
  const entry = OS_ONLY[file];
  if (!entry || entry.os.includes(process.platform)) return true;
  console.error(
    `run-unit-tests: skipping ${file} on ${process.platform} (${entry.os.join(", ")} only: ${entry.reason})`,
  );
  return false;
});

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

const result = spawnSync(
  process.execPath,
  ["--import", PRELOAD, "--test", ...flags, ...selected],
  { stdio: "inherit", env: { ...process.env, TMPDIR: tmpBase } },
);
if (result.error) {
  console.error(`run-unit-tests: could not start node: ${result.error}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
