// DW-10: a re-stamp in the same round passes only while review-hash is
// unchanged, so review-hash must cover every section the gate reads. For
// every pair of documents that differ only in their ## Files or ## Scope
// entries, under each heading spelling the gate's parser accepts, equal
// review-hash implies the gate reads the same Files and the same Scope.
import { computeReviewHash, parseFilesPaths, parseScope } from "./lib.mjs";

const SPELLINGS = ["## X", "## X ", "##  X", "##\tX", "## X\t"];
const ENTRIES = [["src/a.ts"], ["src/b.ts"]];
const body = (heading, entries) =>
  `# D\n\n${heading}\n\`\`\`\n${entries.join("\n")}\n\`\`\`\n\n## Approval\n- Approval Status: pending\n`;

export function* domain() {
  for (const section of ["Files", "Scope"])
    for (const spelling of SPELLINGS)
      for (const a of ENTRIES)
        for (const b of ENTRIES)
          yield { section, heading: spelling.replace("X", section), a, b };
}

const read = (s, text) =>
  JSON.stringify(
    s.section === "Files" ? parseFilesPaths(text) : parseScope(text),
  );

export function property(s) {
  const left = body(s.heading, s.a);
  const right = body(s.heading, s.b);
  return (
    computeReviewHash(left) !== computeReviewHash(right) ||
    read(s, left) === read(s, right)
  );
}
