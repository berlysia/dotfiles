import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const repoRoot = join(import.meta.dirname, "..");
const skillsDir = join(repoRoot, ".skills");
const routerPath = join(skillsDir, "figure-routing/SKILL.md");
const settingsTemplate = join(
  repoRoot,
  "home/dot_claude/.settings.base.json.tmpl",
);
const targets = [
  "figure-docs",
  "visual-explainer",
  "explainer",
  "visual-eli",
  "dataviz",
  "artifact-diagramming",
];

const frontmatterOf = (text) => {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, "frontmatter is missing");
  return match[1];
};

const hiddenSkillNames = () => {
  const overrides = readFileSync(settingsTemplate, "utf8");
  const fromOverrides = [
    ...overrides.matchAll(/"([a-z0-9][a-z0-9._-]*)":\s*"user-invocable-only"/g),
  ].map((m) => m[1]);
  const fromFrontmatter = readdirSync(skillsDir).filter((name) => {
    const path = join(skillsDir, name, "SKILL.md");
    if (!existsSync(path)) return false;
    return /^disable-model-invocation:\s*true$/m.test(
      frontmatterOf(readFileSync(path, "utf8")),
    );
  });
  return new Set([...fromOverrides, ...fromFrontmatter]);
};

const readRouter = () => readFileSync(routerPath, "utf8");

test("router frontmatter names the skill and keeps it model-invocable", () => {
  const fm = frontmatterOf(readRouter());
  assert.match(fm, /^name: figure-routing$/m);
  const description = fm.match(/^description: (.+)$/m);
  assert.ok(description, "description must be a single line");
  assert.ok([...description[1]].length <= 300, "description over 300 chars");
  assert.doesNotMatch(fm, /disable-model-invocation/);
});

test("router body names all six destinations", () => {
  const body = readRouter();
  for (const name of targets) assert.ok(body.includes(name), `${name} missing`);
});

test("hidden destinations are read by path, visible ones are not", () => {
  const body = readRouter();
  const hidden = hiddenSkillNames();
  for (const name of targets) {
    const path = `~/.claude/skills/${name}/SKILL.md`;
    if (hidden.has(name)) assert.ok(body.includes(path), `${path} missing`);
    else assert.ok(!body.includes(path), `${name} is visible but read by path`);
  }
});

test("visual-eli is hidden from model invocation", () => {
  assert.ok(hiddenSkillNames().has("visual-eli"));
});
