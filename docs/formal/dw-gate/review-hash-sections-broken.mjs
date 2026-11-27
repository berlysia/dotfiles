// Broken variant of review-hash-sections: the gate's section reader before
// the fix, which split on /^##\s+/ and trimmed the heading, so it accepted
// spellings the review hash does not cover.
import { computeReviewHash } from "./lib.mjs";
import { domain as baseDomain } from "./review-hash-sections.mjs";

export const domain = baseDomain;

function tolerantEntries(content, heading) {
  const section = content
    .split(/^##\s+/m)
    .find((s) => (s.split("\n")[0] ?? "").trim() === heading);
  if (!section) return [];
  const body = section.slice(section.indexOf("\n") + 1);
  return [...body.matchAll(/^```[^\n]*\n([\s\S]*?)\n```/gm)].flatMap((m) =>
    m[1]
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

const body = (heading, entries) =>
  `# D\n\n${heading}\n\`\`\`\n${entries.join("\n")}\n\`\`\`\n\n## Approval\n- Approval Status: pending\n`;

export function property(s) {
  const left = body(s.heading, s.a);
  const right = body(s.heading, s.b);
  const read = (t) => JSON.stringify(tolerantEntries(t, s.section));
  return (
    computeReviewHash(left) !== computeReviewHash(right) ||
    read(left) === read(right)
  );
}
