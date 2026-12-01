import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AI_ENV_NAMES,
  isHuman,
} from "../home/dot_local/share/gh-auth/lib/human.ts";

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
  "ANTIGRAVITY_AGENT",
]) {
  test(`${name} alone makes it not a human`, () => {
    assert.equal(isHuman({ [name]: "1" }, tty), false);
  });
}

test("an empty AI variable does not count", () => {
  assert.equal(isHuman({ CLAUDECODE: "" }, tty), true);
  assert.equal(isHuman({ ANTIGRAVITY_AGENT: "" }, tty), true);
});

test("is_human.sh has_ai_env() matches AI_ENV_NAMES including ANTIGRAVITY_AGENT", () => {
  const isHumanShPath = join(
    import.meta.dirname,
    "..",
    "home/dot_shell_common/is_human.sh",
  );
  const content = readFileSync(isHumanShPath, "utf8");
  const match = /has_ai_env\(\)\s*\{([\s\S]*?)^\}/m.exec(content);
  assert.ok(match, "has_ai_env() function must exist in is_human.sh");

  const shellVars = new Set<string>();
  for (const m of match[1].matchAll(/\$\{([A-Z0-9_]+):-\}/g)) {
    shellVars.add(m[1]);
  }

  const expectedShellVars = [
    "AI_AGENT",
    "ANTIGRAVITY_AGENT",
    "CLAUDECODE",
    "CODEX_SANDBOX",
    "CURSOR_AGENT",
    "GEMINI_CLI",
  ];
  assert.deepEqual([...shellVars].sort(), expectedShellVars);

  for (const name of shellVars) {
    assert.ok(
      (AI_ENV_NAMES as readonly string[]).includes(name),
      `${name} from is_human.sh must be present in AI_ENV_NAMES`,
    );
  }
  assert.ok(
    (AI_ENV_NAMES as readonly string[]).includes("ANTIGRAVITY_AGENT"),
    "ANTIGRAVITY_AGENT must be present in AI_ENV_NAMES",
  );
});
