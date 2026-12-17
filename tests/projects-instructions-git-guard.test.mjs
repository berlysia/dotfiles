import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  decide,
  findDiscards,
  run,
} from "../plugins/projects-instructions/hooks/git-guard.mjs";

describe("findDiscards", () => {
  const discards = [
    "git reset --hard",
    "git reset --hard origin/master",
    "git checkout -- .",
    "git checkout .",
    "git checkout HEAD -- src/a.ts",
    "git checkout -f main",
    "git restore src/a.ts",
    "git restore --source=HEAD~1 src/a.ts",
    "git restore --staged --worktree src/a.ts",
    "git restore -SW src/a.ts",
    "git stash drop",
    "git stash clear",
    "git clean -fd",
    "git clean -xdf",
    "git clean --force",
    "git switch --discard-changes main",
    "git -C /repo reset --hard",
    "git -c core.pager=cat checkout -- .",
    "cd repo && git reset --hard",
    "true; git stash drop stash@{0}",
    "sh -c 'git checkout -- .'",
    'bash -c "cd x && git restore ."',
    "FOO=1 git reset --hard",
    "env GIT_DIR=.git git clean -f",
  ];
  for (const command of discards)
    it(`stops: ${command}`, () => {
      assert.notEqual(findDiscards(command).length, 0);
    });

  const safe = [
    "git status",
    "git reset HEAD~1",
    "git reset --soft HEAD~1",
    "git checkout main",
    "git checkout -b feature",
    "git restore --staged src/a.ts",
    "git restore -S src/a.ts",
    "git stash",
    "git stash push -m wip",
    "git stash pop",
    "git clean -n",
    "git switch -c feature",
    'git commit -m "do not git reset --hard here"',
    "echo git reset --hard",
    "grep -r 'git checkout -- .' docs",
  ];
  for (const command of safe)
    it(`lets through: ${command}`, () => {
      assert.deepEqual(findDiscards(command), []);
    });
});

describe("decide", () => {
  it("denies the first try and asks on the same command again", () => {
    const first = decide("git reset --hard", []);
    assert.equal(first.decision, "deny");
    assert.match(first.reason, /git stash push/);
    const second = decide("git reset --hard ", [first.key]);
    assert.equal(second.decision, "ask");
    const other = decide("git clean -fd", [first.key]);
    assert.equal(other.decision, "deny");
  });
});

describe("run", () => {
  let home;
  const env = () => ({ HOME: home, CLAUDE_CODE_PROJECTS_SESSION: "1" });
  const input = (command, session = "s") => ({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    session_id: session,
  });
  const decision = (result) => result?.hookSpecificOutput.permissionDecision;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "git-guard-")));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("does nothing outside a Claude Projects session", () => {
    assert.equal(run(input("git reset --hard"), { env: { HOME: home } }), null);
  });

  it("runs as the global hook only outside Projects sessions, with its own record", () => {
    const local = { HOME: home };
    assert.equal(
      decision(run(input("git clean -fd"), { env: local, everywhere: true })),
      "deny",
    );
    assert.equal(
      decision(run(input("git clean -fd"), { env: local, everywhere: true })),
      "ask",
    );
    assert.equal(
      run(input("git clean -fd"), { env: env(), everywhere: true }),
      null,
      "the plugin handles Projects sessions",
    );
    assert.equal(
      decision(run(input("git clean -fd"), { env: env() })),
      "deny",
      "the plugin's record is separate",
    );
  });

  it("remembers a denial per session", () => {
    assert.equal(
      decision(run(input("git reset --hard"), { env: env() })),
      "deny",
    );
    assert.equal(
      decision(run(input("git reset --hard"), { env: env() })),
      "ask",
    );
    assert.equal(
      decision(run(input("git reset --hard", "other"), { env: env() })),
      "deny",
    );
    assert.equal(run(input("git status"), { env: env() }), null);
  });
});
