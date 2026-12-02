/**
 * The one owner of the reviewer launch formats: the `workflow-review: ` line a
 * reviewer prompt starts with, the rows of `reviewer-runs.log`, the reason
 * codes of a launch that cannot be tied to a document, and the "is a review
 * round open" judgment.
 *
 * Leaf module: node built-ins only. The recorder hook, `workflow-cli`, and the
 * review core all import it, so none of them keeps a private copy of a format.
 * Two small pieces are copied from `document-hash.ts` / `workflow-marker.ts`
 * (the heading count and the marker regex) to keep this module a leaf; the
 * unit test pins both copies to the originals.
 */

import { basename, dirname } from "node:path";

export const METADATA_PREFIX = "workflow-review: ";

/** Reasons a launch could not be tied to a document, with their labels. */
const FAILURE_LABELS: ReadonlyMap<string, string> = new Map([
  ["no-line", "1 行目に workflow-review: の行が無い"],
  ["not-line-1", "workflow-review: の行が 1 行目以外にある"],
  ["multiple-lines", "workflow-review: の行が複数ある"],
  ["invalid-json", "workflow-review: の行が JSON として読めない"],
  ["invalid-round", "round が正の整数でない"],
  ["reviewer-mismatch", "reviewer が起動した subagent_type と合わない"],
  ["doc-outside-wfdir", "doc が workflow dir 直下の文書でない"],
]);

export type ReviewFailureReason =
  | "no-line"
  | "not-line-1"
  | "multiple-lines"
  | "invalid-json"
  | "invalid-round"
  | "reviewer-mismatch"
  | "doc-outside-wfdir";

export const UNKNOWN_REASON_LABEL = "不明な理由コード";
export const LEGACY_ROW_LABEL = "文書の分からない記録（理由の記録なし）";

/**
 * Japanese label of a reason code. An unknown code (including `constructor`,
 * `__proto__`, `toString`, or any text a hand-edited ledger holds) maps to a
 * fixed label; the input is never echoed.
 */
export function reasonLabel(code: string): string {
  return FAILURE_LABELS.get(code) ?? UNKNOWN_REASON_LABEL;
}

export function isReviewFailureReason(
  code: string,
): code is ReviewFailureReason {
  return FAILURE_LABELS.has(code);
}

/** `spec.md`, `plan.md`, `plan-N.md`: the documents a review round belongs to. */
export function isWorkflowDocName(name: string): boolean {
  return /^(spec|plan|plan-[0-9]+)\.md$/.test(name);
}

const SUBAGENT_TYPE_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/** The last `:`-separated segment, as the ledger and stamp compare reviewers. */
function lastSegment(value: string): string {
  return value.split(":").at(-1) ?? value;
}

// ---------------------------------------------------------------------------
// metadata line
// ---------------------------------------------------------------------------

export function formatMetadataLine(value: {
  doc: string;
  round: number;
  reviewer: string;
}): string {
  return `${METADATA_PREFIX}${JSON.stringify({
    doc: value.doc,
    round: value.round,
    reviewer: value.reviewer,
  })}`;
}

export type MetadataParse =
  | { ok: true; doc: string; round: number }
  | { ok: false; reason: ReviewFailureReason };

/**
 * Reads the metadata line of a reviewer prompt. Only line 1 counts; a second
 * `workflow-review: ` line anywhere makes it ambiguous. `doc` must sit
 * directly in `wfDir` and be a workflow document.
 */
