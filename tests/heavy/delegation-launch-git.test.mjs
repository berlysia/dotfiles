import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runLaunchWithIo } from "../../home/dot_local/share/delegation/launch.ts";

for (const scenario of [
  "untracked",
  "staged",
  "committed",
  "symlinks",
  "dirty-git-env",
]) {
  test(`write scans git index: ${scenario}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "launch-git-")));
    try {
      const home = join(root, "home"),
        repo = join(root, "repo"),
        brief = join(root, "brief");
      mkdirSync(home);
      mkdirSync(repo);
      writeFileSync(brief, "do work");
      const gitEnv = {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      };
      const git = (...args) =>
        execFileSync("git", ["-C", repo, ...args], {
          env: gitEnv,
          stdio: "pipe",
        });
      git("init", "-q");
      writeFileSync(join(repo, ".env"), "fixture");
      if (scenario !== "untracked") git("add", ".env");
      if (scenario === "symlinks") {
        symlinkSync(".env", join(repo, "link"));
        symlinkSync(brief, join(repo, "outside"));
        git("add", "link", "outside");
      }
      if (["committed", "symlinks", "dirty-git-env"].includes(scenario))
        git(
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "-qm",
          "fixture",
        );
      let stderr = "",
        spawned = false;
      const launchEnv =
        scenario === "dirty-git-env"
          ? { ...gitEnv, GIT_DIR: join(root, "bogus"), GIT_WORK_TREE: root }
          : gitEnv;
      const code = await runLaunchWithIo(
        [
          "--agent",
          "codex",
          "--model",
          "gpt-6.1-sol",
          "--effort",
          "high",
          "--brief-file",
          brief,
          "--dir",
          repo,
          "--write",
        ],
        {
          env: launchEnv,
          cwd: repo,
          stdout: { write() {} },
          stderr: {
            write(s) {
              stderr += s;
            },
          },
        },
        {
          passwdHome: home,
          runCasm: async ({ args }) => {
            if (args[0] === "--help")
              return {
                code: 0,
                signal: null,
                stdout:
                  "spawn --read-only --in-place --background\nwait <handle> --any --timeout\ncancel <handle>",
                stderr: "",
              };
            spawned = true;
            return { code: 1, signal: null, stdout: "", stderr: "stop" };
          },
        },
      );
      assert.equal(code, 1);
      assert.equal(spawned, true, stderr);
      if (scenario === "untracked")
        assert.doesNotMatch(stderr, /potential secret files/);
      else assert.match(stderr, /potential secret files.*\.env/);
      if (scenario === "symlinks") {
        assert.match(stderr, /link -> \.env/);
        assert.match(stderr, /outside \(symlink outside --dir\)/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
