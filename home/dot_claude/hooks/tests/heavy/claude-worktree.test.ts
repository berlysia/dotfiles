import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { basename, join } from "node:path";
import { after, describe, it } from "node:test";
import {
  cleanupSubagentWorktree,
  createWorktree,
  removeWorktree,
} from "../../lib/claude-worktree.ts";
import type {
  CreateResult,
  RemoveResult,
  SubagentCleanupResult,
} from "../../lib/claude-worktree.ts";
import { DEADLINE_MS, KIND_LIMIT_MS } from "../../lib/claude-worktree-git.ts";
import type { Deps } from "../../lib/claude-worktree-git.ts";
import { currentRoot } from "../../lib/worktree-locations.ts";
import { reserveMarker } from "../../lib/worktree-marker.ts";
import {
  GIT_FAILURE,
  GIT_TIMEOUT,
  addLinkedWorktree,
  createBareWithLinkedWorktree,
  createEmptyRepo,
  createRepo,
  createRepoWithNewlinePath,
  createTempTracker,
  createWorktreesInParallel,
  git,
  interceptGit,
  withReadOnlyDir,
} from "../support/claude-worktree-fixture.ts";
import type { Repo } from "../support/claude-worktree-fixture.ts";

const temp = createTempTracker();
const originalHome = process.env.HOME;
const testHome = temp.make("cwt-home-");
process.env.HOME = testHome;
after(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  temp.cleanup();
});

const isRoot = process.getuid?.() === 0;

function create(
  repo: Repo,
  name: string,
  deps?: Deps,
  cwd = repo.dir,
): CreateResult {
  return createWorktree({ name, cwd }, deps);
}

function expectOk(result: CreateResult): Extract<CreateResult, { ok: true }> {
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error("unreachable");
  return result;
}

function expectFail(
  result: CreateResult,
  reason: Extract<CreateResult, { ok: false }>["reason"],
): Extract<CreateResult, { ok: false }> {
  assert.equal(result.ok, false, JSON.stringify(result));
  if (result.ok) throw new Error("unreachable");
  assert.equal(result.reason, reason, result.message);
  return result;
}

function branchExists(repo: Repo, branch: string): boolean {
  return git(repo.dir, "branch", "--list", branch) !== "";
}

function worktreePath(repo: Repo, branch: string): string {
  return join(currentRoot(repo.commonDir, testHome), branch);
}

function listedPaths(repo: Repo): string[] {
  return git(repo.dir, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function snapshotRefs(repo: Repo, name: string): string[] {
  return git(
    repo.dir,
    "for-each-ref",
    "--format=%(refname)",
    `refs/claude-worktree/worktree-${name}/`,
  )
    .split("\n")
    .filter(Boolean);
}

describe("createWorktree: placement and base", () => {
  it("C09: branches from origin/HEAD into ~/worktrees/<repo>/worktree-<name>", () => {
    const repo = createRepo(temp, { origin: true, localAhead: true });
    assert.notEqual(repo.originSha, repo.baseSha);
    const result = expectOk(create(repo, "bold-oak-a3f2"));
    assert.equal(result.path, worktreePath(repo, "worktree-bold-oak-a3f2"));
    assert.equal(result.reused, false);
    assert.deepEqual(result.warnings, []);
    assert.equal(
      git(repo.dir, "rev-parse", "worktree-bold-oak-a3f2"),
      repo.originSha,
    );
    assert.equal(
      git(result.path, "symbolic-ref", "HEAD"),
      "refs/heads/worktree-bold-oak-a3f2",
    );
  });

  it("C10: falls back to HEAD with a warning when origin/HEAD is missing", () => {
    const repo = createRepo(temp);
    const result = expectOk(create(repo, "no-origin"));
    assert.equal(
      git(repo.dir, "rev-parse", "worktree-no-origin"),
      repo.baseSha,
    );
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? "", /origin\/HEAD not found/);
    assert.match(result.warnings[0] ?? "", /main/);
  });

  it("C11: from inside a linked worktree, places under the main repo's worktree root", () => {
    const repo = createRepo(temp);
    const linked = addLinkedWorktree(temp, repo, "human-branch");
    const result = expectOk(create(repo, "from-linked", undefined, linked));
    assert.equal(result.path, worktreePath(repo, "worktree-from-linked"));
  });

  it("C12: creating the same name twice reuses the worktree", () => {
    const repo = createRepo(temp);
    const first = expectOk(create(repo, "twice"));
    const countAfterFirst = listedPaths(repo).length;
    const second = expectOk(create(repo, "twice"));
    assert.equal(second.path, first.path);
    assert.equal(second.reused, true);
    assert.equal(listedPaths(repo).length, countAfterFirst);
  });

  it("C13: the new branch has a single reflog entry 'branch: Created from '", () => {
    const repo = createRepo(temp);
    expectOk(create(repo, "reflog"));
    const entries = git(
      repo.dir,
      "reflog",
      "show",
      "--format=%gs",
      "refs/heads/worktree-reflog",
    ).split("\n");
    assert.equal(entries.length, 1);
    assert.ok(entries[0]?.startsWith("branch: Created from "), entries[0]);
  });
});

describe("createWorktree: validation", () => {
  const invalidNames = [
    "a/b",
    "../x",
    "-x",
    "",
    "x".repeat(101),
    "foo.",
    "foo.lock",
    "a..b",
    "foo\n",
    "a b",
    "a\x00b",
    "a@{b",
  ];
  for (const name of invalidNames) {
    it(`C14: rejects ${JSON.stringify(name.length > 20 ? `${name.slice(0, 8)}...(${name.length})` : name)}`, () => {
      const repo = createRepo(temp);
      const before = listedPaths(repo);
      expectFail(create(repo, name), "invalid-name");
      assert.deepEqual(listedPaths(repo), before);
      assert.equal(existsSync(join(repo.commonDir, "worktree")), false);
      assert.equal(git(repo.dir, "branch", "--list", "worktree-*"), "");
    });
  }

  it("C14: accepts names Claude Code generates and a 100 char name", () => {
    const repo = createRepo(temp);
    for (const name of [
      "agent-a278c2e632b92ee6c",
      "bridge-cse_01AbC",
      "x".repeat(100),
    ]) {
      expectOk(create(repo, name));
    }
  });

  it("C15: not-git for a directory outside any repo", () => {
    const dir = temp.make("cwt-nogit-");
    expectFail(createWorktree({ name: "x", cwd: dir }), "not-git");
    expectFail(
      createWorktree({ name: "x", cwd: join(dir, "missing") }),
      "not-git",
    );
  });

  it("C15: bare-repo when the main entry is bare", () => {
    const { linkedDir } = createBareWithLinkedWorktree(temp);
    expectFail(createWorktree({ name: "x", cwd: linkedDir }), "bare-repo");
  });

  it("C15: a bare repo dir as cwd is refused too (safe.bareRepository may hide it)", () => {
    const { bareDir } = createBareWithLinkedWorktree(temp);
    const result = createWorktree({ name: "x", cwd: bareDir });
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(["not-git", "bare-repo"].includes(result.reason));
  });

  it("C15: no-base-commit for a repo without commits", () => {
    const dir = createEmptyRepo(temp);
    expectFail(createWorktree({ name: "x", cwd: dir }), "no-base-commit");
    assert.equal(existsSync(join(dir, ".git", "worktree")), false);
  });

  it("C16: symlinked-dir when the current repo root is a symlink", () => {
    const repo = createRepo(temp);
    const elsewhere = temp.make("cwt-elsewhere-");
    mkdirSync(join(testHome, "worktrees"), { recursive: true });
    symlinkSync(elsewhere, join(testHome, "worktrees", basename(repo.dir)));
    expectFail(create(repo, "x"), "symlinked-dir");
    assert.equal(branchExists(repo, "worktree-x"), false);
  });

  it("T4: an unmarked current repo root is not adopted", () => {
    const repo = createRepo(temp);
    const root = currentRoot(repo.commonDir, testHome);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "keep.txt"), "keep\n");
    expectFail(create(repo, "unmarked"), "path-occupied");
    assert.equal(existsSync(join(root, ".common-dir")), false);
    assert.equal(branchExists(repo, "worktree-unmarked"), false);
    assert.equal(listedPaths(repo).length, 1);
    assert.equal(existsSync(join(root, "keep.txt")), true);
  });

  it("T4: a marker owned by another repo is unchanged and blocks creation", () => {
    const repo = createRepo(temp);
    const other = createRepo(temp);
    const root = currentRoot(repo.commonDir, testHome);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, ".common-dir"),
      `${realpathSync(other.commonDir)}\n`,
    );
    const markerBefore = readFileSync(join(root, ".common-dir"), "utf8");
    expectFail(create(repo, "conflict"), "path-occupied");
    assert.equal(readFileSync(join(root, ".common-dir"), "utf8"), markerBefore);
    assert.equal(branchExists(repo, "worktree-conflict"), false);
    assert.equal(listedPaths(repo).length, 1);
  });

  it("T4: a healthy WorktreeCreate location is marked and used", () => {
    const repo = createRepo(temp);
    const result = expectOk(create(repo, "foo"));
    assert.equal(result.path, worktreePath(repo, "worktree-foo"));
    assert.equal(
      readFileSync(
        join(currentRoot(repo.commonDir, testHome), ".common-dir"),
        "utf8",
      ),
      `${realpathSync(repo.commonDir)}\n`,
    );
  });
});

