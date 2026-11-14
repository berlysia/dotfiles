import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const names = [
  "logic-validator",
  "scope-justification-reviewer",
  "decision-quality-reviewer",
  "greenfield-perspective-reviewer",
];
const definitions = names.map((name) =>
  readFileSync(new URL(`../../../agents/${name}.md`, import.meta.url), "utf8"),
);

describe("reviewer reporting definitions", () => {
  it("has exactly one new section and no old section in each definition", () => {
    for (const text of definitions) {
      assert.equal((text.match(/^## What to Report$/gm) ?? []).length, 1);
      assert.doesNotMatch(text, /^## Deferrable Findings$/m);
    }
  });
  it("shares identical section bodies", () => {
    const bodies = definitions.map(
      (text) =>
        /^## What to Report\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(text)?.[1],
    );
    assert.ok(bodies[0]);
    for (const body of bodies) assert.equal(body, bodies[0]);
  });
});
