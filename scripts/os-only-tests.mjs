// The one place that says a test file belongs to one OS. Test files do not
// check process.platform themselves: a check scattered across files is easy to
// add for a symptom and never removed, and nobody can see at a glance which
// suites a macOS run leaves out.
// Why not derive the table from home/.chezmoiignore: a file there names deployed
// paths, not the test files that exercise them, and the mapping would still have
// to be written somewhere.
// Why a module of its own: scripts/run-unit-tests.mjs starts node when it is
// imported, so the selector cannot take the table from it.
export const OS_ONLY = {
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
  "tests/rc-sync.test.mjs": {
    os: ["linux"],
    reason:
      "rc-sync manages systemd user units; with PATH=/usr/bin:/bin the test runs it under macOS bash 3.2, where an empty array under set -u is an unbound variable",
  },
};