describe("createWorktree: occupied placement", () => {
  it("C17: unregistered directory at the target", () => {
    const repo = createRepo(temp);
    mkdirSync(worktreePath(repo, "worktree-occ"), { recursive: true });
    assert.equal(expectOk(create(repo, "occ")).reused, false);
  });

  it("C17: broken symlink at the target", () => {
    const repo = createRepo(temp);
    mkdirSync(currentRoot(repo.commonDir, testHome), { recursive: true });
    symlinkSync("/nonexistent-target", worktreePath(repo, "worktree-broken"));
    expectFail(create(repo, "broken"), "path-occupied");
    assert.equal(branchExists(repo, "worktree-broken"), false);
  });

  it("C17: registered but detached", () => {
    const repo = createRepo(temp);
    const made = expectOk(create(repo, "det"));
    git(made.path, "checkout", "-q", "--detach");
    const head = git(made.path, "rev-parse", "HEAD");
    const reused = expectOk(create(repo, "det"));
    assert.equal(reused.reused, true);
    assert.equal(reused.path, made.path);
    assert.equal(reused.warnings.length, 1);
    assert.equal(git(made.path, "rev-parse", "HEAD"), head);
    assert.ok(existsSync(made.path));
  });

  it("C17: registered but HEAD does not resolve to a commit", () => {
    const repo = createRepo(temp);
    const made = expectOk(create(repo, "unborn"));
    git(repo.dir, "update-ref", "-d", "refs/heads/worktree-unborn");
    const result = expectOk(create(repo, "unborn"));
    assert.equal(result.path, made.path);
    assert.equal(result.reused, true);
    assert.equal(result.warnings.length, 1);
    assert.equal(
      git(made.path, "symbolic-ref", "HEAD"),
      "refs/heads/worktree-unborn",
    );
    assert.ok(existsSync(made.path));
  });

  it("C17: prunable registration is reattached without losing commits or unrelated registrations", () => {
    const repo = createRepo(temp);
    const made = expectOk(create(repo, "prun"));
    commitIn(made.path, "saved.txt");
    const tip = git(made.path, "rev-parse", "HEAD");
    const away = addLinkedWorktree(temp, repo, "away");
    rmSync(away, { recursive: true });
    rmSync(made.path, { recursive: true, force: true });
    const result = expectOk(create(repo, "prun"));
    assert.equal(result.reused, true);
    assert.equal(git(result.path, "rev-parse", "HEAD"), tip);
    assert.equal(
      readFileSync(join(result.path, "saved.txt"), "utf8"),
      "saved.txt\n",
    );
    assert.ok(listedPaths(repo).includes(away));
    assert.ok(listedPaths(repo).includes(made.path));
    assert.equal(branchExists(repo, "worktree-prun"), true);
  });

  it("C18: a branch with no worktree is branch-exists and is kept", () => {
    const repo = createRepo(temp);
    git(repo.dir, "branch", "worktree-lonely");
    moveTip(repo, "worktree-lonely");
    const before = git(repo.dir, "rev-parse", "worktree-lonely");
    const log = git(repo.dir, "reflog", "show", "worktree-lonely");
    const result = expectFail(create(repo, "lonely"), "branch-exists");
    assert.deepEqual(result.recovery, {
      argv: ["git", "config", "branch.worktree-lonely.claudeWorktree", "true"],
      cwd: repo.dir,
    });
    assert.equal(git(repo.dir, "reflog", "show", "worktree-lonely"), log);
    assert.equal(git(repo.dir, "rev-parse", "worktree-lonely"), before);
    assert.equal(existsSync(worktreePath(repo, "worktree-lonely")), false);
  });
});

function initializing(
  repo: Repo,
  name: string,
  old = true,
): { path: string; admin: string } {
  commitIn(repo.dir, "b.txt");
  const path = worktreePath(repo, `worktree-${name}`);
  assert.equal(reserveMarker(repo.commonDir, testHome, path).kind, "ok-same");
  git(repo.dir, "config", `branch.worktree-${name}.claudeWorktree`, "true");
  git(
    repo.dir,
    "worktree",
    "add",
    "--no-checkout",
    "-b",
    `worktree-${name}`,
    path,
  );
  git(repo.dir, "worktree", "lock", "--reason", "initializing", path);
  const admin = readFileSync(join(path, ".git"), "utf8").trim().slice(8);
  if (old) {
    const time = new Date(Date.now() - KIND_LIMIT_MS.add - 1000);
    utimesSync(join(admin, "locked"), time, time);
  }
  return { path, admin };
}

