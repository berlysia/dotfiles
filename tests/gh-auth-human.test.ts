import { test } from "node:test";
import assert from "node:assert/strict";
import { isHuman } from "../home/dot_local/share/gh-auth/lib/human.ts";

const tty = () => true;
const noTty = () => false;

test("a terminal with no AI variables is a human", () => {
  assert.equal(isHuman({ PATH: "/usr/bin" }, tty), true);
});

test("no terminal is not a human", () => {
  assert.equal(isHuman({ PATH: "/usr/bin" }, noTty), false);
});

for (const name of [
  "CLAUDECODE",
  "CODEX_SANDBOX",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "AI_AGENT",
]) {
  test(`${name} alone makes it not a human`, () => {
    assert.equal(isHuman({ [name]: "1" }, tty), false);
  });
}

test("an empty AI variable does not count", () => {
  assert.equal(isHuman({ CLAUDECODE: "" }, tty), true);
});
