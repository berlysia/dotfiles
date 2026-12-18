// Codex lists skills by name and path only (feature omit_skill_descriptions, on by default),
// so home/dot_codex/AGENTS.md carries a task-to-skill table in its "スキルの選び方" section.
// Every handcrafted skill in .skills must have a row, and every name in the table must exist.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const heading = "## スキルの選び方";

function tableSection() {
  const text = readFileSync(join(root, "home/dot_codex/AGENTS.md"), "utf8");
  const start = text.indexOf(`\n${heading}\n`);
  assert.notEqual(
    start,
    -1,
    `home/dot_codex/AGENTS.md has no "${heading}" section`,
  );
  const next = text.indexOf("\n## ", start + 1);
  return next === -1 ? text.slice(start) : text.slice(start, next);
}

function namesInTable(section) {
  const names = new Set();
  for (const line of section.split("\n")) {
    if (!line.trimStart().startsWith("- ")) continue;
    for (const [, name] of line.matchAll(/`([a-z0-9][a-z0-9-]*)`/g))
      names.add(name);
  }
  return names;
}

function handcraftedSkills() {
  const dir = join(root, ".skills");
  return readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(dir, entry.name, "SKILL.md")),
    )
    .map((entry) => entry.name);
}

test("every handcrafted skill has a row in the Codex skill table", () => {
  const names = namesInTable(tableSection());
  const missing = handcraftedSkills().filter((name) => !names.has(name));
  assert.deepEqual(
    missing,
    [],
    `add these skills to "${heading}" in home/dot_codex/AGENTS.md`,
  );
});

test("every skill named in the Codex skill table exists in .skills", () => {
  const skills = new Set(handcraftedSkills());
  const unknown = [...namesInTable(tableSection())].filter(
    (name) => !skills.has(name),
  );
  assert.deepEqual(
    unknown,
    [],
    `remove or rename these entries in "${heading}"`,
  );
});