describe("createWorktree: resume matrix", () => {
  it("R28: stale initializing with a missing directory is unlocked and reattached", () => {
    const repo = createRepo(temp);
    const { path, admin } = initializing(repo, "missing-init");
    const tip = git(repo.dir, "rev-parse", "worktree-missing-init");
    const log = git(repo.dir, "reflog", "show", "worktree-missing-init");
    const unrelated = addLinkedWorktree(temp, repo, "unrelated-missing-init");
    rmSync(unrelated, { recursive: true });
    rmSync(path, { recursive: true });
    const { deps, calls } = interceptGit();
    const result = expectOk(create(repo, "missing-init", deps));
    assert.equal(result.path, path);
    assert.equal(result.reused, true);
    assert.equal(git(path, "rev-parse", "HEAD"), tip);
    assert.equal(git(repo.dir, "reflog", "show", "worktree-missing-init"), log);
    assert.equal(readFileSync(join(path, "b.txt"), "utf8"), "b.txt\n");
    assert.equal(existsSync(join(admin, "locked")), false);
    assert.ok(listedPaths(repo).includes(unrelated));
    const unlock = calls.findIndex(
      (call) => call.args.join(" ") === `worktree unlock -- ${path}`,
    );
    const removal = calls.findIndex(
      (call) =>
        call.args.join(" ") === `worktree remove --force --force -- ${path}`,
    );
    assert.ok(unlock >= 0 && removal > unlock);
    assert.deepEqual(
      calls
        .filter(
          (call) => call.args[0] === "worktree" && call.args[1] === "remove",
        )
        .map((call) => call.args.at(-1)),
      [path],
    );
  });

  for (const command of ["add", "branch"] as const) {
    it(`R23: persistent ${command} failure stops after at most three attempts`, () => {
      const repo = createRepo(temp);
      let clock = 0;
      const failure = {
        ...GIT_FAILURE,
        stderr: `fatal: persistent ${command} failure`,
      };
      const { deps, calls } = interceptGit(
        [
          {
            match:
              command === "add"
                ? ["worktree", "add"]
                : ["branch", "--no-track"],
            replace: failure,
            times: Infinity,
          },
        ],
        { now: () => clock },
      );
      deps.sleep = (ms) => {
        clock += Math.max(ms, 10_000);
      };
      const result = expectFail(
        create(repo, `persistent-${command}`, deps),
        "git-failed",
      );
      const attempts = calls.filter((call) =>
        command === "add"
          ? call.args[0] === "worktree" && call.args[1] === "add"
          : call.args[0] === "branch",
      );
      assert.ok(attempts.length <= 3, `${attempts.length} ${command} attempts`);
      assert.ok(clock < DEADLINE_MS / 4, `${clock} ms elapsed`);
      assert.match(result.message, new RegExp(`persistent ${command} failure`));
    });
  }

  it("R24: branch and add failures share one attempt limit", () => {
    const repo = createRepo(temp);
    let clock = 0;
    const { deps, calls } = interceptGit(
      [
        { match: ["branch", "--no-track"], replace: GIT_FAILURE },
        {
          match: ["worktree", "add"],
          replace: { ...GIT_FAILURE, stderr: "fatal: last add failure" },
          times: Infinity,
        },
      ],
      { now: () => clock },
    );
    deps.sleep = (ms) => {
      clock += Math.max(ms, 10_000);
    };
    const result = expectFail(
      create(repo, "mixed-failures", deps),
      "git-failed",
    );
    const addAttempts = calls.filter(
      (call) => call.args[0] === "worktree" && call.args[1] === "add",
    ).length;
    assert.ok(
      1 + addAttempts <= 3,
      `${1 + addAttempts} failed branch/add attempts`,
    );
    assert.ok(clock < DEADLINE_MS / 4, `${clock} ms elapsed`);
    assert.match(result.message, /last add failure/);
  });

  it("R25: persistent lookup failures after a failed add are bounded", () => {
    const repo = createRepo(temp);
    let clock = 0;
    let addFailed = false;
    const { deps, calls } = interceptGit(
      [
        {
          match: ["worktree", "add"],
          replace: () => {
            addFailed = true;
            return GIT_TIMEOUT;
          },
        },
        {
          match: (call) =>
            addFailed && call.args[0] === "worktree" && call.args[1] === "list",
          replace: {
            ...GIT_FAILURE,
            stderr: "fatal: lookup stays unavailable",
          },
          times: Infinity,
        },
      ],
      { now: () => clock },
    );
    deps.sleep = (ms) => {
      clock += Math.max(ms, 10_000);
    };
    const result = expectFail(
      create(repo, "lookup-failure", deps),
      "git-failed",
    );
    const lookups =
      calls.filter(
        (call) => call.args[0] === "worktree" && call.args[1] === "list",
      ).length - 1;
    assert.ok(lookups <= 3, `${lookups} failed lookups`);
    assert.ok(clock < DEADLINE_MS / 4, `${clock} ms elapsed`);
    assert.match(result.message, /lookup stays unavailable/);
  });

  it("R26: a config lock that never clears also stops promptly", () => {
    const repo = createRepo(temp);
    let clock = 0;
    const { deps, calls } = interceptGit(
      [
        {
          match: [
            "config",
            "branch.worktree-config-stuck.claudeWorktree",
            "true",
          ],
          replace: {
            ...GIT_FAILURE,
            stderr:
              "error: could not lock config file .git/config: File exists",
          },
          times: Infinity,
        },
      ],
      { now: () => clock },
    );
    deps.sleep = (ms) => {
      clock += Math.max(ms, 10_000);
    };
    const result = expectFail(create(repo, "config-stuck", deps), "git-failed");
    assert.ok(
      calls.filter(
        (call) => call.args[0] === "config" && call.kind === "branch",
      ).length <= 3,
    );
    assert.ok(clock < DEADLINE_MS / 4, `${clock} ms elapsed`);
    assert.match(result.message, /could not lock config file/);
  });

  it("R27: a young initializing lock can wait for more than three polls", () => {
    const repo = createRepo(temp);
    const { path } = initializing(repo, "long-wait", false);
    git(path, "read-tree", "HEAD");
    git(path, "checkout-index", "-a");
    let clock = Date.now();
    let sleeps = 0;
    const { deps } = interceptGit([], { now: () => clock });
    deps.sleep = (ms) => {
      clock += ms;
      if (++sleeps === 5) git(repo.dir, "worktree", "unlock", path);
    };
    assert.equal(expectOk(create(repo, "long-wait", deps)).path, path);
    assert.equal(sleeps, 5);
  });

  it("R22: a transient list failure after an add timeout is re-evaluated", () => {
    const repo = createRepo(temp);
    let addFailed = false;
    const { deps } = interceptGit([
      {
        match: ["worktree", "add"],
        replace: () => {
          addFailed = true;
          return GIT_TIMEOUT;
        },
      },
      {
        match: (call) =>
          addFailed && call.args[0] === "worktree" && call.args[1] === "list",
        replace: GIT_FAILURE,
      },
    ]);
    const result = expectOk(create(repo, "timeout-recheck", deps));
    assert.equal(result.reused, true);
    assert.equal(git(result.path, "rev-parse", "HEAD"), repo.baseSha);
  });
  it("R21: an unreadable target is never mistaken for a missing registration", () => {
    const repo = createRepo(temp);
    const path = expectOk(create(repo, "unreadable")).path;
    const root = currentRoot(repo.commonDir, testHome).slice(0, -1);
    renameSync(root, join(temp.make("cwt-unreadable-saved-"), "saved"));
    symlinkSync(root, root);
    const { deps, calls } = interceptGit();
    expectFail(create(repo, "unreadable", deps), "symlinked-dir");
    assert.ok(listedPaths(repo).includes(path));
    assert.equal(
      calls.some(
        (call) => call.args[0] === "worktree" && call.args[1] === "remove",
      ),
      false,
    );
  });
  it("R20: checkout failures other than existing-file refusals remain failures", () => {
    const repo = createRepo(temp);
    const { path, admin } = initializing(repo, "checkout-error");
    writeFileSync(join(path, "a.txt"), "a\n");
    writeFileSync(join(path, "b.txt"), "b.txt\n");
    const { deps } = interceptGit([
      { match: ["checkout-index", "-a"], replace: GIT_FAILURE },
    ]);
    const result = expectFail(
      create(repo, "checkout-error", deps),
      "git-failed",
    );
    assert.match(result.message, /injected failure/);
    assert.equal(
      readFileSync(join(admin, "locked"), "utf8").trim(),
      "initializing",
    );
  });
  it("R18: a repair exception preserves initializing metadata", () => {
    const repo = createRepo(temp);
    const { path, admin } = initializing(repo, "repair-throw");
    writeFileSync(join(path, "a.txt"), "edited\n");
    const { deps } = interceptGit([
      {
        match: ["read-tree", "HEAD"],
        replace: () => {
          throw new Error("repair exception");
        },
      },
    ]);
    expectFail(create(repo, "repair-throw", deps), "git-failed");
    assert.equal(
      readFileSync(join(admin, "locked"), "utf8").trim(),
      "initializing",
    );
  });
  it("R15: interrupted repair stays initializing and the next call completes it", () => {
    const repo = createRepo(temp);
    const { path, admin } = initializing(repo, "repair-retry");
    writeFileSync(join(path, "a.txt"), "edited\n");
    const { deps } = interceptGit([
      { match: ["read-tree", "HEAD"], replace: GIT_FAILURE },
    ]);
    expectFail(create(repo, "repair-retry", deps), "git-failed");
    assert.equal(
      readFileSync(join(admin, "locked"), "utf8").trim(),
      "initializing",
    );
    const resumed = interceptGit([], {
      now: () => Date.now() + KIND_LIMIT_MS.add + 1000,
    }).deps;
    assert.equal(expectOk(create(repo, "repair-retry", resumed)).path, path);
    assert.equal(readFileSync(join(path, "a.txt"), "utf8"), "edited\n");
    assert.equal(readFileSync(join(path, "b.txt"), "utf8"), "b.txt\n");
  });

  it("R16: an empty target behind a symlinked parent is not removed", () => {
    const repo = createRepo(temp);
    const outside = temp.make("cwt-empty-outside-");
    const path = join(outside, "worktree-empty-link");
    mkdirSync(path);
    symlinkSync(outside, currentRoot(repo.commonDir, testHome).slice(0, -1));
    expectFail(create(repo, "empty-link"), "symlinked-dir");
    assert.equal(existsSync(path), true);
  });
  it("R14: a fresh index lock keeps the initializing state for the next call", () => {
    const repo = createRepo(temp);
    const { path, admin } = initializing(repo, "index-active");
    writeFileSync(join(path, "a.txt"), "a\n");
    writeFileSync(join(admin, "index.lock"), "active");
    const result = expectFail(create(repo, "index-active"), "path-occupied");
    assert.ok(result.recovery);
    assert.equal(
      readFileSync(join(admin, "locked"), "utf8").trim(),
      "initializing",
    );
    assert.equal(readFileSync(join(admin, "index.lock"), "utf8"), "active");
  });
  it("R13: a concurrent config writer is retried before creating the branch", () => {
    const repo = createRepo(temp);
    const { deps } = interceptGit([
      {
        match: ["config", "branch.worktree-config-race.claudeWorktree", "true"],
        replace: {
          ...GIT_FAILURE,
          stderr: "error: could not lock config file .git/config: File exists",
        },
      },
    ]);
    expectOk(create(repo, "config-race", deps));
  });
  it("R01: switched HEAD is reused unchanged with one warning", () => {
    const repo = createRepo(temp);
    const path = expectOk(create(repo, "switch")).path;
    git(path, "switch", "-c", "feat/x");
    const head = git(path, "rev-parse", "HEAD");
    const result = expectOk(create(repo, "switch"));
    assert.equal(result.path, path);
    assert.equal(result.reused, true);
    assert.equal(result.warnings.length, 1);
    assert.equal(git(path, "symbolic-ref", "HEAD"), "refs/heads/feat/x");
    assert.equal(git(path, "rev-parse", "HEAD"), head);
  });

  it("R02: an owned branch with a commit is reattached without moving tip or reflog", () => {
    const repo = createRepo(temp);
    git(repo.dir, "branch", "worktree-owned");
    moveTip(repo, "worktree-owned");
    git(repo.dir, "config", "branch.worktree-owned.claudeWorktree", "true");
    const tip = git(repo.dir, "rev-parse", "worktree-owned");
    const log = git(repo.dir, "reflog", "show", "worktree-owned");
    const result = expectOk(create(repo, "owned"));
    assert.equal(result.reused, true);
    assert.equal(
      git(result.path, "symbolic-ref", "HEAD"),
      "refs/heads/worktree-owned",
    );
    assert.equal(git(result.path, "rev-parse", "HEAD"), tip);
    assert.equal(git(repo.dir, "reflog", "show", "worktree-owned"), log);
  });

  it("R03: a legacy registration is reused at its legacy path", () => {
    const repo = createRepo(temp);
    const path = join(repo.commonDir, "worktree", "worktree-legacy");
    git(repo.dir, "worktree", "add", "-b", "worktree-legacy", path);
    const result = expectOk(create(repo, "legacy"));
    assert.equal(result.path, path);
    assert.equal(result.reused, true);
  });

  it("R04: an occupied unregistered directory returns recovery and preserves files", () => {
    const repo = createRepo(temp);
    const path = worktreePath(repo, "worktree-occupied");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "notes.txt"), "keep");
    const result = expectFail(create(repo, "occupied"), "path-occupied");
    assert.ok(result.recovery);
    assert.equal(result.path, path);
    assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "keep");
  });

  it("R05: an owned branch checked out outside managed roots is preserved with recovery", () => {
    const repo = createRepo(temp);
    const elsewhere = addLinkedWorktree(temp, repo, "worktree-away");
    git(repo.dir, "config", "branch.worktree-away.claudeWorktree", "true");
    const log = git(repo.dir, "reflog", "show", "worktree-away");
    const result = expectFail(create(repo, "away"), "branch-exists");
    assert.ok(result.recovery);
    assert.equal(git(repo.dir, "reflog", "show", "worktree-away"), log);
    assert.equal(git(elsewhere, "rev-parse", "HEAD"), repo.baseSha);
  });

  it("R06: stale initializing repairs a partial checkout and index lock", () => {
    const repo = createRepo(temp);
    const { path, admin } = initializing(repo, "partial-init");
    writeFileSync(join(path, "a.txt"), "a\n");
    writeFileSync(join(admin, "index.lock"), "");
    const old = new Date(Date.now() - KIND_LIMIT_MS.add - 1000);
    utimesSync(join(admin, "index.lock"), old, old);
    const { deps, calls } = interceptGit();
    const result = expectOk(create(repo, "partial-init", deps));
    assert.equal(result.reused, true);
    for (const file of ["a.txt", "b.txt"])
      assert.equal(
        readFileSync(join(path, file), "utf8"),
        `${git(path, "show", `HEAD:${file}`)}\n`,
      );
    assert.equal(existsSync(join(admin, "locked")), false);
    assert.equal(existsSync(join(admin, "index.lock")), false);
    assert.equal(
      calls.some(
        (c) =>
          c.args.includes("prune") ||
          (c.args[1] === "add" && c.args.includes("-f")),
      ),
      false,
    );
    assert.ok(
      calls.some(
        (c) => c.args[0] === "checkout-index" && !c.args.includes("-f"),
      ),
    );
  });

  it("R07: stale initializing holding only .git is removed and reattached", () => {
    const repo = createRepo(temp);
    const { path } = initializing(repo, "empty-init");
    assert.deepEqual(readdirSync(path), [".git"]);
    const { deps, calls } = interceptGit();
    const result = expectOk(create(repo, "empty-init", deps));
    assert.equal(result.path, path);
    assert.equal(readFileSync(join(path, "b.txt"), "utf8"), "b.txt\n");
    assert.ok(
      calls.some(
        (c) =>
          c.args.join(" ") === `worktree remove --force --force -- ${path}`,
      ),
    );
  });

  it("R08: stale initializing preserves tracked edits and untracked notes and warns with counts", () => {
    const repo = createRepo(temp);
    const { path } = initializing(repo, "work-init");
    writeFileSync(join(path, "a.txt"), "edited\n");
    writeFileSync(join(path, "notes.txt"), "private\n");
    const result = expectOk(create(repo, "work-init"));
    assert.equal(result.reused, true);
    assert.equal(readFileSync(join(path, "a.txt"), "utf8"), "edited\n");
    assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "private\n");
    assert.equal(readFileSync(join(path, "b.txt"), "utf8"), "b.txt\n");
    assert.match(result.warnings.join("\n"), /1.*modified.*1.*untracked/);
  });

  it("R09: fresh initializing waits up to the shared deadline and gives retry recovery", () => {
    const repo = createRepo(temp);
    const { path, admin } = initializing(repo, "wait-init", false);
    let clock = Date.now();
    let sleeps = 0;
    const { deps } = interceptGit([], { now: () => clock });
    Object.assign(deps, {
      sleep: () => {
        sleeps++;
        clock += DEADLINE_MS;
      },
    });
    const result = expectFail(create(repo, "wait-init", deps), "path-occupied");
    assert.ok(sleeps > 0);
    assert.ok(result.recovery);
    assert.equal(existsSync(join(admin, "locked")), true);
    assert.deepEqual(readdirSync(path), [".git"]);
  });

  it("R10: initializing lock released while waiting is reused", () => {
    const repo = createRepo(temp);
    const { path } = initializing(repo, "released-init", false);
    git(path, "read-tree", "HEAD");
    git(path, "checkout-index", "-a");
    let sleeps = 0;
    const { deps } = interceptGit();
    Object.assign(deps, {
      sleep: () => {
        sleeps++;
        git(repo.dir, "worktree", "unlock", path);
      },
    });
    const result = expectOk(create(repo, "released-init", deps));
    assert.ok(sleeps > 0);
    assert.equal(result.path, path);
    assert.equal(result.reused, true);
  });

  it("R11: two processes reattach one owned branch at the same path", async () => {
    const repo = createRepo(temp);
    git(repo.dir, "branch", "worktree-branch-race");
    git(
      repo.dir,
      "config",
      "branch.worktree-branch-race.claudeWorktree",
      "true",
    );
    const results = await createWorktreesInParallel(temp, [
      { cwd: repo.dir, name: "branch-race" },
      { cwd: repo.dir, name: "branch-race" },
    ]);
    for (const result of results)
      assert.equal(
        expectOk(result).path,
        worktreePath(repo, "worktree-branch-race"),
      );
  });

  it("R12: ownership is recorded before the branch command", () => {
    const repo = createRepo(temp);
    const { deps } = interceptGit([
      {
        match: ["branch", "--no-track"],
        before: () =>
          assert.equal(
            git(
              repo.dir,
              "config",
              "--get",
              "branch.worktree-marked.claudeWorktree",
            ),
            "true",
          ),
      },
    ]);
    expectOk(create(repo, "marked", deps));
  });
});

