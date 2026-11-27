// DW-10: a re-stamp in the same round passes only while review-hash is
// unchanged, so review-hash must cover every section the gate, stamp and
// workflow-test-evidence read. For every pair of documents that differ only
// in their ## Files, ## Scope or ## Contract Delta entries, under each
// heading spelling the parsers accept, equal review-hash implies the same
// Files, Scope and Contract Delta are read.
import { parseContractDelta } from "../../../home/dot_claude/hooks/lib/contract-delta.ts";
import { computeReviewHash, parseFilesPaths, parseScope } from "./lib.mjs";

const SPELLINGS = ["## X", "## X ", "##  X", "##\tX", "## X\t"];
const ENTRIES = {
  Files: [["src/a.ts"], ["src/b.ts"]],
  Scope: [["src/a.ts"], ["src/b.ts"]],
  "Contract Delta": [["- なし: a"], ["- 変える: DW-1 — x（守るもの: t）"]],
};
export const body = (section, heading, entries) =>
  section === "Contract Delta"
    ? `# D\n\n${heading}\n\n${entries.join("\n")}\n\n## Approval\n- Approval Status: pending\n`
    : `# D\n\n${heading}\n\`\`\`\n${entries.join("\n")}\n\`\`\`\n\n## Approval\n- Approval Status: pending\n`;

export function* domain() {
  for (const section of Object.keys(ENTRIES))
    for (const spelling of SPELLINGS)
      for (const a of ENTRIES[section])
        for (const b of ENTRIES[section])
          yield { section, heading: spelling.replace("X", section), a, b };
}

const read = (s, text) =>
  JSON.stringify(
    s.section === "Files"
      ? parseFilesPaths(text)
      : s.section === "Scope"
        ? parseScope(text)
        : parseContractDelta(text),
  );

export function property(s) {
  const left = body(s.section, s.heading, s.a);
  const right = body(s.section, s.heading, s.b);
  return (
    computeReviewHash(left) !== computeReviewHash(right) ||
    read(s, left) === read(s, right)
  );
}
