import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CMD,
  currentCommand,
} from "../home/dot_local/share/gh-auth/lib/commands.ts";

test("the five retired ghk forms map to their keys gh forms", () => {
  assert.equal(currentCommand("ghk unlock mine"), "keys gh unlock mine");
  assert.equal(
    currentCommand("ghk unlock mine --manual"),
    "keys gh unlock mine --manual",
  );
  assert.equal(currentCommand("ghk unlock org"), "keys gh unlock org");
  assert.equal(currentCommand("ghk login-org"), "keys gh login-org");
  assert.equal(currentCommand("ghk lock"), "keys gh lock");
});

test("a current command passes through unchanged", () => {
  assert.equal(currentCommand("keys gh unlock org"), "keys gh unlock org");
});

test("the older tool names map to the keys gh forms", () => {
  assert.equal(currentCommand("ghtkn-unlock"), "keys gh unlock mine");
  assert.equal(currentCommand("gh-unlock-org"), CMD.unlockOrg);
  assert.equal(currentCommand("gh-auth-login-org"), CMD.loginOrg);
});

test("only exact names are mapped; no prefix replacement", () => {
  const hostile = "ghk unlock mine; rm -rf ~";
  assert.equal(currentCommand(hostile), hostile);
});
