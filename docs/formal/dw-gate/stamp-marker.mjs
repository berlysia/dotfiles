// DW-9 and the hash chain: the marker `workflow-cli stamp` writes is the
// marker the gate reads back. For spec.md and plan-1.md with every subset of
// the design sections (Files, Key Decisions, Scope, Tasks), a successful
// stamp leaves a latest marker with verdict=pass whose hash is the
// document's hash.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendEvidence,
  computeDocumentHash,
  makeCheckout,
  parseLatestAutoReviewMarker,
  readDoc,
  runWorkflowCli,
  writeDoc,
} from "./lib.mjs";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const REVIEWERS = {
  "spec.md": [
    "logic-validator",
    "scope-justification-reviewer",
    "decision-quality-reviewer",
    "greenfield-perspective-reviewer",
  ],
  "plan-1.md": ["logic-validator", "scope-justification-reviewer"],
};
const SECTIONS = {
  Files: "```\nsrc/a.ts\n```",
  "Key Decisions": "- K1",
  Scope: "```\nsrc/\n```",
  Tasks: "- T1",
};

export function* domain() {
  const names = Object.keys(SECTIONS);
  for (const doc of ["spec.md", "plan-1.md"])
    for (let mask = 0; mask < 1 << names.length; mask++)
      yield { doc, sections: names.filter((_, i) => mask & (1 << i)) };
}

export function stampOnce(s) {
  const c = makeCheckout();
  try {
    writeFileSync(
      join(c.wf, ".round-baseline"),
      `1\t${new Date(NOW.getTime() - 60_000).toISOString()}\n`,
    );
    const ledger = join(c.wf, "reviewer-runs.log");
    for (const slug of REVIEWERS[s.doc])
      appendFileSync(
        ledger,
        `s\t${slug}\t${new Date(NOW.getTime() - 1000).toISOString()}\t${s.doc}\t1\n`,
      );
    if (s.doc !== "spec.md")
      writeDoc(c.wf, "spec.md", "# S\n\n## Key Decisions\n- K\n");
    const outputs = [
      "## Reviewer Outputs (Round 1)",
      "",
      ...REVIEWERS[s.doc].flatMap((r) => [`### ${r}`, "- verdict: pass", ""]),
    ].join("\n");
    const text = [
      "# D",
      "",
      "## Goal",
      "g",
      "",
      // DW-21: a pass stamp of a design document needs a Contract Delta row.
      "## Contract Delta",
      "- なし: model",
      "",
      ...s.sections.flatMap((h) => [`## ${h}`, SECTIONS[h], ""]),
      outputs,
      "## Approval",
      "- Plan Status: complete",
      "- Review Status: pending",
      "- Approval Status: pending",
      "",
      `<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=${NOW.toISOString()} -->`,
      "",
    ].join("\n");
    writeDoc(c.wf, s.doc, text);
    if (s.doc !== "spec.md")
      appendEvidence(
        c.wf,
        s.doc,
        computeDocumentHash(
          text.replace("- Review Status: pending", "- Review Status: pass"),
        ),
        "none",
        null,
        { reason: "model" },
      );
    const deps = {
      cwd: c.wf,
      wfDir: c.wf,
      sessionId: "s",
      wfDirSource: "derived",
      now: NOW,
      ledgerPath: ledger,
    };
    const r = runWorkflowCli(
      [
        "stamp",
        s.doc,
        "--verdict",
        "pass",
        "--reviewers",
        REVIEWERS[s.doc].join("+"),
      ],
      deps,
    );
    return {
      ok: r.exitCode === 0,
      stderr: r.stderr,
      after: readDoc(c.wf, s.doc),
    };
  } finally {
    c.cleanup();
  }
}

export function property(s) {
  const { ok, after } = stampOnce(s);
  if (!ok) return false;
  const marker = parseLatestAutoReviewMarker(after);
  return (
    marker !== null &&
    marker.verdict === "pass" &&
    marker.hash === computeDocumentHash(after)
  );
}
