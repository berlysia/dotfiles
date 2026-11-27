// Shared fixture for the DW gate models. Every model materializes an abstract
// workflow state as real files in a fresh temporary checkout and asks the
// real implementation (imported, not transcribed) what it decides.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeDocumentHash,
  computeReviewHash,
} from "../../../home/dot_claude/hooks/lib/document-hash.ts";
import { appendApproval } from "../../../home/dot_claude/hooks/lib/workflow-approval.ts";
import { evaluateTarget } from "../../../home/dot_claude/hooks/lib/workflow-gate.ts";
import {
  parseFilesPaths,
  parseScope,
} from "../../../home/dot_claude/hooks/lib/workflow-files.ts";
import { parseLatestAutoReviewMarker } from "../../../home/dot_claude/hooks/lib/workflow-marker.ts";
import { runWorkflowCli } from "../../../home/dot_claude/hooks/cli/workflow.ts";
import { appendEvidence } from "../../../home/dot_claude/hooks/lib/test-evidence.ts";

export {
  computeDocumentHash,
  computeReviewHash,
  evaluateTarget,
  parseFilesPaths,
  parseScope,
  parseLatestAutoReviewMarker,
  runWorkflowCli,
  appendEvidence,
  appendApproval,
};

export const SESSION = "abcd1234";

/** A fresh checkout with a workflow dir under .tmp/sessions. */
export function makeCheckout() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "formal-dw-gate-")));
  const wf = join(root, ".tmp", "sessions", SESSION);
  mkdirSync(wf, { recursive: true });
  return {
    root,
    wf,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const fence = (paths) => ["```", ...paths, "```"].join("\n");

/**
 * Workflow document text without a marker. `files` / `scope` add the fenced
 * sections the gate parses; `heading` lets a model spell the heading.
 */
export function docText({
  title,
  goal = "g",
  files = null,
  scope = null,
  keyDecisions = true,
  planStatus = "complete",
  reviewStatus = "pass",
  approval = "pending",
  filesHeading = "## Files",
  scopeHeading = "## Scope",
  extra = "",
}) {
  // DW-21: a pass stamp of a design document needs a Contract Delta row.
  const parts = [
    `# ${title}`,
    "",
    "## Goal",
    goal,
    "",
    "## Contract Delta",
    "- なし: model",
    "",
  ];
  if (keyDecisions) parts.push("## Key Decisions", "- K1", "");
  if (scope) parts.push(scopeHeading, fence(scope), "");
  if (files) parts.push(filesHeading, fence(files), "");
  if (extra) parts.push(extra, "");
  parts.push(
    "## Approval",
    `- Plan Status: ${planStatus}`,
    `- Review Status: ${reviewStatus}`,
    `- Approval Status: ${approval}`,
    "",
  );
  return parts.join("\n");
}

export function markerLine({ verdict, hash, parent = null }) {
  const fields = [`verdict=${verdict}`, `hash=${hash}`, "round=1"];
  if (parent !== null) fields.push(`parent-spec-hash=${parent}`);
  fields.push("at=2026-11-27T00:00:00.000Z", "reviewers=logic-validator");
  return `<!-- auto-review: ${fields.join("; ")} -->`;
}

export const hashOf = (text) => computeDocumentHash(text);
export const STALE = "0".repeat(64);

/**
 * One document's gate-relevant state, as one of nine variants: all six
 * conditions hold, or exactly one fails.
 */
export const DOC_VARIANTS = [
  "ok",
  "plan-status",
  "review-status",
  "approval-line",
  "ledger-none",
  "ledger-stale",
  "marker-fail",
  "marker-stale",
  "marker-none",
];

/** Text of a document in `variant`, with a marker whose parent is `parent` (plan-N.md only). */
export function variantText(base, variant, parent = null) {
  const text = docText({
    ...base,
    planStatus: variant === "plan-status" ? "draft" : "complete",
    reviewStatus: variant === "review-status" ? "pending" : "pass",
    approval: variant === "approval-line" ? "pending" : "approved",
  });
  const h = hashOf(text);
  if (variant === "marker-none") return text;
  const marker =
    variant === "marker-fail"
      ? markerLine({ verdict: "needs-work", hash: h, parent })
      : markerLine({
          verdict: "pass",
          hash: variant === "marker-stale" ? STALE : h,
          parent,
        });
  return `${text}\n${marker}\n`;
}

/** The ledger line this variant implies, or null. */
/**
 * The ledger line for one document variant. A plan-N.md line carries `spec`,
 * the spec.md hash the user approved it against, as recordOne writes it.
 */
export function variantLedger(
  name,
  text,
  variant,
  delegate = false,
  spec = undefined,
) {
  if (variant === "ledger-none") return null;
  const hash = variant === "ledger-stale" ? STALE : hashOf(text);
  return {
    doc: name,
    hash,
    session: "s",
    at: "2026-11-27T00:00:00.000Z",
    via: "utterance",
    ...(delegate ? { delegate: "plans-in-scope" } : {}),
    ...(spec === undefined ? {} : { spec }),
  };
}

export function writeDoc(wf, name, text) {
  writeFileSync(join(wf, name), text);
}

export function readDoc(wf, name) {
  return readFileSync(join(wf, name), "utf8");
}

/** The gate's decision for `target`, folded to the four outcomes the contracts name. */
export function gateOutcome(wf, root, target) {
  const e = evaluateTarget({
    wfDir: wf,
    projectRoot: root,
    target: join(root, target),
  });
  if (e.kind === "inactive") return "inactive";
  if (e.kind === "allow")
    return e.basis === "delegated" ? "allow-delegated" : "allow-approved";
  if (e.kind === "no-plan-owner") return e.relaxable ? "off-plan-warn" : "deny";
  return "deny";
}
