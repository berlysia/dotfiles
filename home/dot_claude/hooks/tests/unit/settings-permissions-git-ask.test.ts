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
) as { allow: string[]; ask: string[]; deny: string[] };

// Mirrors Claude Code 2.1.318: a trailing `:*` is the legacy prefix syntax and
// turns the whole rule into a literal prefix, so any other `*` in it stops
// being a wildcard. Modelling every `*` as a wildcard here once let
// `Bash(git push * :*)` pass this test while it never matched in Claude Code.
const matches = (rule: string, command: string): boolean => {
  const body = /^Bash\((.*)\)$/.exec(rule)?.[1] ?? "";
  if (body.endsWith(":*")) return command.startsWith(body.slice(0, -2));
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

// Claude Code warns at startup about these Bash rule shapes and does not
// match them the way they read: `*` before a trailing `:*` is literal, and a
// `:*` anywhere but the end is a plain wildcard. A rule needing a literal `:`
// right before a wildcard (e.g. `git push origin :b`) cannot be written
// without a warning, so that deletion form is a known gap alongside `git -c`
// and `bash -c`.
describe("Bash permission rule syntax", () => {
  const bashRules = [
    ...PERMISSIONS.allow,
    ...PERMISSIONS.ask,
    ...PERMISSIONS.deny,
  ].filter((rule) => rule.startsWith("Bash("));

  it("does not mix * with the trailing :* prefix syntax", () => {
    for (const rule of bashRules) {
      const body = rule.slice("Bash(".length, -1);
      if (!body.endsWith(":*")) continue;
      assert.equal(body.slice(0, -2).includes("*"), false, rule);
    }
  });

  it("uses :* only at the end", () => {
    for (const rule of bashRules) {
      const body = rule.slice("Bash(".length, -1);
      assert.equal(body.slice(0, -2).includes(":*"), false, rule);
    }
  });
});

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