export function parseMetadata(
  prompt: string,
  wfDir: string,
  slug: string,
): MetadataParse {
  const lines = prompt.split("\n");
  const matching = lines.filter((line) => line.startsWith(METADATA_PREFIX));
  if (matching.length === 0) return { ok: false, reason: "no-line" };
  const first = lines[0];
  if (first === undefined || !first.startsWith(METADATA_PREFIX))
    return { ok: false, reason: "not-line-1" };
  if (matching.length > 1) return { ok: false, reason: "multiple-lines" };
  let value: { doc?: unknown; round?: unknown; reviewer?: unknown };
  try {
    value = JSON.parse(first.slice(METADATA_PREFIX.length));
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error("not an object");
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  if (
    typeof value.round !== "number" ||
    !Number.isSafeInteger(value.round) ||
    value.round < 1
  )
    return { ok: false, reason: "invalid-round" };
  if (
    typeof value.reviewer !== "string" ||
    lastSegment(value.reviewer) !== lastSegment(slug)
  )
    return { ok: false, reason: "reviewer-mismatch" };
  if (
    typeof value.doc !== "string" ||
    dirname(value.doc) !== wfDir ||
    !isWorkflowDocName(basename(value.doc))
  )
    return { ok: false, reason: "doc-outside-wfdir" };
  return { ok: true, doc: basename(value.doc), round: value.round };
}

// ---------------------------------------------------------------------------
// ledger rows
// ---------------------------------------------------------------------------

/** True when `subagentType` may be written to the ledger at all. */
export function isLedgerSubagentType(subagentType: string): boolean {
  return SUBAGENT_TYPE_PATTERN.test(subagentType);
}

/**
 * One ledger row, or null when a value would break the tab-separated format
 * (tab, newline, control characters, an over-long or odd `subagent_type`).
 * 5 columns when tied to a document, else 4 columns with the reason code.
 */
export function buildLedgerLine(row: {
  session: string;
  subagentType: string;
  at: string;
  result: MetadataParse;
}): string | null {
  if (!isLedgerSubagentType(row.subagentType)) return null;
  if (/[\t\r\n]/.test(row.session) || /[\t\r\n]/.test(row.at)) return null;
  const head = `${row.session}\t${row.subagentType}\t${row.at}`;
  if (!row.result.ok) return `${head}\t${row.result.reason}`;
  if (!isWorkflowDocName(row.result.doc)) return null;
  return `${head}\t${row.result.doc}\t${row.result.round}`;
}

export type LedgerRow =
  | { kind: "legacy"; session: string; subagentType: string; at: string }
  | {
      kind: "reason";
      session: string;
      subagentType: string;
      at: string;
      reason: string;
    }
  | {
      kind: "doc";
      session: string;
      subagentType: string;
      at: string;
      doc: string;
      round: number;
    };

/** Parses one ledger row by its column count; null when it fits no format. */
export function parseLedgerLine(line: string): LedgerRow | null {
  const parts = line.split("\t");
  const [session, subagentType, at] = parts;
  if (session === undefined || !subagentType || !at) return null;
  if (parts.length === 3) return { kind: "legacy", session, subagentType, at };
  if (parts.length === 4)
    return {
      kind: "reason",
      session,
      subagentType,
      at,
      reason: parts[3] ?? "",
    };
  if (parts.length === 5) {
    const doc = parts[3] ?? "";
    const round = parts[4] ?? "";
    if (!doc || !/^[0-9]+$/.test(round)) return null;
    return {
      kind: "doc",
      session,
      subagentType,
      at,
      doc,
      round: Number(round),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// round open judgment
// ---------------------------------------------------------------------------

// Copies of `document-hash.ts` REVIEWER_OUTPUTS_HEADING and `workflow-marker.ts`
// REVIEW_MARKER_REGEX; the unit test compares behavior with the originals.
const REVIEWER_OUTPUTS_HEADING = /^## Reviewer Outputs \(Round \d+\)$/;
const REVIEW_MARKER_REGEX = /<!--\s*auto-review:[^>]*-->/g;

/** Number of `## Reviewer Outputs (Round N)` headings. */
export function countRoundHeadings(content: string): number {
  let count = 0;
  for (const line of content.split("\n")) {
    if (REVIEWER_OUTPUTS_HEADING.test(line)) count++;
  }
  return count;
}

/** `round=` of the newest auto-review marker; null when absent or no marker. */
export function latestMarkerRound(content: string): number | null {
  const markers = content.match(REVIEW_MARKER_REGEX) ?? [];
  const latest = markers[markers.length - 1];
  const round = latest ? /\bround=(\d+)/.exec(latest) : null;
  return round?.[1] ? Number.parseInt(round[1], 10) : null;
}

/**
 * Whether the document has a review round that is not stamped yet: at least
 * one heading and more headings than the newest marker's `round=`. No marker
 * or a `pending` marker counts as round 0; a legacy marker without `round=`
 * that carries a verdict counts as stamped.
 */
export function isReviewRoundOpen(content: string): boolean {
  const headings = countRoundHeadings(content);
  if (headings < 1) return false;
  const markers = content.match(REVIEW_MARKER_REGEX) ?? [];
  const latest = markers[markers.length - 1];
  if (latest === undefined) return true;
  if (/auto-review:\s*pending/.test(latest)) return true;
  const round = latestMarkerRound(content);
  if (round === null) return false;
  return headings > round;
}
