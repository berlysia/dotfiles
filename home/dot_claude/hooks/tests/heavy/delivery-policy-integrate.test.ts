import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runDeliveryPolicyCli,
  type DeliveryPolicyCliDeps,
} from "../../cli/delivery-policy.ts";
import { appendLedger } from "../../lib/delivery-policy.ts";

const repo = "berlysia/x";

// Real git repositories: the unit tier forbids git (CLAUDE_TEST_FORBID_GIT=1),
// so these cases live in the heavy tier and run with `bun run test:heavy`.
describe("delivery-policy integrate in a git repository", () => {
  it("advances an unchecked branch and refuses malformed targets", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "integrate-")));
    const home = join(dir, "home");
    const work = join(dir, "repo");
    mkdirSync(home);
    mkdirSync(work);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    };
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
    try {
      git(["init", "-b", "task"]);
      git(["config", "user.name", "Test"]);
      git(["config", "user.email", "test@example.invalid"]);
      git(["remote", "add", "origin", "https://github.com/berlysia/x.git"]);
      writeFileSync(join(work, "file"), "one");
      git(["add", "file"]);
      git(["commit", "-m", "one"]);
      git(["branch", "integ"]);
      writeFileSync(join(work, "file"), "two");
      git(["commit", "-am", "two"]);
      const sha = git(["rev-parse", "HEAD"]);
      appendLedger(home, {
        repo,
        scope: "local",
        at: "2026-01-01T00:00:00Z",
      });
      let out = "";
      const deps: DeliveryPolicyCliDeps = {
        home,
        git: async (args) => {
          const r = spawnSync("git", args, {
            cwd: work,
            env,
            encoding: "utf8",
          });
          return { status: r.status, stdout: r.stdout, stderr: r.stderr };
        },
        gh: async () => {
          throw new Error("gh must not be called");
        },
        now: Date.now,
        monotonic: Date.now,
        sleep: async () => {},
        signal: new AbortController().signal,
        out: (s) => {
          out += s;
        },
        err: (s) => {
          out += s;
        },
      };
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "--force"], deps),
        40,
      );
      assert.equal(
        await runDeliveryPolicyCli(
          ["integrate", sha, "release..candidate"],
          deps,
        ),
        40,
      );
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "integ"], deps),
        0,
      );
      assert.equal(git(["rev-parse", "integ"]), sha);
      assert.match(out, /integrated/);
      git(["branch", "feature-login", `${sha}^`]);
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "feature-login"], deps),
        0,
      );
      assert.equal(git(["rev-parse", "feature-login"]), sha);
      assert.equal(
        await runDeliveryPolicyCli(
          ["integrate", "a".repeat(40), "integ"],
          deps,
        ),
        30,
      );
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "task"], deps),
        30,
      );
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "integ"], deps),
        0,
      );
      assert.match(out, /already integrated/);
      git(["branch", "checked", `${sha}^`]);
      const other = join(dir, "other");
      git(["worktree", "add", other, "checked"]);
      writeFileSync(join(other, "untracked"), "keep");
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "checked"], deps),
        30,
      );
      assert.equal(
        git(["rev-parse", "checked"]),
        git(["rev-parse", `${sha}^`]),
      );
      rmSync(join(other, "untracked"));
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "checked"], deps),
        0,
      );
      assert.equal(git(["-C", other, "rev-parse", "HEAD"]), sha);
      assert.equal(git(["-C", other, "status", "--porcelain"]), "");
      git([
        "fetch",
        ".",
        `${git(["rev-parse", `${sha}^`])}:refs/remotes/origin/rel`,
      ]);
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "rel"], deps),
        0,
      );
      assert.equal(git(["rev-parse", "rel"]), sha);
      assert.equal(
        await runDeliveryPolicyCli(["integrate", sha, "missing"], deps),
        30,
      );
      git(["config", "--global", "branch.task.integrate", "main"]);
      assert.equal(await runDeliveryPolicyCli(["integrate", sha], deps), 20);
      writeFileSync(join(work, ".git", "info", "exclude"), "local.conf\n");
      writeFileSync(join(other, "local.conf"), "local");
      writeFileSync(join(work, "local.conf"), "tracked");
      git(["add", "-f", "local.conf"]);
      git(["commit", "-m", "add config"]);
      const nextSha = git(["rev-parse", "HEAD"]);
      assert.equal(
        await runDeliveryPolicyCli(["integrate", nextSha, "checked"], deps),
        30,
      );
      assert.equal(git(["rev-parse", "checked"]), sha);
      assert.equal(
        execFileSync("cat", [join(other, "local.conf")], {
          encoding: "utf8",
        }),
        "local",
      );
      rmSync(join(other, "local.conf"));
      assert.equal(
        await runDeliveryPolicyCli(["integrate", nextSha, "checked"], deps),
        0,
      );
      git(["-C", other, "commit", "--allow-empty", "-m", "ahead"]);
      const aheadSha = git(["rev-parse", "checked"]);
      out = "";
      assert.equal(
        await runDeliveryPolicyCli(["integrate", nextSha, "checked"], deps),
        0,
      );
      assert.match(out, /already integrated/);
      assert.equal(git(["rev-parse", "checked"]), aheadSha);
      git(["commit", "--allow-empty", "-m", "diverge"]);
      const diverged = git(["rev-parse", "HEAD"]);
      assert.equal(
        await runDeliveryPolicyCli(["integrate", diverged, "checked"], deps),
        30,
      );
      assert.equal(git(["rev-parse", "checked"]), aheadSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