describe("createWorktree: coexistence", () => {
  it("C19: a worktree made by hand with the same name is reused untouched", () => {
    const repo = createRepo(temp);
    const path = worktreePath(repo, "worktree-foo");
    assert.equal(reserveMarker(repo.commonDir, testHome, path).kind, "ok-same");
    git(repo.dir, "worktree", "add", "-q", "-b", "worktree-foo", path);
    const tip = git(repo.dir, "rev-parse", "worktree-foo");
    const result = expectOk(create(repo, "foo"));
    assert.equal(result.reused, true);
    assert.equal(result.path, path);
    assert.equal(git(repo.dir, "rev-parse", "worktree-foo"), tip);
    assert.ok(existsSync(path));
  });

  it("C20: a human worktree at .git/worktree/feat/x is not changed", () => {
    const repo = createRepo(temp);
    const human = join(repo.commonDir, "worktree", "feat", "x");
    git(repo.dir, "worktree", "add", "-q", "-b", "feat/x", human);
    const tip = git(repo.dir, "rev-parse", "feat/x");
    expectOk(create(repo, "other"));
    assert.ok(listedPaths(repo).includes(human));
    assert.equal(git(repo.dir, "rev-parse", "feat/x"), tip);
    assert.equal(git(human, "symbolic-ref", "HEAD"), "refs/heads/feat/x");
  });

  it("C21: an unrelated prunable registration survives a create", () => {
    const repo = createRepo(temp);
    const external = join(temp.make("cwt-ext-"), "ext");
    git(repo.dir, "worktree", "add", "-q", "-b", "external", external);
    rmSync(external, { recursive: true, force: true });
    expectOk(create(repo, "fresh"));
    assert.ok(listedPaths(repo).includes(external));
    assert.equal(branchExists(repo, "external"), true);
  });
});

function deadlineAfterPauses(deps: Deps, pauses = 2): Deps {
  let clock = 0;
  return {
    ...deps,
    now: () => clock,
    sleep: () => {
      clock += DEADLINE_MS / pauses;
    },
  };
}

describe("createWorktree: failure handling", () => {
  it(
    "C22: add failing on an unwritable parent leaves no worktree or branch",
    { skip: isRoot ? "chmod does not restrict root" : false },
    () => {
      const repo = createRepo(temp);
      const worktreeDir = currentRoot(repo.commonDir, testHome);
      mkdirSync(worktreeDir);
      assert.equal(
        reserveMarker(repo.commonDir, testHome, worktreeDir).kind,
        "ok-same",
      );
      const result = withReadOnlyDir(worktreeDir, () =>
        create(repo, "ro", deadlineAfterPauses(interceptGit().deps)),
      );
      expectFail(result, "git-failed");
      assert.equal(branchExists(repo, "worktree-ro"), false);
      assert.equal(listedPaths(repo).length, 1);
    },
  );

  it("C22 control: an injected add failure with an untouched branch rolls the branch back", () => {
    const repo = createRepo(temp);
    const { deps } = interceptGit([
      { match: ["worktree", "add"], replace: GIT_FAILURE, times: 2 },
    ]);
    expectFail(create(repo, "rb", deadlineAfterPauses(deps)), "git-failed");
    assert.equal(branchExists(repo, "worktree-rb"), false);
  });

  it("C26b: a failed add is retried once; the retry succeeds with a single reflog entry (I4)", () => {
    const repo = createRepo(temp);
    const { deps, calls } = interceptGit([
      { match: ["worktree", "add"], replace: GIT_FAILURE, times: 1 },
    ]);
    const result = expectOk(create(repo, "retry", deps));
    assert.equal(result.reused, false);
    assert.equal(
      calls.filter((c) => c.args[0] === "worktree" && c.args[1] === "add")
        .length,
      2,
    );
    assert.ok(existsSync(result.path));
    const entries = git(
      repo.dir,
      "reflog",
      "show",
      "--format=%gs",
      "refs/heads/worktree-retry",
    ).split("\n");
    assert.equal(entries.length, 1);
    assert.ok(entries[0]?.startsWith("branch: Created from "), entries[0]);
  });

  it("C26b: two failed adds give git-failed and leave no branch (I5)", () => {
    const repo = createRepo(temp);
    const { deps, calls } = interceptGit([
      { match: ["worktree", "add"], replace: GIT_FAILURE, times: 5 },
    ]);
    expectFail(
      create(repo, "twice-bad", deadlineAfterPauses(deps)),
      "git-failed",
    );
    assert.equal(
      calls.filter((c) => c.args[0] === "worktree" && c.args[1] === "add")
        .length,
      2,
    );
    assert.equal(branchExists(repo, "worktree-twice-bad"), false);
  });

  it("C26b: an add that times out is not retried", () => {
    const repo = createRepo(temp);
    const { deps, calls } = interceptGit([
      { match: ["worktree", "add"], replace: GIT_TIMEOUT, times: 5 },
    ]);
    expectFail(
      create(repo, "no-retry", deadlineAfterPauses(deps, 1)),
      "git-failed",
    );
    assert.equal(
      calls.filter((c) => c.args[0] === "worktree" && c.args[1] === "add")
        .length,
      1,
    );
  });

  it("C23: add timing out keeps the branch and names the recovery command", () => {
    const repo = createRepo(temp);
    const { deps } = interceptGit([
      { match: ["worktree", "add"], replace: GIT_TIMEOUT },
    ]);
    const result = expectFail(
      create(repo, "slow", deadlineAfterPauses(deps, 1)),
      "git-failed",
    );
    assert.deepEqual(result.recovery?.argv, ["claude", "--worktree", "slow"]);
    assert.equal(branchExists(repo, "worktree-slow"), true);
  });

  it("C24: add failing after the tip moved reattaches the branch without rollback", () => {
    const repo = createRepo(temp);
    const { deps } = interceptGit([
      {
        match: ["worktree", "add"],
        before: () => {
          const moved = git(
            repo.dir,
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            "HEAD",
            "-m",
            "moved",
          );
          git(repo.dir, "update-ref", "refs/heads/worktree-moved", moved);
        },
        replace: GIT_FAILURE,
      },
    ]);
    const result = expectOk(create(repo, "moved", deps));
    assert.equal(result.reused, true);
    assert.notEqual(git(result.path, "rev-parse", "HEAD"), repo.baseSha);
    assert.equal(branchExists(repo, "worktree-moved"), true);
  });

  it("C24: add failing after the branch was checked out elsewhere keeps the branch", () => {
    const repo = createRepo(temp);
    const elsewhere = join(temp.make("cwt-else-"), "else");
    const { deps } = interceptGit([
      {
        match: ["worktree", "add"],
        before: () =>
          git(repo.dir, "worktree", "add", "-q", elsewhere, "worktree-taken"),
        replace: GIT_FAILURE,
      },
    ]);
    expectFail(create(repo, "taken", deps), "branch-exists");
    assert.equal(branchExists(repo, "worktree-taken"), true);
    assert.ok(existsSync(elsewhere));
  });

  it("C27: a git common dir path containing a newline is git-failed", () => {
    const dir = createRepoWithNewlinePath(temp);
    const result = createWorktree({ name: "nl", cwd: dir });
    expectFail(result, "git-failed");
    assert.equal(git(dir, "branch", "--list", "worktree-*"), "");
  });

  it("C27: a registered worktree whose path has a newline does not confuse create", () => {
    const repo = createRepo(temp);
    const weird = join(
      temp.make("cwt-nlwt-"),
      "wt\nbranch refs/heads/worktree-evil",
    );
    git(repo.dir, "worktree", "add", "-q", "-b", "weird", weird);
    const made = expectOk(create(repo, "evil"));
    assert.equal(made.reused, false);
    assert.ok(lstatSync(weird).isDirectory());
    assert.equal(
      git(repo.dir, "symbolic-ref", "--short", "-q", "HEAD"),
      "main",
    );
    assert.equal(branchExists(repo, "weird"), true);
  });
});

describe("createWorktree: concurrency", () => {
  it(
    "C25: two parallel creations of one name both return the same path",
    { timeout: 60_000 },
    async () => {
      const repo = createRepo(temp);
      const results = await createWorktreesInParallel(temp, [
        { cwd: repo.dir, name: "race" },
        { cwd: repo.dir, name: "race" },
      ]);
      const fresh = results.filter((r) => r.ok && !r.reused);
      assert.equal(fresh.length, 1, JSON.stringify(results));
      for (const result of results) {
        assert.equal(
          expectOk(result).path,
          worktreePath(repo, "worktree-race"),
        );
      }
      const winner = fresh[0];
      assert.ok(winner?.ok);
      if (winner?.ok) assert.ok(existsSync(winner.path));
      assert.equal(branchExists(repo, "worktree-race"), true);
    },
  );

  it(
    "C26: four different names in parallel all succeed, 20 times",
    { timeout: 300_000 },
    async () => {
      const repo = createRepo(temp);
      const failures: CreateResult[] = [];
      for (let i = 0; i < 20; i++) {
        const jobs = ["a", "b", "c", "d"].map((suffix) => ({
          cwd: repo.dir,
          name: `par-${i}-${suffix}`,
        }));
        const results = await createWorktreesInParallel(temp, jobs);
        for (const result of results) if (!result.ok) failures.push(result);
      }
      assert.deepEqual(failures, []);
    },
  );
});

