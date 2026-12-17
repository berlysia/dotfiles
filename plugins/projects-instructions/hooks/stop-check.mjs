// Runs the repository's own fast checks before a Claude Projects thread in the cloud ends its
// turn, and sends the thread back when they fail.
//
// Projects threads merge their own PRs, and with automatic merges a CI run or a PR review per
// PR costs more than the budget allows. The local Stop hook (completion-gate) does not reach a
// cloud thread, which loads neither ~/.claude nor the repository's hooks. A plugin hook does,
// so the check that has to happen before a merge runs here, inside the session.
//
// What to run belongs to each repository: `scripts/check.sh`, as the convention in the
// Claude Code docs has it. A repository without one is skipped. The script gets CHECK_BASE,
// the commit the work branched from, so it can check only what changed.
//
// - Nothing changed since the base, or this exact tree already passed: nothing runs.
// - Exit 0: the thread may stop. Any other exit: the tail of the output goes to stderr and
//   the hook exits 2, so the thread keeps working.
// - After three failures in a row the thread may stop, with a notice, so a check that can
//   never pass does not keep it busy.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_TRIES = 3;
const CHECK_TIMEOUT_MS = 12 * 60_000;
const TAIL_LINES = 80;
const TAIL_BYTES = 8000;

function git(cwd, args, env = process.env) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}
function tryGit(cwd, args, env) {
  try {
    return git(cwd, args, env);
  } catch {
    return null;
  }
}

/** Repositories to check: the one cwd is in, or the repositories directly under cwd. */
export function findRepos(cwd) {
  const top = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  const candidates = top
    ? [top]
    : readdirSync(cwd, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(cwd, entry.name))
        .filter((dir) => existsSync(join(dir, ".git")));
  return candidates.filter((dir) =>
    existsSync(join(dir, "scripts", "check.sh")),
  );
}

/** The commit the work started from: the merge base with the remote's default branch. */
export function baseOf(repo) {
  const head = tryGit(repo, [
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  const refs = [head, "refs/remotes/origin/master", "refs/remotes/origin/main"];
  for (const ref of refs) {
    if (!ref) continue;
    const base = tryGit(repo, ["merge-base", "HEAD", ref]);
    if (base) return base;
  }
  return null;
}

/** The tree of the working directory, untracked files included, without touching the index. */
export function worktreeTree(repo) {
  const dir = join(tmpdir(), `stop-check-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const index = join(dir, "index");
  try {
    const gitIndex = git(repo, ["rev-parse", "--git-path", "index"]);
    const source = isAbsolute(gitIndex) ? gitIndex : join(repo, gitIndex);
    if (existsSync(source)) copyFileSync(source, index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(repo, ["add", "-A"], env);
    return git(repo, ["write-tree"], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function tail(text) {
  const lines = text.split("\n").slice(-TAIL_LINES).join("\n");
  return lines.length > TAIL_BYTES ? lines.slice(-TAIL_BYTES) : lines;
}

/** What to do after a run, given the failures in a row before it. */
export function verdict({ ok, triesBefore }) {
  if (ok) return { action: "pass", tries: 0 };
  const tries = triesBefore + 1;
  if (tries > MAX_TRIES) return { action: "give-up", tries: 0 };
  return { action: "retry", tries };
}

function statePath(env, session) {
  const dir = join(
    env.HOME || homedir(),
    ".claude",
    "projects-instructions",
    "stop-check",
  );
  mkdirSync(dir, { recursive: true });
  return join(
    dir,
    `${String(session || "unknown").replace(/[^A-Za-z0-9_-]/g, "_")}.json`,
  );
}
function readState(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { passed: {}, tries: 0 };
  }
}
function writeState(path, state) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  renameSync(tmp, path);
}

function runCheck(repo, base, env) {
  const result = spawnSync("bash", ["scripts/check.sh"], {
    cwd: repo,
    env: { ...env, CHECK_BASE: base },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: CHECK_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const timedOut = result.error?.code === "ETIMEDOUT";
  return {
    ok: result.status === 0,
    output: timedOut ? `${output}\n(scripts/check.sh timed out)` : output,
  };
}

/**
 * Returns `{ exit, stderr?, stdout? }`. `check` is injectable for tests; it receives
 * `(repo, base, env)` and returns `{ ok, output }`.
 */
export function run(input, { env = process.env, check = runCheck } = {}) {
  const none = { exit: 0 };
  if (env.CLAUDE_CODE_PROJECTS_SESSION !== "1") return none;
  if (env.CLAUDE_CODE_REMOTE !== "true") return none;
  if (env.CLAUDE_CODE_CHILD_SESSION !== "1") return none;
  if (input.hook_event_name !== "Stop") return none;
  const cwd = input.cwd || process.cwd();
  const path = statePath(env, input.session_id);
  const state = readState(path);
  const failures = [];
  for (const repo of findRepos(cwd)) {
    const base = baseOf(repo);
    if (!base) continue;
    const tree = worktreeTree(repo);
    const baseTree = git(repo, ["rev-parse", `${base}^{tree}`]);
    if (tree === baseTree || state.passed[repo] === tree) continue;
    const result = check(repo, base, env);
    if (result.ok) state.passed[repo] = tree;
    else failures.push({ repo, output: result.output });
  }
  const next = verdict({ ok: failures.length === 0, triesBefore: state.tries });
  state.tries = next.tries;
  writeState(path, state);
  if (next.action === "pass") return none;
  const repos = failures.map((f) => f.repo).join(", ");
  if (next.action === "give-up")
    return {
      exit: 0,
      stdout: JSON.stringify({
        systemMessage: `[stop-check] ${repos} の scripts/check.sh が ${MAX_TRIES} 回続けて失敗したまま終わる。merge する前に直すこと。`,
      }),
    };
  const body = failures
    .map((f) => `--- ${f.repo}: scripts/check.sh failed ---\n${tail(f.output)}`)
    .join("\n");
  return {
    exit: 2,
    // Not empty: with an empty stdout, a "no such file" in the output reads as a missing hook.
    stdout: "Checks failed",
    stderr:
      `${body}\n[stop-check] 検査が通るまで直してから終える（${next.tries}/${MAX_TRIES} 回目）。` +
      "検査そのものが誤っているか必要なものに届かないなら、回避せずに何が妨げているかを返事に書く。",
  };
}

async function main() {
  let input = {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    input = {};
  }
  let result = { exit: 0 };
  try {
    result = run(input);
  } catch (error) {
    process.stderr.write(`[stop-check] ${error?.message ?? error}\n`);
  }
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  process.exitCode = result.exit;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
