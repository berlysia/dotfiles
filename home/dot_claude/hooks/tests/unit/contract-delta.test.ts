import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import {
  changesContracts,
  parseContractDelta,
} from "../../lib/contract-delta.ts";

const doc = (body: string, heading = "## Contract Delta") =>
  `# Spec\n\n## Goal\n\ng\n\n${heading}\n\n${body}\n\n## Key Decisions\n\n- K1\n`;

it("reads a 足す row with its guard and a なし row with a reason", () => {
  const added = parseContractDelta(
    doc("- 足す: DW-9 — x（守るもの: scenario y）"),
  );
  assert.equal(added.ok && added.rows[0]?.kind, "足す");
  const none = parseContractDelta(doc("- なし: 文書だけの変更"));
  assert.equal(none.ok && none.rows.length, 1);
});

it("refuses a missing section, an empty reason and an empty guard", () => {
  for (const [content, reason] of [
    ["# Spec\n\n## Goal\n\ng\n", /no `## Contract Delta` section/],
    [doc("- なし: "), /なし needs a reason/],
    [doc("- 足す: DW-9 — x（守るもの: ）"), /needs a non-empty/],
    [doc("- 変える: DW-9 — x"), /needs a non-empty/],
  ] as const) {
    const r = parseContractDelta(content);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, reason);
  }
});

it("reads only the exact heading and rows outside code fences", () => {
  assert.equal(
    parseContractDelta(doc("- なし: x", "## Contract Delta ")).ok,
    false,
  );
  const fullWidthColon = parseContractDelta(doc("- なし：x"));
  assert.match(fullWidthColon.ok ? "" : fullWidthColon.reason, /has no/);
  const fenced = doc("```\n- 足す: a（守るもの: t）\n```");
  assert.equal(parseContractDelta(fenced).ok, false);
  assert.equal(changesContracts(fenced), false);
});

it("counts 足す and 変える rows as a contract change, even malformed ones", () => {
  assert.equal(
    changesContracts(doc("- 変える: DW-1 — x（守るもの: t）")),
    true,
  );
  assert.equal(changesContracts(doc("- 足す: DW-1 — x")), true);
  assert.equal(changesContracts(doc("- 消す: DW-1\n- なし: x")), false);
  assert.equal(changesContracts("# no section\n"), false);
});

it("does not count the spec template's sample rows", () => {
  const template = readFileSync(
    join(import.meta.dirname, "../../../templates/spec.md"),
    "utf8",
  );
  assert.equal(parseContractDelta(template).ok, false);
});
