import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  MAX_TRIES,
  run,
  verdict,
} from "../../plugins/projects-instructions/hooks/stop-check.mjs";

describe("verdict", () => {
  it("passes, retries up to the limit, then gives up and starts over", () => {
    assert.deepEqual(verdict({ ok: true, triesBefore: 2 }), {
      action: "pass",
      tries: 0,
    });
    assert.deepEqual(verdict({ ok: false, triesBefore: 0 }), {
      action: "retry",
      tries: 1,
    });
    assert.deepEqual(verdict({ ok: false, triesBefore: MAX_TRIES }), {
      action: "give-up",
      tries: 0,
    });
  });
});

describe("run", () => {
  let root;
  let home;
  let repo;
  let calls;
  let ok;
  const env = () => ({
    HOME: home,
    CLAUDE_CODE_PROJECTS_SESSION: "1",
    CLAUDE_CODE_REMOTE: "true",
    CLAUDE_CODE_CHILD_SESSION: "1",
  });
  const check = (dir, base) => {
    calls.push({ dir, base });
    return { ok, output: ok ? "fine" : "a test failed" };
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const stop = (cwd = root) =>
    run(
      { hook_event_name: "Stop", cwd, session_id: "s" },
      { env: env(), check },
    );

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "stop-check-")));
    home = join(root, "home");
    mkdirSync(home);
    const origin = join(root, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "master", origin]);
    repo = join(root, "repo");
    execFileSync("git", ["clone", "-q", origin, repo], { stdio: "ignore" });
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(repo, "scripts"));
    writeFileSync(join(repo, "scripts", "check.sh"), "exit 0\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("push", "-q", "origin", "master");
    git("checkout", "-q", "-b", "work");
    calls = [];
    ok = true;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("runs nothing without a change since the base", () => {
    assert.equal(stop().exit, 0);
    assert.equal(calls.length, 0);
  });

  it("runs once per tree, untracked files included, from the parent folder or the repo", () => {
    writeFileSync(join(repo, "new.txt"), "x\n");
    assert.equal(stop().exit, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].base, git("rev-parse", "origin/master"));
    assert.equal(stop(repo).exit, 0);
    assert.equal(calls.length, 1, "the same tree already passed");
    git("add", ".");
    git("commit", "-q", "-m", "work");
    assert.equal(stop().exit, 0);
    assert.equal(calls.length, 1, "committing does not change the tree");
    assert.equal(git("status", "--porcelain"), "");
  });

  it("sends the thread back on failure and lets it stop after the limit", () => {
    writeFileSync(join(repo, "new.txt"), "x\n");
    ok = false;
    for (let i = 1; i <= MAX_TRIES; i++) {
      const result = stop();
      assert.equal(result.exit, 2);
      assert.match(result.stderr, /a test failed/);
      assert.match(result.stderr, new RegExp(`${i}/${MAX_TRIES}`));
    }
    const last = stop();
    assert.equal(last.exit, 0);
    assert.match(JSON.parse(last.stdout).systemMessage, /続けて失敗/);
  });

  it("skips outside a cloud thread and in a repository without scripts/check.sh", () => {
    writeFileSync(join(repo, "new.txt"), "x\n");
    const local = run(
      { hook_event_name: "Stop", cwd: root, session_id: "s" },
      { env: { ...env(), CLAUDE_CODE_REMOTE: "" }, check },
    );
    assert.equal(local.exit, 0);
    rmSync(join(repo, "scripts", "check.sh"));
    assert.equal(stop().exit, 0);
    assert.equal(calls.length, 0);
  });
});