// ---------------------------------------------------------------------------
// removeWorktree (K4, K5)
// ---------------------------------------------------------------------------

function remove(
  repo: Repo,
  worktreePath: string,
  deps?: Deps,
  cwd = repo.dir,
): RemoveResult {
  return removeWorktree({ worktreePath, cwd }, deps);
}

function expectRemoved(
  result: RemoveResult,
): Extract<RemoveResult, { ok: true }> {
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error("unreachable");
  return result;
}

function expectRemoveFail(
  result: RemoveResult,
  reason: Extract<RemoveResult, { ok: false }>["reason"],
): Extract<RemoveResult, { ok: false }> & { detail?: string } {
  assert.equal(result.ok, false, JSON.stringify(result));
  if (result.ok) throw new Error("unreachable");
  assert.equal(result.reason, reason, result.message);
  return result;
}

function makeWorktree(repo: Repo, name: string): string {
  return expectOk(create(repo, name)).path;
}

function commitIn(dir: string, file: string): void {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, "add", "--", file);
  git(dir, "commit", "-q", "-m", `add ${file}`);
}

describe("removeWorktree: snapshots", () => {
  it("S05: a prunable registration with a remaining directory is not reported as removed", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "prunable-directory");
    writeFileSync(join(path, "notes.txt"), "keep\n");
    rmSync(join(path, ".git"));
    expectRemoveFail(remove(repo, path), "path-remains");
    assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "keep\n");
    assert.equal(branchExists(repo, "worktree-prunable-directory"), true);
  });
  it("S01: tracked edits and untracked notes are saved, but ignored secrets are excluded", () => {
    const repo = createRepo(temp);
    appendFileSync(join(repo.commonDir, "info", "exclude"), "\n.env\n");
    const path = makeWorktree(repo, "snapshot");
    writeFileSync(join(path, "a.txt"), "edited\n");
    writeFileSync(join(path, "notes.txt"), "notes\n");
    writeFileSync(join(path, ".env"), "PRIVATE=1\n");
    const parent = git(path, "rev-parse", "HEAD");
    expectRemoved(remove(repo, path));
    const refs = snapshotRefs(repo, "snapshot");
    assert.equal(refs.length, 1);
    assert.match(refs[0] ?? "", /\/\d{8}T\d{6}Z$/);
    assert.equal(git(repo.dir, "show", `${refs[0]}:a.txt`), "edited");
    assert.equal(git(repo.dir, "show", `${refs[0]}:notes.txt`), "notes");
    assert.equal(git(repo.dir, "rev-parse", `${refs[0]}^`), parent);
    assert.equal(
      git(repo.dir, "ls-tree", "-r", "--name-only", refs[0] ?? "").includes(
        ".env",
      ),
      false,
    );
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-snapshot"), true);
    assert.equal(
      git(
        repo.dir,
        "config",
        "--get",
        "branch.worktree-snapshot.claudeWorktree",
      ),
      "true",
    );
  });

  for (const command of ["commit-tree", "update-ref"] as const) {
    it(`S02: ${command} failure preserves the checkout, files, real index and refs`, () => {
      const repo = createRepo(temp);
      const path = makeWorktree(repo, "save-failure");
      writeFileSync(join(path, "a.txt"), "staged\n");
      git(path, "add", "a.txt");
      writeFileSync(join(path, "a.txt"), "unstaged\n");
      writeFileSync(join(path, "notes.txt"), "notes\n");
      const index = join(
        readFileSync(join(path, ".git"), "utf8").trim().slice(8),
        "index",
      );
      const before = readFileSync(index);
      const tip = git(repo.dir, "rev-parse", "worktree-save-failure");
      const { deps } = interceptGit([
        {
          match: (call) =>
            command === "commit-tree"
              ? call.args.includes("commit-tree")
              : call.args[0] === "update-ref" && call.args[1] !== "-d",
          replace: GIT_FAILURE,
        },
      ]);
      const result = expectRemoveFail(remove(repo, path, deps), "kept-work");
      assert.equal(result.detail, "snapshot-failed");
      assert.match(result.message, /injected failure/);
      assert.equal(readFileSync(join(path, "a.txt"), "utf8"), "unstaged\n");
      assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "notes\n");
      assert.deepEqual(readFileSync(index), before);
      assert.equal(git(repo.dir, "rev-parse", "worktree-save-failure"), tip);
      assert.equal(
        git(
          repo.dir,
          "config",
          "--get",
          "branch.worktree-save-failure.claudeWorktree",
        ),
        "true",
      );
      assert.deepEqual(snapshotRefs(repo, "save-failure"), []);
      assert.ok(listedPaths(repo).includes(path));
    });
  }

  it("S03: a snapshot ref collision uses a suffix and never overwrites the existing ref", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "collision");
    writeFileSync(join(path, "notes.txt"), "saved\n");
    const occupied = "refs/claude-worktree/worktree-collision/20261118T101500Z";
    const { deps, calls } = interceptGit(
      [
        {
          match: (call) =>
            call.args[0] === "update-ref" && call.args[1] === occupied,
          before: () => {
            git(repo.dir, "update-ref", occupied, repo.baseSha);
          },
        },
      ],
      { now: () => Date.parse("2026-11-18T10:15:00Z") },
    );
    expectRemoved(remove(repo, path, deps));
    assert.equal(git(repo.dir, "rev-parse", occupied), repo.baseSha);
    const saved = snapshotRefs(repo, "collision").filter(
      (ref) => ref !== occupied,
    );
    assert.equal(saved.length, 1);
    assert.match(saved[0] ?? "", /20261118T101500Z-1$/);
    assert.equal(git(repo.dir, "show", `${saved[0]}:notes.txt`), "saved");
    const publications = calls.filter(
      (call) => call.args[0] === "update-ref" && call.args[1] !== "-d",
    );
    assert.ok(publications.length >= 2);
    for (const call of publications)
      assert.equal(call.args.at(-1), "0".repeat(repo.baseSha.length));
  });

  it("S04: only the temporary index is passed through the hardened git environment", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "private-index");
    writeFileSync(join(path, "a.txt"), "staged\n");
    git(path, "add", "a.txt");
    writeFileSync(join(path, "a.txt"), "unstaged\n");
    const index = join(
      readFileSync(join(path, ".git"), "utf8").trim().slice(8),
      "index",
    );
    const before = readFileSync(index);
    const { deps, calls } = interceptGit([
      {
        match: ["worktree", "remove"],
        before: () => assert.deepEqual(readFileSync(index), before),
      },
    ]);
    const savedEnv = process.env.GIT_INDEX_FILE;
    const ambient = join(temp.make("cwt-ambient-index-"), "index");
    writeFileSync(ambient, "never write here\n");
    process.env.GIT_INDEX_FILE = ambient;
    try {
      expectRemoved(remove(repo, path, deps));
    } finally {
      if (savedEnv === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = savedEnv;
    }
    assert.equal(readFileSync(ambient, "utf8"), "never write here\n");
    const scoped = calls.filter((call) => call.indexFile !== undefined);
    assert.ok(scoped.length >= 3);
    for (const call of scoped) {
      assert.notEqual(call.indexFile, index);
      assert.notEqual(call.indexFile, ambient);
      assert.equal(existsSync(call.indexFile ?? ""), false);
    }
    const ref = snapshotRefs(repo, "private-index")[0];
    assert.ok(ref);
    assert.equal(git(repo.dir, "show", `${ref}:a.txt`), "unstaged");
  });
});

// Moves a branch tip to a new commit without going through the code under test.
function moveTip(repo: Repo, branch: string): void {
  const moved = git(
    repo.dir,
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    "HEAD",
    "-m",
    "moved",
  );
  git(repo.dir, "update-ref", `refs/heads/${branch}`, moved);
}

