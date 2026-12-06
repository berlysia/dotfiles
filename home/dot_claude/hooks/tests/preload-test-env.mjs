// Preloaded via `node --import` before every test file's own module graph
// loads (see package.json "test" script). `node --test` runs each matched
// file in its own child process, and `--import` re-runs for each of those
// child processes, so this sets a fresh, isolated CLAUDE_LOGS_DIR per file.
//
// Why this exists: hook implementations (auto-approve.ts, session.ts, etc.)
// call into lib/centralized-logging.ts, whose log directory defaults to
// `join(homedir(), ".claude", "logs")`. Several tests invoke those hooks'
// `run()` directly without mocking the filesystem, so without this preload
// their log writes (e.g. session_id "test-session" decisions) land in the
// developer's real ~/.claude/logs/*.jsonl.
//
// centralized-logging.ts reads CLAUDE_LOGS_DIR (an override in the same
// shape as DOCUMENT_WORKFLOW_DIR) at module load time, so this must run
// before that module is first imported by anything in the test file.
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { flushCompileCache } from "node:module";
import { delimiter, join } from "node:path";
import { enableGitShim } from "./support/git-shim.mjs";

// Fixtures create directories and files without an explicit mode, so their
// modes follow the umask of whoever started the suite. Some code under test
// rejects group-writable directories (japanese-check/deps.ts), and under a
// 002 umask (RC sessions, login shells with USERGROUPS_ENAB) those fixtures
// failed while a 022 terminal passed. Pinned here, in every test process; the
// processes a test spawns inherit it.
// Why not give each mkdirSync a mode: every new call without one would bring
// the failure back. Why not UMask= on the service that starts the session:
// the suite would still depend on the caller (terminals, hooks, CI).
// A test that needs another umask sets and restores it itself.
process.umask(0o022);

// Git exports repository-local variables to hooks (GIT_DIR, GIT_INDEX_FILE,
// ...). When the test suite runs from the pre-commit hook, every `git` a test
// spawns -- even with `cwd` set to a mkdtemp fixture -- inherits them and acts
// on the repository being committed instead. From a linked worktree this
// rewrote the worktree index and, through the shared common config, set
// `core.bare=true`, `user.*` and `commit.gpgsign=false` on the main
// repository. The list is `git rev-parse --local-env-vars` (git 2.50).
for (const name of [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]) {
  delete process.env[name];
}

// The SessionStart hook exports CLAUDE_PROJECT_DIR into the Bash environment
// this suite is often started from. Hooks under test read it through
// getProjectRoot(), so a leaked value would anchor every fixture on the real
// repository instead of the process.chdir() / CLAUDE_TEST_CWD the test set up.
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.ANTIGRAVITY_AGENT;
delete process.env.ANTIGRAVITY_CONVERSATION_ID;
delete process.env.ANTIGRAVITY_APP_DATA_DIR;
delete process.env.ANTIGRAVITY_PROJECT_ID;
delete process.env.ANTIGRAVITY_SOURCE_METADATA;
delete process.env.ANTIGRAVITY_TRAJECTORY_ID;

// Non-login bash children launched by unit tests inherit BASH_ENV if the host
// exports it, which would rewrite minimal/stub PATHs via ~/.shell_common/bash_env.sh.
delete process.env.BASH_ENV;

// Scoped strictly to offline JS/TS unit/integration tests loaded with this preload:
// tests that combine `dirname(command -v bun)` with a fake/empty HOME must resolve
// the real bun binary rather than fail-closed user shims pointing at a missing HOME.
const strippedShimDirs = new Set(
  [process.env.HOME, homedir()]
    .filter((value) => typeof value === "string" && value.length > 0)
    .flatMap((homeDir) => [
      join(homeDir, ".shell_common", "safe-chain-fastpath").replace(/\/+$/, ""),
      join(homeDir, ".safe-chain", "shims").replace(/\/+$/, ""),
    ]),
);
if (typeof process.env.PATH === "string") {
  process.env.PATH = process.env.PATH.split(delimiter)
    .filter((entry) => {
      const normalized = entry === "/" ? "/" : entry.replace(/\/+$/, "");
      return !strippedShimDirs.has(normalized);
    })
    .join(delimiter);
}

// SessionStart の dotfiles-feedback の通知は、dotfiles の作業ツリーで走ると passwd の home の
// 実機の spool を読み、detached の refresh を起動する。テストの子プロセスにも引き継がれる。
// 通知を試すテストは session.ts の依存を注入して使う。
process.env.CLAUDE_HOOKS_DISABLE_FEEDBACK_NOTICE = "1";

// Repository-root session fixtures must not inherit the real overdue index.
// Due-notice tests explicitly clear this override for their isolated roots.
process.env.CLAUDE_HOOKS_DISABLE_DUE_NOTICE = "1";
// Keep hook tests from spawning `agent-learnings share sync` against the real config.
process.env.CLAUDE_HOOKS_DISABLE_SHARE_SYNC = "1";
process.env.CLAUDE_HOOKS_DISABLE_SESSION_RECALL = "1";

// Avoid spawning `agent-knowledge` against the real home cache during unrelated unit tests.
process.env.CLAUDE_HOOKS_DISABLE_KNOWLEDGE_NOTICE = "1";

// Test fixtures from mkdtemp pile up in /tmp, and systemd-tmpfiles wipes /tmp
// at boot before sysinit.target, so a week of leftovers held up WSL's dbus and
// logind for minutes. Cleaning up here rather than in each test file means a
// new test cannot leak. Each test file's process owns one directory; processes
// it spawns inherit the marker and leave removal to that owner.
const ownedTmpDir = process.env.CLAUDE_TEST_FILE_TMPDIR
  ? undefined
  : realpathSync(mkdtempSync(join(tmpdir(), "dotfiles-test-")));
if (ownedTmpDir) {
  process.env.CLAUDE_TEST_FILE_TMPDIR = ownedTmpDir;
  process.env.TMPDIR = ownedTmpDir;
}

if (!process.env.CLAUDE_LOGS_DIR) {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "claude-hooks-test-logs-")),
  );
  process.env.CLAUDE_LOGS_DIR = dir;

  // Each `node --test` child process gets its own dir (see comment above);
  // without this it would accumulate under /tmp across every test run.
  process.once("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; leftover temp dirs are harmless.
    }
  });
}

// Only `bun run test` (the unit suite) sets this, and only to exactly "1".
// perf and heavy clear it, so a value leaked from the caller does not reach
// them. See support/git-shim.mjs.
if (process.env.CLAUDE_TEST_FORBID_GIT === "1") {
  enableGitShim(process.env, process.argv[1] ?? "");
}

// Exit listeners run in registration order, and the git shim reads its record
// from under this directory in its own, so this one has to be registered last.
if (ownedTmpDir) {
  process.once("exit", () => {
    try {
      rmSync(ownedTmpDir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error(
        `preload-test-env: could not remove ${ownedTmpDir}: ${error}`,
      );
    }
  });
}

// lib/bash-parser.ts gives up on a parse after 100ms of wall clock. Under a
// loaded run that trips on ordinary commands and flips allow into deny, so
// every test process gets a patient budget. Tests that mean to cut a parse
// set 0 around that call (tests/support/parse-budget.ts). Imported last: the
// module has no static runtime imports, so loading it here initialises
// neither tree-sitter nor logging.
const { setParseBudgetMs } = await import("../lib/bash-parser.ts");
setParseBudgetMs(10_000);

// The test runner also preloads this in the parent. Publish its compiled
// modules before workers start; Node's default exit-time write is too late
// for the first workers. Without an enabled code cache this is a no-op.
flushCompileCache();
