import { createHash } from "node:crypto";

const REVIEW_MARKER_REGEX = /<!--\s*auto-review:[^>]*-->/g;
const INTENT_TRIAGE_MARKER_REGEX = /<!--\s*intent-triage:[^>]*-->/g;
const REVIEWER_OUTPUTS_HEADING = /^## Reviewer Outputs \(Round \d+\)$/;

export type Normalizer = (content: string) => string;

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

/**
 * Strip every `## Reviewer Outputs (Round N)` section (heading line plus its
 * body up to the next `## ` heading or EOF). The heading match is anchored to
 * the full line via `REVIEWER_OUTPUTS_HEADING`, so `## Reviewer Outputs`
 * without a `(Round N)` suffix is preserved (R3 boundary criterion (i)).
 * EOF termination is handled by line scanning because JS regex has no `\Z`.
 */
function stripReviewerOutputsSections(content: string): string {
  const lines = content.split("\n");
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (REVIEWER_OUTPUTS_HEADING.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && /^## /.test(line) && !REVIEWER_OUTPUTS_HEADING.test(line)) {
      skipping = false;
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return out.join("\n");
}

function extractSectionBody(content: string, heading: string): string | null {
  const lines = content.split("\n");
  const startIdx = lines.findIndex((l) => l === `## ${heading}`);
  if (startIdx === -1) {
    return null;
  }
  const body: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^## /.test(lines[i] ?? "")) {
      break;
    }
    body.push(lines[i] ?? "");
  }
  return body.join("\n").trimEnd();
}

const stripReviewMarkers: Normalizer = (c) =>
  c.replace(REVIEW_MARKER_REGEX, "");
const stripIntentTriageMarkers: Normalizer = (c) =>
  c.replace(INTENT_TRIAGE_MARKER_REGEX, "");
const normalizeCheckboxes: Normalizer = (c) =>
  c.replace(/^(\s*- )\[x\]/gm, "$1[ ]");

/**
 * Canonical normalizers for spec.md / single-layer plan.md (and plan-N.md;
 * `PLAN_NORMALIZERS` is an alias). Strips bookkeeping that must not perturb
 * the "hash change == design change" invariant: auto-review markers (which
 * contain the hash itself), intent-triage markers, and `## Reviewer Outputs
 * (Round N)` sections. Then blanks the Approval Status value and resets
 * checkbox completion so status/progress flips do not change the hash.
 */
const SPEC_NORMALIZERS: ReadonlyArray<Normalizer> = [
  stripReviewMarkers,
  stripIntentTriageMarkers,
  (c) => stripReviewerOutputsSections(c),
  (c) => c.replace(/^(- Approval Status:)\s*.*$/m, "$1"),
  normalizeCheckboxes,
  (c) => c.trimEnd(),
];

const PLAN_NORMALIZERS: ReadonlyArray<Normalizer> = SPEC_NORMALIZERS;

const DESIGN_SECTION_HEADINGS = ["Files", "Key Decisions", "Scope", "Tasks"];
const REVIEW_SECTION_HEADINGS = [
  "Contract Delta",
  "Key Decisions",
  "Alternative Approaches (Greenfield View)",
  "Files",
  "Scope",
  "Tasks",
];

function applyNormalizers(
  content: string,
  normalizers: ReadonlyArray<Normalizer>,
): string {
  return normalizers.reduce((acc, fn) => fn(acc), content);
}

/**
 * Compute the normalized full-content hash for a workflow document.
 * Pass `SPEC_NORMALIZERS` for spec.md / single-layer plan.md and
 * `PLAN_NORMALIZERS` for plan-N.md execution-layer documents.
 */
function computeDocumentHash(
  content: string,
  normalizers: ReadonlyArray<Normalizer> = SPEC_NORMALIZERS,
): string {
  return hashText(applyNormalizers(content, normalizers));
}

export function computeStampHash(
  content: string,
  verdict = "pass",
): string | null {
  const pattern = /^\s*-?\s*Review Status:.*$/m;
  if (!pattern.test(content)) return null;
  return computeDocumentHash(
    content.replace(pattern, `- Review Status: ${verdict}`),
  );
}

/**
 * Section-scoped design hash over only the design sections
 * ({Files, Key Decisions, Scope, Tasks}). Returns `null` when no design
 * section is present so an empty extraction is never a stable hash that
 * two structurally-empty documents could match on (fail-open guard, spec R5).
 */
function computeDesignHash(content: string): string | null {
  const parts: string[] = [];
  for (const heading of DESIGN_SECTION_HEADINGS) {
    const body = extractSectionBody(content, heading);
    if (body !== null) {
      parts.push(`## ${heading}\n${body}`);
    }
  }
  if (parts.length === 0) {
    return null;
  }
  const normalized = normalizeCheckboxes(parts.join("\n")).trimEnd();
  return hashText(normalized);
}

/** Hash the sections protected against re-stamping after a review. */
function computeReviewHash(content: string): string {
  const withoutMarkers = stripIntentTriageMarkers(stripReviewMarkers(content));
  const sections = REVIEW_SECTION_HEADINGS.map(
    (heading) =>
      `## ${heading}\n${extractSectionBody(withoutMarkers, heading) ?? ""}`,
  ).join("\n");
  return hashText(normalizeCheckboxes(sections));
}

/**
 * Count `## Reviewer Outputs (Round N)` headings in a document. Used by K6's
 * pointer-ization to decide whether the current round has already had its
 * one full-text recommendation emitted (spec K6). Reuses
 * `REVIEWER_OUTPUTS_HEADING`, the same anchor `stripReviewerOutputsSections`
 * scans with, so the two never disagree about what counts as a round
 * heading.
 */
function countReviewerOutputsRounds(content: string): number {
  let count = 0;
  for (const line of content.split("\n")) {
    if (REVIEWER_OUTPUTS_HEADING.test(line)) {
      count++;
    }
  }
  return count;
}

export {
  SPEC_NORMALIZERS,
  PLAN_NORMALIZERS,
  applyNormalizers,
  computeDocumentHash,
  computeDesignHash,
  computeReviewHash,
  stripReviewerOutputsSections,
  extractSectionBody,
  countReviewerOutputsRounds,
};
