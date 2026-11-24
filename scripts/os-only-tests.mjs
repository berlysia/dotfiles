// The one place that says a test file belongs to one OS. Test files do not
// check process.platform themselves: a check scattered across files is easy to
// add for a symptom and never removed, and nobody can see at a glance which
// suites a macOS run leaves out.
// Why not derive the table from home/.chezmoiignore: a file there names deployed
// paths, not the test files that exercise them, and the mapping would still have
// to be written somewhere.
// Why a module of its own: scripts/run-unit-tests.mjs starts node when it is
// imported, so the selector cannot take the table from it.
const GH_AUTH_PROCESS_SUITE = {
  platforms: ["darwin"],
  reason:
    "gh-auth process suite passes on macOS but exceeds the macOS unit time budget",
  measured:
    "Each file runs alone in about 1-1.5 s; adding all 10 increased the macOS unit run from about 56 s to 61-64 s (60 s cap, measured 2026-11-11 with nothing else running)",
};
export const SLOW_ON = {
  "tests/gh-auth-ghk.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-ghk-lock.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-ghk-mine-lock.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-ghk-status.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-ghk-token.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-ghtkn-onepassword.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-ghtkn-pat.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-ghtkn-unlock.test.mjs": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-unlock-org.test.ts": GH_AUTH_PROCESS_SUITE,
  "tests/gh-auth-unlock-org-process.test.ts": GH_AUTH_PROCESS_SUITE,
};
export const OS_ONLY = {
  // The CLI is deployed to WSL only (home/.chezmoiignore) and calls Linux
  // tools before powershell.exe: free, GNU ps --sort, and timeout, which macOS
  // does not have under /usr/bin:/bin. On macOS the stub never runs.
  "tests/wsl-lag-snapshot.test.mjs": {
    os: ["linux"],
    reason: "wsl-lag-snapshot calls Linux-only free, ps --sort and timeout",
  },
};
