import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const repo = path.resolve(import.meta.dirname, "..");
for (const shell of ["bash", "zsh"]) {
  test(`${shell} renders branch literally`, (t) => {
    const root = fs.mkdtempSync("/tmp/prompt-render-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { HOME: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" };
    fs.mkdirSync(path.join(root, ".shell_common"), { recursive: true });
    fs.symlinkSync(
      path.join(repo, "home/dot_shell_common/prompt"),
      path.join(root, ".shell_common/prompt"),
    );
    const run = (cmd) =>
      spawnSync(shell, ["-c", cmd], { cwd: root, env, encoding: "utf8" });
    assert.equal(run("git init -q").status, 0);
    const branch = "$(touch${IFS}pwned)";
    assert.equal(
      spawnSync("git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], {
        cwd: root,
        env,
      }).status,
      0,
    );
    const source =
      shell === "zsh"
        ? "home/dot_zsh/prompt.zsh"
        : "home/dot_shell_common/prompt/bash.sh";
    const render =
      shell === "zsh"
        ? '__prompt_git_info; __prompt_render 0; print -P "$PROMPT"'
        : '__prompt_bash_build; echo "${PS1@P}"';
    let result = run(`. "${repo}/${source}"; ${render}`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(root, "pwned")), false);
    assert.ok(result.stdout.includes(branch), result.stdout);
    if (shell === "zsh") {
      assert.equal(
        spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/a%Fb"], {
          cwd: root,
          env,
        }).status,
        0,
      );
      result = run(`. "${repo}/${source}"; ${render}`);
      assert.ok(result.stdout.includes("a%Fb"), result.stdout);
    }
  });
}
