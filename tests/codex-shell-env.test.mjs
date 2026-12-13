import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// Codex applies filters to the variables in set as well, and drops the ones
// filters does not include without a word.
test("codex passes every variable it sets on to the shell", () => {
  const { status, stdout, stderr } = spawnSync(
    "chezmoi",
    [
      "execute-template",
      "--with-stdin",
      "{{ .chezmoi.stdin | fromToml | toJson }}",
    ],
    {
      input: readFileSync(
        resolve(import.meta.dirname, "../home/dot_codex/.config.toml"),
        "utf8",
      ),
      encoding: "utf8",
    },
  );
  assert.equal(status, 0, stderr);
  const { set, filters } = JSON.parse(stdout).shell_environment_policy;
  assert.equal(set.AI_AGENT, "1");
  assert.deepEqual(
    Object.keys(set).filter((name) => filters[name] !== "include"),
    [],
  );
});