describe("removeWorktree: preservation matrix", () => {
  it("K08: a successful command that leaves the path cannot delete its branch", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "incomplete-success");
    const { deps } = interceptGit([
      { match: ["worktree", "remove"], replace: { ok: true, stdout: "" } },
    ]);
    expectRemoveFail(remove(repo, path, deps), "path-remains");
    assert.equal(existsSync(path), true);
    assert.equal(branchExists(repo, "worktree-incomplete-success"), true);
    assert.equal(
      git(
        repo.dir,
        "config",
        "--get",
        "branch.worktree-incomplete-success.claudeWorktree",
      ),
      "true",
    );
  });
  function assertKept(
    repo: Repo,
    name: string,
    path: string,
    detail: string,
  ): void {
    const tip = git(repo.dir, "rev-parse", `worktree-${name}`);
    const registrations = listedPaths(repo);
    const mark = git(
      repo.dir,
      "config",
      "--default",
      "missing",
      "--get",
      `branch.worktree-${name}.claudeWorktree`,
    );
    const { deps, calls } = interceptGit();
    const result = expectRemoveFail(remove(repo, path, deps), "kept-work");
    assert.equal(result.detail, detail);
    assert.equal(existsSync(path), true);
    assert.equal(git(repo.dir, "rev-parse", `worktree-${name}`), tip);
    assert.deepEqual(listedPaths(repo), registrations);
    assert.equal(
      git(
        repo.dir,
        "config",
        "--default",
        "missing",
        "--get",
        `branch.worktree-${name}.claudeWorktree`,
      ),
      mark,
    );
    assert.equal(
      calls.some((c) => c.kind === "remove" || c.kind === "update-ref"),
      false,
    );
  }

  for (const mode of ["tracked", "untracked"] as const) {
    it(`K01: ${mode} changes are snapshotted before removing the checkout`, () => {
      const repo = createRepo(temp);
      const path = makeWorktree(repo, mode);
      const file = mode === "tracked" ? "a.txt" : "notes.txt";
      writeFileSync(join(path, file), "preserve\n");
      const parent = git(path, "rev-parse", "HEAD");
      expectRemoved(remove(repo, path));
      const refs = snapshotRefs(repo, mode);
      assert.equal(refs.length, 1);
      assert.equal(git(repo.dir, "show", `${refs[0]}:${file}`), "preserve");
      assert.equal(git(repo.dir, "rev-parse", `${refs[0]}^`), parent);
      assert.equal(existsSync(path), false);
      assert.equal(
        git(
          repo.dir,
          "config",
          "--get",
          `branch.worktree-${mode}.claudeWorktree`,
        ),
        "true",
      );
    });
  }

  for (const file of [
    ".env",
    ".env.local",
    ".tmp/plan.md",
    ".entire/x",
    "build/output",
  ]) {
    it(`K02: ignored ${file} is removed without a snapshot`, () => {
      const repo = createRepo(temp);
      appendFileSync(
        join(repo.commonDir, "info", "exclude"),
        "\n.env\n.env.local\n.tmp\n.entire\nbuild\n",
      );
      const path = makeWorktree(repo, "ignored");
      mkdirSync(join(path, file, ".."), { recursive: true });
      writeFileSync(join(path, file), "A=1\n");
      expectRemoved(remove(repo, path));
      assert.equal(existsSync(path), false);
      assert.deepEqual(snapshotRefs(repo, "ignored"), []);
      assert.equal(branchExists(repo, "worktree-ignored"), true);
      assert.equal(
        git(
          repo.dir,
          "config",
          "--get",
          "branch.worktree-ignored.claudeWorktree",
        ),
        "true",
      );
    });
  }

  it("K06: an unmarked branch with work keeps its entire checkout", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "unowned-work");
    commitIn(path, "committed.txt");
    writeFileSync(join(path, "notes.txt"), "keep\n");
    git(
      repo.dir,
      "config",
      "--unset-all",
      "branch.worktree-unowned-work.claudeWorktree",
    );
    assertKept(repo, "unowned-work", path, "unowned");
    assert.deepEqual(snapshotRefs(repo, "unowned-work"), []);
    assert.equal(expectOk(create(repo, "unowned-work")).path, path);
    assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "keep\n");
  });

  it("K03: a shared .tmp symlink is disposable while its target survives", () => {
    const repo = createRepo(temp);
    appendFileSync(join(repo.commonDir, "info", "exclude"), "\n.tmp\n");
    mkdirSync(join(repo.dir, ".tmp"));
    writeFileSync(join(repo.dir, ".tmp", "plan.md"), "shared\n");
    const path = makeWorktree(repo, "shared-tmp");
    symlinkSync(join(repo.dir, ".tmp"), join(path, ".tmp"));
    const { deps, calls } = interceptGit();
    expectRemoved(remove(repo, path, deps));
    assert.equal(
      readFileSync(join(repo.dir, ".tmp", "plan.md"), "utf8"),
      "shared\n",
    );
    assert.equal(
      calls.some((c) => c.args[1] === "remove" && c.args.includes("--force")),
      false,
    );
  });

  it("K03: the external shared store survives worktree removal", () => {
    const repo = createRepo(temp);
    appendFileSync(join(repo.commonDir, "info", "exclude"), "\n.tmp\n");
    const store = temp.make("external-store-");
    writeFileSync(join(store, "plan.md"), "shared\n");
    symlinkSync(store, join(repo.dir, ".tmp"));
    const path = makeWorktree(repo, "store-tmp");
    symlinkSync(store, join(path, ".tmp"));
    expectRemoved(remove(repo, path));
    assert.equal(branchExists(repo, "worktree-store-tmp"), false);
    assert.deepEqual(snapshotRefs(repo, "store-tmp"), []);
    assert.equal(readFileSync(join(store, "plan.md"), "utf8"), "shared\n");
  });

  it("K04: only ignored node_modules directories may be discarded at any depth", () => {
    const repo = createRepo(temp);
    appendFileSync(
      join(repo.commonDir, "info", "exclude"),
      "\nnode_modules/\n",
    );
    const path = makeWorktree(repo, "modules");
    for (const file of ["node_modules/x", "packages/a/node_modules/y"]) {
      mkdirSync(join(path, file, ".."), { recursive: true });
      writeFileSync(join(path, file), "dependency\n");
    }
    expectRemoved(remove(repo, path));
    assert.equal(existsSync(path), false);
  });

  it("K05: owned clean removal deletes the mark as well as the branch", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "owned-clean");
    expectRemoved(remove(repo, path));
    assert.equal(
      git(
        repo.dir,
        "config",
        "--default",
        "missing",
        "--get",
        "branch.worktree-owned-clean.claudeWorktree",
      ),
      "missing",
    );
    assert.equal(branchExists(repo, "worktree-owned-clean"), false);
  });

  it("K06: a clean checkout of an unmarked branch is kept whole, so the next create can reuse it", () => {
    const repo = createRepo(temp);
    const path = worktreePath(repo, "worktree-human");
    assert.equal(reserveMarker(repo.commonDir, testHome, path).kind, "ok-same");
    git(repo.dir, "worktree", "add", "-b", "worktree-human", path);
    assert.deepEqual(remove(repo, path), {
      ok: false,
      reason: "kept-work",
      detail: "unowned",
      message: `${path} has work (unowned); leaving it alone`,
    });
    assert.equal(existsSync(path), true);
    assert.equal(branchExists(repo, "worktree-human"), true);
    assert.equal(expectOk(create(repo, "human")).path, path);
  });

  it("K06: a hook worktree created before ownership marks survives create -> remove -> create", () => {
    const repo = createRepo(temp);
    const first = expectOk(create(repo, "premark"));
    git(
      repo.dir,
      "config",
      "--unset",
      "branch.worktree-premark.claudeWorktree",
    );
    assert.equal(remove(repo, first.path).ok, false);
    assert.equal(expectOk(create(repo, "premark")).path, first.path);
  });

  it("K06: SubagentStop keeps a clean checkout of an unmarked branch", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    git(
      repo.dir,
      "config",
      "--unset",
      `branch.worktree-agent-${AGENT}.claudeWorktree`,
    );
    assert.deepEqual(cleanup(repo, AGENT), {
      action: "kept",
      detail: "unowned",
    });
    assert.equal(existsSync(path), true);
  });

  it("K07: SubagentStop preserves ignored .env with the shared predicate", () => {
    const repo = createRepo(temp);
    appendFileSync(join(repo.commonDir, "info", "exclude"), "\n.env\n");
    const path = makeAgentWorktree(repo);
    writeFileSync(join(path, ".env"), "A=1\n");
    assert.deepEqual(cleanup(repo, AGENT), {
      action: "kept",
      detail: "has-ignored",
    });
    assert.equal(readFileSync(join(path, ".env"), "utf8"), "A=1\n");
  });

  it("K07: SubagentStop still removes only node_modules and the shared .tmp link", () => {
    const repo = createRepo(temp);
    appendFileSync(
      join(repo.commonDir, "info", "exclude"),
      "\nnode_modules/\n.tmp\n",
    );
    mkdirSync(join(repo.dir, ".tmp"));
    writeFileSync(join(repo.dir, ".tmp", "plan.md"), "shared\n");
    const path = makeAgentWorktree(repo);
    mkdirSync(join(path, "node_modules"));
    writeFileSync(join(path, "node_modules", "dependency"), "cache\n");
    symlinkSync(join(repo.dir, ".tmp"), join(path, ".tmp"));
    const { deps, calls } = interceptGit();
    assert.deepEqual(cleanup(repo, AGENT, deps), { action: "removed" });
    assert.equal(existsSync(path), false);
    assert.equal(
      readFileSync(join(repo.dir, ".tmp", "plan.md"), "utf8"),
      "shared\n",
    );
    assert.equal(
      calls.some(
        (call) => call.args[1] === "remove" && call.args.includes("--force"),
      ),
      false,
    );
  });

  it("K07: SubagentStop removes the link and keeps the external store", () => {
    const repo = createRepo(temp);
    appendFileSync(join(repo.commonDir, "info", "exclude"), "\n.tmp\n");
    const store = temp.make("agent-external-store-");
    writeFileSync(join(store, "plan.md"), "shared\n");
    symlinkSync(store, join(repo.dir, ".tmp"));
    const path = makeAgentWorktree(repo);
    symlinkSync(store, join(path, ".tmp"));
    assert.deepEqual(cleanup(repo, AGENT), { action: "removed" });
    assert.equal(readFileSync(join(store, "plan.md"), "utf8"), "shared\n");
  });
});

