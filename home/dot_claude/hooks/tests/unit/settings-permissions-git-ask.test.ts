#!/usr/bin/env node --test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const PERMISSIONS = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "..", ".settings.permissions.json"),
    "utf-8",
  ),
) as { allow: string[]; ask: string[] };

const matches = (rule: string, command: string): boolean => {
  const body = /^Bash\((.*)\)$/.exec(rule)?.[1] ?? "";
  const source = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "s").test(command);
};

const asked = (command: string) =>
  PERMISSIONS.ask.some((rule) => matches(rule, command));
const allowed = (command: string) =>
  PERMISSIONS.allow.some((rule) => matches(rule, command));

const withGitC = (commands: string[]) =>
  commands.flatMap((command) => [
    command,
    command.replace(/^git\b/, "git -C /p"),
  ]);

const commandsAtPositions = (
  options: string[],
  positions: ((option: string) => string)[],
) => options.flatMap((option) => positions.map((position) => position(option)));

const worktreeForceCommands = commandsAtPositions(
  ["--force", "-f", "-f -f"],
  [
    (option) => `git worktree remove ${option} /p`,
    (option) => `git worktree remove /p ${option}`,
  ],
);

const forcePushCommands = commandsAtPositions(
  [
    "--force",
    "-f",
    "--force-with-lease",
    "--force-with-lease=main",
    "--force-with-lease=main:0123abcd",
    "--force-with-lease --force-if-includes",
    "--mirror",
  ],
  [
    (option) => `git push ${option} origin b`,
    (option) => `git push origin ${option} b`,
    (option) => `git push origin b ${option}`,
    (option) => `git push ${option}`,
  ],
);

const positiveCommands = withGitC([
  ...worktreeForceCommands,
  ...forcePushCommands,
  "git push origin +b",
  "git push origin +HEAD:b",
  "git push origin b +c",
  ...commandsAtPositions(
    ["--delete", "-d"],
    [
      (option) => `git push ${option} origin b`,
      (option) => `git push origin ${option} b`,
      (option) => `git push origin b ${option}`,
    ],
  ),
  "git push origin :b",
  "git push origin a :b",
  "git push --prune origin b",
  "git push origin --prune b",
  "git push --prune",
  "git branch -D b",
  "git branch -D b c",
  ...["-d", "--delete"].flatMap((deleteOption) =>
    ["-f", "--force"].flatMap((forceOption) => [
      `git branch ${deleteOption} ${forceOption} b`,
      `git branch ${forceOption} ${deleteOption} b`,
    ]),
  ),
]);

const negativeCommands = withGitC([
  "git push",
  "git push -u origin feature-fix",
  "git push origin fix-foo",
  "git push --dry-run origin b",
  "git push origin HEAD",
  "git push --force-if-includes origin b",
  "git push --follow-tags origin b",
  [
    "git push --no-follow-tags --recurse-submodules=no",
    "https://github.com/o/r.git 0123abcd:refs/heads/master",
  ].join(" "),
  "git branch -d b",
  "git branch --delete b",
  "git branch -a",
  "git branch -f topic HEAD",
  "git branch --force topic",
  "git worktree remove /home/u/worktrees/r/fix-foo",
  "git worktree list",
  "git worktree add /p -b b",
]);

describe("git permission asks", () => {
  it("asks for every generated irreversible git command", () => {
    for (const command of positiveCommands) {
      assert.equal(asked(command), true, command);
    }
  });

  it("does not ask for the listed routine git commands", () => {
    for (const command of negativeCommands) {
      assert.equal(asked(command), false, command);
    }
  });

  it("keeps the existing broad worktree allow for ask precedence", () => {
    assert.equal(allowed("git worktree remove /p -f"), true);
    assert.equal(asked("git worktree remove /p -f"), true);
  });
});
