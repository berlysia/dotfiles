// Acceptance checks for plan-4: the documents no longer describe the removed
// review-round machinery, and the record of the change exists. Written before
// the change, so it fails on the current tree.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "..",
);
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

const DOCS = [
  ".skills/document-workflow-reference/SKILL.md",
  ".skills/document-workflow-operator/SKILL.md",
  "home/dot_claude/rules/workflow.md",
  "home/dot_claude/rules/external-review.md",
  "home/dot_claude/templates/plan-execution.md",
  "CONTEXT.md",
];
const RETIRED = [
  "--self-extend",
  "--reframer-extend",
  "review-reframer",
  "round-budget.md",
];

for (const doc of DOCS) {
  test(`${doc} names no retired mechanism`, () => {
    const text = read(doc);
    for (const word of RETIRED) {
      assert.ok(!text.includes(word), `${doc} still contains ${word}`);
    }
  });
}

test("retired files are gone", () => {
  for (const rel of [
    ".skills/document-workflow-reference/references/round-budget.md",
    "home/dot_claude/agents/review-reframer.md",
  ]) {
    assert.ok(!existsSync(join(root, rel)), `${rel} still exists`);
  }
});

test("the reference skill describes the current mechanism", () => {
  const text = read(".skills/document-workflow-reference/SKILL.md");
  for (const word of ["workflow-test-evidence", "review-hash", "--extend"]) {
    assert.ok(text.includes(word), `reference skill lacks ${word}`);
  }
});

test("ADR-0090 exists with the sections a decision record needs", () => {
  const text = read(
    "docs/decisions/0090-one-review-round-and-test-evidence.md",
  );
  for (const heading of ["## Status", "## Decision", "## 却下した代替案"]) {
    assert.ok(text.includes(heading), `ADR-0090 lacks ${heading}`);
  }
});

test("ADR-0043 points at the ADR that replaces it", () => {
  const text = read(
    "docs/decisions/0043-round-self-extension-without-asking.md",
  );
  const status = text.slice(
    text.indexOf("## Status"),
    text.indexOf("## Context"),
  );
  assert.ok(status.includes("0090"), "ADR-0043 Status does not mention 0090");
});

test("ADR-0025 notes that the document it names was removed", () => {
  const text = read("docs/decisions/0025-deployed-docs-self-contained.md");
  assert.ok(text.includes("0090"), "ADR-0025 does not mention 0090");
});

// Only the agent definition needs an entry: files inside a skill are synced
// with rsync --delete, which removes the deployed copy by itself.
test(".chezmoiremove lists the deployed copy of the retired agent", () => {
  const text = read("home/.chezmoiremove");
  assert.ok(text.includes(".claude/agents/review-reframer.md"));
});