describe("removeWorktree: K4 judgement and branch handling", () => {
  it("C28: removes an untouched worktree and its branch with a CAS on the old sha", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "clean");
    const { deps, calls } = interceptGit();
    const result = expectRemoved(remove(repo, path, deps));
    assert.equal(result.removed, true);
    assert.equal(result.keptBranch, undefined);
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-clean"), false);
    const cas = calls.find((call) => call.args[0] === "update-ref");
    assert.deepEqual(cas?.args, [
      "update-ref",
      "-d",
      "refs/heads/worktree-clean",
      repo.baseSha,
    ]);
    assert.equal(
      calls.some(
        (call) => call.args[0] === "worktree" && call.args[1] === "prune",
      ),
      false,
    );
  });

  it("C29: commits-only removal keeps the branch and the next create reattaches its tip", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "worked");
    commitIn(path, "w.txt");
    const tip = git(path, "rev-parse", "HEAD");
    const { deps, calls } = interceptGit();
    expectRemoved(remove(repo, path, deps));
    assert.equal(existsSync(path), false);
    assert.equal(git(repo.dir, "rev-parse", "worktree-worked"), tip);
    assert.equal(
      git(repo.dir, "config", "--get", "branch.worktree-worked.claudeWorktree"),
      "true",
    );
    assert.deepEqual(snapshotRefs(repo, "worked"), []);
    assert.ok(
      calls.some(
        (call) => call.args.join(" ") === `worktree remove --force -- ${path}`,
      ),
    );
    const again = expectOk(create(repo, "worked"));
    assert.equal(again.path, path);
    assert.equal(again.reused, true);
    assert.equal(git(path, "rev-parse", "HEAD"), tip);
    assert.equal(readFileSync(join(path, "w.txt"), "utf8"), "w.txt\n");
  });

  it("C30: a reset branch is removed but its branch and ownership remain", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "reset");
    commitIn(path, "w.txt");
    git(path, "reset", "-q", "--hard", "HEAD~1");
    expectRemoved(remove(repo, path));
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-reset"), true);
    assert.equal(
      git(repo.dir, "config", "--get", "branch.worktree-reset.claudeWorktree"),
      "true",
    );
  });

  it("C30: a branch with disabled reflogs is removed but its branch remains", () => {
    const repo = createRepo(temp);
    git(repo.dir, "config", "core.logAllRefUpdates", "false");
    const path = makeWorktree(repo, "nolog");
    expectRemoved(remove(repo, path));
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-nolog"), true);
  });

  it("C31: a detached commit is preserved as the snapshot parent", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "detached");
    git(path, "checkout", "-q", "--detach");
    commitIn(path, "d.txt");
    const tip = git(path, "rev-parse", "HEAD");
    expectRemoved(remove(repo, path));
    const refs = snapshotRefs(repo, "detached");
    assert.equal(refs.length, 1);
    assert.equal(git(repo.dir, "rev-parse", `${refs[0]}^`), tip);
    assert.equal(git(repo.dir, "show", `${refs[0]}:d.txt`), "d.txt");
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-detached"), true);
  });

  it("C31: switched HEAD and untracked work are saved above the other branch tip", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "switched");
    git(path, "checkout", "-q", "-b", "feat/x");
    commitIn(path, "o.txt");
    writeFileSync(join(path, "notes.txt"), "notes\n");
    const tip = git(path, "rev-parse", "HEAD");
    expectRemoved(remove(repo, path));
    const refs = snapshotRefs(repo, "switched");
    assert.equal(refs.length, 1);
    assert.equal(git(repo.dir, "rev-parse", `${refs[0]}^`), tip);
    assert.equal(git(repo.dir, "rev-parse", "feat/x"), tip);
    assert.equal(git(repo.dir, "show", `${refs[0]}:notes.txt`), "notes");
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-switched"), true);
  });

  it("C31: a clean different HEAD is still saved in a snapshot", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "mismatch");
    git(path, "checkout", "-q", "-B", "worktree-other");
    const tip = git(path, "rev-parse", "HEAD");
    expectRemoved(remove(repo, path));
    const refs = snapshotRefs(repo, "mismatch");
    assert.equal(refs.length, 1);
    assert.equal(git(repo.dir, "rev-parse", `${refs[0]}^`), tip);
    assert.equal(
      git(repo.dir, "rev-parse", `${refs[0]}^{tree}`),
      git(repo.dir, "rev-parse", `${tip}^{tree}`),
    );
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-mismatch"), true);
  });

  it("C32: a tip moved after the judgement is not deleted (cas-missed)", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "racy");
    const { deps } = interceptGit([
      {
        match: ["update-ref", "-d"],
        before: () => moveTip(repo, "worktree-racy"),
      },
    ]);
    const result = expectRemoved(remove(repo, path, deps));
    assert.equal(result.removed, true);
    assert.equal(result.keptBranch?.reason, "cas-missed");
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, "worktree-racy"), true);
  });

  it("T4: WorktreeRemove leaves a current-root worktree and branch behind a replaced symlink", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "symlink-current");
    const root = currentRoot(repo.commonDir, testHome).slice(0, -1);
    const outside = temp.make("cwt-current-outside-");
    writeFileSync(join(root, "outside.txt"), "keep\n");
    renameSync(root, join(outside, "moved"));
    symlinkSync(join(outside, "moved"), root);

    expectRemoveFail(remove(repo, path), "outside-managed-dirs");
    assert.equal(existsSync(path), true);
    assert.equal(branchExists(repo, "worktree-symlink-current"), true);
    assert.ok(listedPaths(repo).includes(path));
    assert.equal(
      readFileSync(join(outside, "moved", "outside.txt"), "utf8"),
      "keep\n",
    );
  });

  it("T4: WorktreeRemove leaves a legacy-root worktree and branch behind a replaced symlink", () => {
    const repo = createRepo(temp);
    const root = join(repo.commonDir, "worktree");
    const path = join(root, "worktree-symlink-legacy");
    git(
      repo.dir,
      "worktree",
      "add",
      "-q",
      "-b",
      "worktree-symlink-legacy",
      path,
    );
    const outside = temp.make("cwt-legacy-outside-");
    writeFileSync(join(root, "outside.txt"), "keep\n");
    renameSync(root, join(outside, "moved"));
    symlinkSync(join(outside, "moved"), root);

    expectRemoveFail(remove(repo, path), "outside-managed-dirs");
    assert.equal(existsSync(path), true);
    assert.equal(branchExists(repo, "worktree-symlink-legacy"), true);
    assert.ok(listedPaths(repo).includes(path));
    assert.equal(
      readFileSync(join(outside, "moved", "outside.txt"), "utf8"),
      "keep\n",
    );
  });

  it("T4: a symlink swapped after validation makes git reject remove and preserves the outside directory", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "swap-before-remove");
    const root = currentRoot(repo.commonDir, testHome).slice(0, -1);
    const outside = temp.make("cwt-swap-outside-");
    const decoyRoot = join(outside, "decoy");
    const actualRoot = join(outside, "actual");
    mkdirSync(join(decoyRoot, "worktree-swap-before-remove"), {
      recursive: true,
    });
    writeFileSync(
      join(decoyRoot, "worktree-swap-before-remove", "outside.txt"),
      "keep\n",
    );
    const { deps } = interceptGit([
      {
        match: ["worktree", "remove"],
        before: () => {
          renameSync(root, actualRoot);
          symlinkSync(decoyRoot, root);
        },
      },
    ]);

    const result = expectRemoveFail(remove(repo, path, deps), "path-remains");
    assert.match(result.message, /validation failed/i);
    assert.equal(branchExists(repo, "worktree-swap-before-remove"), true);
    assert.ok(listedPaths(repo).includes(path));
    assert.equal(
      readFileSync(
        join(decoyRoot, "worktree-swap-before-remove", "outside.txt"),
        "utf8",
      ),
      "keep\n",
    );
    assert.equal(
      existsSync(join(actualRoot, "worktree-swap-before-remove")),
      true,
    );
  });
});

describe("removeWorktree: what may be removed", () => {
  it("T4: registered worktrees under either managed root can be removed", () => {
    const repo = createRepo(temp);
    const current = makeWorktree(repo, "current-root");
    const legacyDir = join(repo.commonDir, "worktree");
    const legacy = join(legacyDir, "feat", "x");
    git(repo.dir, "worktree", "add", "-q", "-b", "feat/x", legacy);
    const victim = makeWorktree(repo, "victim");
    const preHook = join(repo.dir, ".claude", "worktrees", "x");
    git(repo.dir, "worktree", "add", "-q", "-b", "claude-x", preHook);
    const external = addLinkedWorktree(temp, repo, "external-b");
    const link = join(legacyDir, "worktree-link");
    symlinkSync(external, link);

    const cases: { label: string; path: string }[] = [
      { label: "main worktree", path: repo.dir },
      { label: "pre-hook .claude/worktrees", path: preHook },
      { label: "symlink to an unmanaged worktree", path: link },
      {
        label: "dot-dot segment",
        path: `${current}/../worktree-victim`,
      },
      { label: "relative path", path: "worktree-current-root" },
    ];
    for (const { label, path } of cases) {
      const result = remove(repo, path);
      assert.equal(result.ok, false, `${label}: ${JSON.stringify(result)}`);
      if (!result.ok) {
        assert.equal(result.reason, "outside-managed-dirs", label);
      }
    }
    const registered = listedPaths(repo);
    for (const path of [repo.dir, preHook, external, legacy, current, victim]) {
      assert.ok(existsSync(path), `${path} still exists`);
      assert.ok(registered.includes(path), `${path} still registered`);
    }
    for (const branch of [
      "feat/x",
      "claude-x",
      "external-b",
      "worktree-victim",
      "worktree-current-root",
    ]) {
      assert.equal(branchExists(repo, branch), true, branch);
    }

    // The legacy path is accepted as managed; its unmarked branch keeps it whole.
    const keptLegacy = remove(repo, legacy);
    assert.equal(keptLegacy.ok, false, JSON.stringify(keptLegacy));
    if (!keptLegacy.ok) assert.equal(keptLegacy.reason, "kept-work");
    assert.equal(existsSync(legacy), true);
    assert.equal(branchExists(repo, "feat/x"), true);
    const removedCurrent = expectRemoved(remove(repo, current));
    assert.equal(removedCurrent.removed, true);
    assert.equal(branchExists(repo, "worktree-current-root"), false);
  });

  it("C34: an existing unregistered path outside the managed dir is outside-managed-dirs", () => {
    const repo = createRepo(temp);
    const stray = temp.make("cwt-stray-");
    expectRemoveFail(remove(repo, stray), "outside-managed-dirs");
    assert.ok(existsSync(stray));
  });

  it("C35: an unregistered directory in the managed location is not-registered", () => {
    const repo = createRepo(temp);
    const stray = join(repo.commonDir, "worktree", "worktree-stray");
    mkdirSync(stray, { recursive: true });
    expectRemoveFail(remove(repo, stray), "not-registered");
    assert.ok(existsSync(stray));
  });

  it("C36: a missing, unregistered path is ok with removed: false, in or out of the managed dir", () => {
    const repo = createRepo(temp);
    const inside = join(repo.commonDir, "worktree", "worktree-ghost");
    const outside = join(temp.make("cwt-gone-"), "nothing-here");
    for (const path of [inside, outside]) {
      const result = expectRemoved(remove(repo, path));
      assert.equal(result.removed, false);
      assert.equal(result.keptBranch, undefined);
    }
  });

  it("C37: removing the same path twice succeeds both times", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "twice");
    assert.equal(expectRemoved(remove(repo, path)).removed, true);
    const again = expectRemoved(remove(repo, path));
    assert.equal(again.removed, false);
    assert.equal(again.keptBranch, undefined);
  });

  it("C44: a worktree of another repository is outside the cwd repo's managed dirs", () => {
    const repoA = createRepo(temp);
    const repoB = createRepo(temp);
    const path = makeWorktree(repoA, "foreign");
    expectRemoveFail(
      remove(repoA, path, undefined, repoB.dir),
      "outside-managed-dirs",
    );
    assert.ok(existsSync(path));
    assert.equal(branchExists(repoA, "worktree-foreign"), true);
  });
});

describe("removeWorktree: prunable, failures and the deadline", () => {
  it("C38: a managed prunable registration is left with its branch", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "gone");
    rmSync(path, { recursive: true });
    const result = expectRemoved(remove(repo, path));
    assert.equal(result.removed, false);
    assert.deepEqual(result.keptBranch, {
      name: "worktree-gone",
      reason: "prunable",
    });
    assert.ok(listedPaths(repo).includes(path));
    assert.equal(branchExists(repo, "worktree-gone"), true);
  });

  it("C39: another prunable registration survives a removal", () => {
    const repo = createRepo(temp);
    const away = join(temp.make("cwt-away-"), "away");
    git(repo.dir, "worktree", "add", "-q", "-b", "away-b", away);
    rmSync(away, { recursive: true });
    const path = makeWorktree(repo, "target");
    expectRemoved(remove(repo, path));
    assert.equal(existsSync(path), false);
    assert.ok(listedPaths(repo).includes(away));
    assert.match(git(repo.dir, "worktree", "list", "--porcelain"), /prunable/);
  });

  it("C40: a worktree locked by a human stays, with its branch", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "locked");
    git(repo.dir, "worktree", "lock", path);
    expectRemoveFail(remove(repo, path), "path-remains");
    assert.ok(existsSync(path));
    assert.equal(branchExists(repo, "worktree-locked"), true);
  });

  it("C41: a failed remove that left no path is ok with remove-incomplete", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "partial");
    const { deps } = interceptGit([
      {
        match: ["worktree", "remove"],
        before: () => rmSync(path, { recursive: true }),
        replace: GIT_FAILURE,
      },
    ]);
    const result = expectRemoved(remove(repo, path, deps));
    assert.equal(result.removed, true);
    assert.deepEqual(result.keptBranch, {
      name: "worktree-partial",
      reason: "remove-incomplete",
    });
    assert.equal(branchExists(repo, "worktree-partial"), true);
  });

  it("C42: running out of deadline before the remove leaves the path", () => {
    const repo = createRepo(temp);
    const path = makeWorktree(repo, "late");
    let clock = 0;
    const { deps, calls } = interceptGit(
      [
        {
          match: ["rev-parse", "--verify"],
          after: () => {
            clock = DEADLINE_MS + 1;
          },
        },
      ],
      { now: () => clock },
    );
    expectRemoveFail(remove(repo, path, deps), "path-remains");
    assert.ok(existsSync(path));
    assert.equal(branchExists(repo, "worktree-late"), true);
    assert.equal(
      calls.some(
        (call) => call.args[0] === "worktree" && call.args[1] === "remove",
      ),
      false,
    );
  });

  it(
    "C43: a read-only directory inside makes the remove fail and the path stays",
    { skip: isRoot && "root ignores directory permissions" },
    () => {
      const repo = createRepo(temp);
      const path = makeWorktree(repo, "rodir");
      const sub = join(path, "sub");
      mkdirSync(sub);
      writeFileSync(join(sub, "f.txt"), "f\n");
      try {
        chmodSync(sub, 0o555);
        expectRemoveFail(remove(repo, path), "path-remains");
      } finally {
        chmodSync(sub, 0o755);
      }
      assert.ok(existsSync(path));
      assert.equal(branchExists(repo, "worktree-rodir"), true);
      const refs = snapshotRefs(repo, "rodir");
      assert.equal(refs.length, 1);
      assert.equal(git(repo.dir, "show", `${refs[0]}:sub/f.txt`), "f");
    },
  );
});

// ---------------------------------------------------------------------------
// cleanupSubagentWorktree (K6)
// ---------------------------------------------------------------------------

const AGENT = "a278c2e632b92ee6c";

function cleanup(
  repo: Repo,
  agentId: string,
  deps?: Deps,
  cwd = repo.dir,
): SubagentCleanupResult {
  return cleanupSubagentWorktree({ agentId, cwd }, deps);
}

function makeAgentWorktree(repo: Repo, agentId = AGENT): string {
  return makeWorktree(repo, `agent-${agentId}`);
}

describe("cleanupSubagentWorktree", () => {
  it("T4: SubagentStop keeps a current-root worktree and branch behind a replaced symlink", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    const root = currentRoot(repo.commonDir, testHome).slice(0, -1);
    const outside = temp.make("cwt-agent-current-outside-");
    writeFileSync(join(root, "outside.txt"), "keep\n");
    renameSync(root, join(outside, "moved"));
    symlinkSync(join(outside, "moved"), root);

    assert.deepEqual(cleanup(repo, AGENT), {
      action: "kept",
      detail: "git-failed",
    });
    assert.equal(existsSync(path), true);
    assert.equal(branchExists(repo, `worktree-agent-${AGENT}`), true);
    assert.ok(listedPaths(repo).includes(path));
    assert.equal(
      readFileSync(join(outside, "moved", "outside.txt"), "utf8"),
      "keep\n",
    );
  });

  it("T4: SubagentStop keeps a legacy-root worktree and branch behind a replaced symlink", () => {
    const repo = createRepo(temp);
    const root = join(repo.commonDir, "worktree");
    const path = join(root, `worktree-agent-${AGENT}`);
    git(
      repo.dir,
      "worktree",
      "add",
      "-q",
      "-b",
      `worktree-agent-${AGENT}`,
      path,
    );
    const outside = temp.make("cwt-agent-legacy-outside-");
    writeFileSync(join(root, "outside.txt"), "keep\n");
    renameSync(root, join(outside, "moved"));
    symlinkSync(join(outside, "moved"), root);

    assert.deepEqual(cleanup(repo, AGENT), {
      action: "kept",
      detail: "git-failed",
    });
    assert.equal(existsSync(path), true);
    assert.equal(branchExists(repo, `worktree-agent-${AGENT}`), true);
    assert.ok(listedPaths(repo).includes(path));
    assert.equal(
      readFileSync(join(outside, "moved", "outside.txt"), "utf8"),
      "keep\n",
    );
  });

  it("C45: an untouched worktree is removed with its branch", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    assert.deepEqual(cleanup(repo, AGENT), { action: "removed" });
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, `worktree-agent-${AGENT}`), false);
  });

  it("C45: arbitrary ignored files keep the worktree", () => {
    const repo = createRepo(temp);
    appendFileSync(join(repo.commonDir, "info", "exclude"), "ignored.txt\n");
    const path = makeAgentWorktree(repo);
    writeFileSync(join(path, "ignored.txt"), "x\n");
    assert.deepEqual(cleanup(repo, AGENT), {
      action: "kept",
      detail: "has-ignored",
    });
    assert.equal(existsSync(path), true);
  });

  it("C46: an untracked file keeps the worktree (has-changes)", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    writeFileSync(join(path, "new.txt"), "x\n");
    assert.deepEqual(cleanup(repo, AGENT), {
      action: "kept",
      detail: "has-changes",
    });
    assert.ok(existsSync(path));
  });

  it("C46: a commit keeps the worktree and branch", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    commitIn(path, "c.txt");
    const result = cleanup(repo, AGENT);
    assert.equal(result.action, "kept");
    if (result.action === "kept") {
      assert.ok(
        ["tip-moved", "reflog-not-single-creation"].includes(result.detail),
        result.detail,
      );
    }
    assert.ok(existsSync(path));
    assert.equal(branchExists(repo, `worktree-agent-${AGENT}`), true);
  });

  it("C47: no matching worktree is none", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo, "bbbb");
    assert.deepEqual(cleanup(repo, AGENT), { action: "none" });
    assert.ok(existsSync(path));
  });

  it("C47: the same result from inside the worktree or from the main worktree", () => {
    const inside = createRepo(temp);
    const insidePath = makeAgentWorktree(inside);
    assert.deepEqual(cleanup(inside, AGENT, undefined, insidePath), {
      action: "removed",
    });
    assert.equal(existsSync(insidePath), false);

    const main = createRepo(temp);
    const mainPath = makeAgentWorktree(main);
    assert.deepEqual(cleanup(main, AGENT, undefined, main.dir), {
      action: "removed",
    });
    assert.equal(existsSync(mainPath), false);
  });

  it("C48: a malformed agent_id is none and touches nothing", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    for (const agentId of ["../x", "a".repeat(65), ""]) {
      assert.deepEqual(cleanup(repo, agentId), { action: "none" }, agentId);
    }
    assert.ok(existsSync(path));
  });

  it("C48: a cwd that is not a git repository, or a bare one, is none", () => {
    const plain = temp.make("cwt-plain-");
    assert.deepEqual(cleanupSubagentWorktree({ agentId: AGENT, cwd: plain }), {
      action: "none",
    });
    const { linkedDir } = createBareWithLinkedWorktree(temp);
    assert.deepEqual(
      cleanupSubagentWorktree({ agentId: AGENT, cwd: linkedDir }),
      { action: "none" },
    );
  });

  it("C49: a matched worktree whose HEAD is another branch is none", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    const { deps } = interceptGit([
      {
        match: ["symbolic-ref"],
        replace: { ok: true, stdout: "refs/heads/somewhere-else" },
      },
    ]);
    assert.deepEqual(cleanup(repo, AGENT, deps), { action: "none" });
    assert.ok(existsSync(path));
  });

  it("C50: prunable, deadline and status failures are kept as git-failed", () => {
    const prunableRepo = createRepo(temp);
    const gone = makeAgentWorktree(prunableRepo);
    rmSync(gone, { recursive: true });
    assert.deepEqual(cleanup(prunableRepo, AGENT), {
      action: "kept",
      detail: "git-failed",
    });
    assert.equal(branchExists(prunableRepo, `worktree-agent-${AGENT}`), true);

    const lateRepo = createRepo(temp);
    const latePath = makeAgentWorktree(lateRepo);
    let clock = 0;
    const late = interceptGit(
      [
        {
          match: ["rev-parse", "--path-format=absolute"],
          after: () => {
            clock = DEADLINE_MS + 1;
          },
        },
      ],
      { now: () => clock },
    );
    assert.deepEqual(cleanup(lateRepo, AGENT, late.deps), {
      action: "kept",
      detail: "git-failed",
    });
    assert.ok(existsSync(latePath));

    const statusRepo = createRepo(temp);
    const statusPath = makeAgentWorktree(statusRepo);
    const failing = interceptGit([{ match: ["status"], replace: GIT_FAILURE }]);
    assert.deepEqual(cleanup(statusRepo, AGENT, failing.deps), {
      action: "kept",
      detail: "git-failed",
    });
    assert.ok(existsSync(statusPath));
  });

  it("C51: a failing remove is kept as remove-failed and the branch stays", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    const { deps } = interceptGit([
      { match: ["worktree", "remove"], replace: GIT_FAILURE },
    ]);
    assert.deepEqual(cleanup(repo, AGENT, deps), {
      action: "kept",
      detail: "remove-failed",
    });
    assert.ok(existsSync(path));
    assert.equal(branchExists(repo, `worktree-agent-${AGENT}`), true);
  });

  it("C52: a CAS miss after the remove reports removed with the kept branch", () => {
    const repo = createRepo(temp);
    const path = makeAgentWorktree(repo);
    const { deps, calls } = interceptGit([
      {
        match: ["update-ref", "-d"],
        before: () => moveTip(repo, `worktree-agent-${AGENT}`),
      },
    ]);
    assert.deepEqual(cleanup(repo, AGENT, deps), {
      action: "removed",
      keptBranch: { name: `worktree-agent-${AGENT}`, reason: "cas-missed" },
    });
    assert.equal(existsSync(path), false);
    assert.equal(branchExists(repo, `worktree-agent-${AGENT}`), true);
    const cas = calls.find((call) => call.args[0] === "update-ref");
    assert.equal(cas?.args[3], repo.baseSha);
  });
});
