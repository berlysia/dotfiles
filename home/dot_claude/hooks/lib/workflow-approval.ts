/**
 * The approval ledger (spec K8): which version of a workflow document a
 * human approved. One JSON object per line, appended by approval-recorder
 * when the user says `承認` in the conversation. The gate trusts this file,
 * not the Approval Status line -- the line is display and the way to revoke.
 *
 * JSON Lines so document names and session ids need no delimiter rules of
 * their own. The reader keeps only the last line per document: approve,
 * revise, then revert to the approved text and the old approval does not
 * come back. `session` is audit only and never matched, so a wfDir copied by
 * task-handoff keeps its approvals for unchanged documents.
 *
 * A leaf-like module: it depends on node builtins and on the leaf
 * sanitize-display.ts (the display projection of approval text). The
 * document hash is computed by the gate, which is the only reader.
 */

import {
  closeSync,
  constants as fsConstants,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { sanitizeForDisplay } from "./sanitize-display.ts";
import { readEvidence, type EvidenceRecord } from "./test-evidence.ts";

export function evidenceBasis(
  wfDir: string,
  doc: string,
  hash: string,
): EvidenceRecord | undefined {
  const result = evaluateEvidence(readEvidence(wfDir), doc, hash);
  return result.ok ? result.basis : undefined;
}

export type EvidenceRejectionReason =
  | "no-record"
  | "stale-hash"
  | "passed"
  | "no-fresh-test"
  | "tracked-test";
export function evaluateEvidence(
  records: EvidenceRecord[],
  doc: string,
  hash: string,
):
  | { ok: true; basis: EvidenceRecord }
  | { ok: false; reason: EvidenceRejectionReason; detail?: string[] } {
  const matching = records.filter((r) => r.doc === doc && r.hash === hash);
  const basis =
    matching.findLast(
      (r) =>
        r.kind === "run" &&
        r.exit !== 0 &&
        r.data.fresh.length > 0 &&
        r.data.trackedTests.length === 0,
    ) ?? matching.findLast((r) => r.kind === "none");
  if (basis) return { ok: true, basis };
  if (!records.some((r) => r.doc === doc))
    return { ok: false, reason: "no-record" };
  if (!matching.length) return { ok: false, reason: "stale-hash" };
  const run = matching.findLast((r) => r.kind === "run");
  if (!run) return { ok: false, reason: "no-record" };
  if (run.exit === 0) return { ok: false, reason: "passed" };
  if (!run.data.fresh.length) return { ok: false, reason: "no-fresh-test" };
  return {
    ok: false,
    reason: "tracked-test",
    detail: run.data.trackedTests.slice(0, 3),
  };
}

export function evidenceRejectionText(result: {
  reason: EvidenceRejectionReason;
  detail?: string[];
}): string {
  const detail = result.detail
    ?.map((path) => sanitizeEvidenceText(path).replace(/[\r\n]/g, " "))
    .join(", ");
  return `${result.reason}${detail ? ` ${detail}` : ""}`;
}

export function evidenceSummary(record: EvidenceRecord): string {
  const value =
    record.kind === "run" ? record.data.argv.join(" ") : record.data.reason;
  const safe = sanitizeEvidenceText(value)
    .replace(/[「」]/g, '"')
    .replace(/hash=/g, "hash:");
  const summary =
    record.kind === "run"
      ? `test: exit=${record.exit} ${safe}`
      : `NO TEST: ${safe}`;
  const chars = Array.from(summary);
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : summary;
}

export function sanitizeEvidenceText(value: string): string {
  // Keep the display sanitizer's per-call limit from truncating evidence early.
  const chars = Array.from(value);
  const parts: string[] = [];
  for (let i = 0; i < chars.length; i += 100)
    parts.push(sanitizeForDisplay(chars.slice(i, i + 100).join("")));
  return parts.join("");
}

export function withEvidence<T extends ApprovalDoc>(
  wfDir: string,
  docs: readonly T[],
): (T & { evidence?: string })[] {
  return docs.map((doc) => {
    const basis = evidenceBasis(wfDir, doc.name, doc.hash);
    // A sequence number distinguishes repeated or identically truncated records.
    const records = basis ? readEvidence(wfDir) : [];
    const index = basis
      ? records.findLastIndex(
          (r) => JSON.stringify(r) === JSON.stringify(basis),
        )
      : -1;
    return basis
      ? {
          ...doc,
          evidence: `[evidence ${index + 1}] ${evidenceSummary(basis)}`,
        }
      : doc;
  });
}

export const APPROVALS_LOG = "approvals.log";
export const AGY_APPROVAL_CONSUMED = ".agy-approval-consumed.json";

// The keyword alone is case-insensitive; document names are not, so a
// case-insensitive filesystem cannot turn `PLAN.MD` into a ledger key the
// gate never looks up.
const UTTERANCE =
  /^(?:承認|[Aa][Pp][Pp][Rr][Oo][Vv][Ee])((?:[ \t　]+(?:spec\.md|plan\.md|plan-[0-9]+\.md))*)[ \t　]*[。.!！]?$/;
const UTTERANCE_WITH_DELEGATE =
  /^(?:承認|[Aa][Pp][Pp][Rr][Oo][Vv][Ee])((?:[ \t　]+(?:spec\.md|plan\.md|plan-[0-9]+\.md))*)(?:[ \t　]+(委任|--delegate|[Dd][Ee][Ll][Ee][Gg][Aa][Tt][Ee]))?[ \t　]*[。.!！]?$/;

/** The document names in an approval utterance, or null when the prompt is not one. */
export function parseApprovalUtterance(
  prompt: string,
): { docs: string[] } | null {
  const match = UTTERANCE.exec(prompt.trim());
  if (!match) return null;
  const names = (match[1] ?? "")
    .trim()
    .split(/[ \t　]+/)
    .filter(Boolean);
  return { docs: [...new Set(names)] };
}

/**
 * Approval utterance parser supporting an optional trailing delegation flag
 * (`委任` / `--delegate` / `delegate`). Used by the Antigravity PreInvocation
 * recorder and by `isApprovalShapedPrompt` (DW-15).
 */
export function parseApprovalUtteranceWithDelegate(
  prompt: string,
): { docs: string[]; delegate: boolean } | null {
  const match = UTTERANCE_WITH_DELEGATE.exec(prompt.trim());
  if (!match) return null;
  const names = (match[1] ?? "")
    .trim()
    .split(/[ \t　]+/)
    .filter(Boolean);
  return {
    docs: [...new Set(names)],
    delegate: match[2] !== undefined,
  };
}

/**
 * Whether a prompt someone schedules would read as an approval when it
 * fires. Wider than parseApprovalUtterance on purpose: the prompt is also
 * checked after NFKC and with format characters (ZWSP, BOM...) removed, so a
 * front-end that normalizes the fired prompt cannot turn a refused-to-record
 * text into a recorded one. The extra denials (full-width `ＡＰＰＲＯＶＥ`)
 * cost nothing: nobody has a reason to schedule them.
 */
export function isApprovalShapedPrompt(prompt: unknown): boolean {
  if (typeof prompt !== "string") return false;
  if (parseApprovalUtteranceWithDelegate(prompt) !== null) return true;
  const normalized = prompt.normalize("NFKC").replace(/\p{Cf}/gu, "");
  return parseApprovalUtteranceWithDelegate(normalized) !== null;
}

/** Which route recorded the approval. Audit only; the gate never reads it. */
export type ApprovalVia = "utterance" | "ask" | "terminal";

/** What a spec.md approval hands over. Only spec.md lines carry it. */
export type ApprovalDelegate = "plans-in-scope";

export interface ApprovalRecord {
  doc: string;
  hash: string;
  session: string;
  at: string;
  via?: ApprovalVia;
  delegate?: ApprovalDelegate;
  /**
   * plan-N.md lines only: the spec.md hash the plan was approved against.
   * The gate counts the approval only while spec.md still has this hash.
   */
  spec?: string;
}

export interface LatestApprovals {
  latest: Map<string, ApprovalRecord>;
  /** Lines that were not a valid version-1 record. */
  ignoredLines: number;
  /** Set when the log exists but cannot be read; the caller must treat every document as unapproved. */
  readError?: string;
}

const HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * One line, one write on an O_APPEND descriptor, so concurrent appends never
 * interleave mid-line. O_NOFOLLOW: a symlink planted at the ledger's name
 * makes the append fail instead of writing into whatever it points at.
 */
export function appendApproval(wfDir: string, record: ApprovalRecord): void {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    fsConstants.O_NOFOLLOW;
  const fd = openSync(join(wfDir, APPROVALS_LOG), flags, 0o644);
  try {
    writeSync(fd, `${JSON.stringify({ v: 1, ...record })}\n`);
  } finally {
    closeSync(fd);
  }
}

/**
 * The last valid record per document. Lines that are not JSON, not version
 * 1, or miss a field are skipped and counted, so a diagnosis can say the
 * ledger had lines it did not understand (a newer writer, a hand edit)
 * instead of silently treating them as absent. A log that cannot be read
 * (a directory, EACCES, ELOOP) is reported, not thrown: an exception would
 * reach the guard's catch, which allows the call.
 */
export function readLatestApprovals(wfDir: string): LatestApprovals {
  const latest = new Map<string, ApprovalRecord>();
  let text: string;
  try {
    text = readFileSync(join(wfDir, APPROVALS_LOG), "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { latest, ignoredLines: 0 };
    }
    return { latest, ignoredLines: 0, readError: code ?? String(error) };
  }
  let ignoredLines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const record = parseRecord(line);
    if (record === null) {
      ignoredLines++;
      continue;
    }
    latest.set(record.doc, record);
  }
  return { latest, ignoredLines };
}

function parseRecord(line: string): ApprovalRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { v, doc, hash, session, at, via, delegate, spec } = value as Record<
    string,
    unknown
  >;
  if (v !== 1) return null;
  if (
    typeof doc !== "string" ||
    typeof session !== "string" ||
    typeof at !== "string"
  )
    return null;
  if (typeof hash !== "string" || !HASH_PATTERN.test(hash)) return null;
  const record: ApprovalRecord = { doc, hash, session, at };
  if (via === "utterance" || via === "ask" || via === "terminal")
    record.via = via;
  if (delegate === "plans-in-scope") record.delegate = delegate;
  if (typeof spec === "string" && HASH_PATTERN.test(spec)) record.spec = spec;
  return record;
}

// --- AskUserQuestion approval question (spec K3 / K4 / K7) ---------------
//
// The question text is generated by `workflow-cli ask-approval` and compared
// whole by the recorder, so what the user sees is only ever what the
// mechanism produced. Everything here is pure.

export const APPROVAL_QUESTION_PREFIX = "Document Workflow の承認";
const APPROVAL_QUESTION_BODY =
  "承認する文書にチェックを付ける（議論したい場合は Esc）";
export const APPROVAL_HEADER = "承認";
export const DECLINE_LABEL = "承認しない";
export const DECLINE_DESCRIPTION = "今は承認しない（何を直すか伝える）";
export const HASH_PREFIX = "hash=";
export const HASH_PREFIX_LENGTH = 12;
// AskUserQuestion allows 2-4 options; one is the decline option.
export const MAX_DOCS_PER_QUESTION = 3;
export const WORKFLOW_DOC_NAME = /^(spec|plan|plan-[1-9][0-9]*)\.md$/;

// The second question, asked only together with spec.md. Its text starts
// with APPROVAL_QUESTION_PREFIX so isApprovalLikeQuestion holds for it alone.
export const DELEGATION_QUESTION_TEXT =
  "Document Workflow の承認（委任）: spec.md の Scope に収まる plan-N.md を、個別の承認なしで実装へ進めますか";
export const DELEGATE_NO_DESCRIPTION = "plan-N.md は 1 つずつ承認する";
const DELEGATION_HEADER = "委任";
const DELEGATE_NO_LABEL = "委任しない";
const DELEGATE_YES_LABEL = "委任する";
const SCOPE_ROW_EXCLUDED = "（委任の対象外）";

/** One `## Scope` row as the caller judged it; this module does no file access. */
export interface DelegationScopeRow {
  entry: string;
  protected: boolean;
}

export interface ApprovalDoc {
  name: string;
  hash: string;
  /** The document's H1 (see extractDocumentTitle), or null when it has none. */
  title: string | null;
  evidence?: string;
}

/**
 * Where the approval is for, as shown in the question text. Both parts come
 * from the workflow dir path (describeApprovalWorkflow), so the CLI and the
 * recorder derive the same value from the same wfDir.
 */
export interface ApprovalWorkflow {
  tree: string | null;
  id: string | null;
}

const MAX_TITLE_CODE_POINTS = 60;
const MAX_IDENTITY_CODE_POINTS = 256;
const ELLIPSIS = "…";
const SPACE_RUNS = /[\p{Cc}\p{Zs}\p{Zl}\p{Zp}]+/gu;
const TITLE_BRACKETS = /[「」]/gu;
const IDENTITY_PARENS = /[（）]/gu;

/**
 * Project text that came from a document or a path onto something that can
 * be shown inside the approval question without breaking out of it. Order
 * matters: (1) runs of whitespace/separators become one space so words split
 * by a newline do not fuse when control characters are removed; (2)
 * sanitizeForDisplay removes backticks, format/bidi/default-ignorable
 * characters; (3) `strip` removes the caller's delimiter characters; (4) NFC,
 * after removal, so characters made adjacent by removal compose and the
 * output is a fixed point of NFC (a client that returns it NFC-normalized
 * still matches); (5) spaces collapse and trim; (6) over `maxCodePoints`
 * code points, keep the first max-1, trim, and append an ellipsis.
 */
export function projectApprovalText(
  raw: string,
  maxCodePoints: number,
  strip?: RegExp,
): string {
  let text = sanitizeForDisplay(raw.replace(SPACE_RUNS, " "));
  if (strip !== undefined) text = text.replace(strip, "");
  text = text.normalize("NFC").replace(/ {2,}/g, " ").trim();
  const points = [...text];
  if (points.length <= maxCodePoints) return text;
  const cut = points
    .slice(0, maxCodePoints - 1)
    .join("")
    .trimEnd();
  return `${cut}${ELLIPSIS}`.normalize("NFC");
}

function projectIdentity(raw: string): string | null {
  const projected = projectApprovalText(
    raw,
    MAX_IDENTITY_CODE_POINTS,
    IDENTITY_PARENS,
  );
  return projected === "" ? null : projected;
}

/**
 * The work tree name and workflow id of a workflow dir
 * (`<tree>/.tmp/sessions/<id>`). The tree is known only for that exact
 * shape; a deeper pin or a missing `.tmp` yields null rather than a guess.
 */
export function describeApprovalWorkflow(wfDir: string): ApprovalWorkflow {
  const id = projectIdentity(basename(wfDir));
  const sessions = dirname(wfDir);
  const dotTmp = dirname(sessions);
  const tree =
    basename(sessions) === "sessions" && basename(dotTmp) === ".tmp"
      ? projectIdentity(basename(dirname(dotTmp)))
      : null;
  return { tree, id };
}

/** The question text; the fixed prefix is always first. */
export function buildApprovalQuestionText(workflow: ApprovalWorkflow): string {
  const { tree, id } = workflow;
  const where =
    tree !== null && id !== null
      ? `（${tree} / ${id}）`
      : tree !== null
        ? `（${tree}）`
        : id !== null
          ? `（${id}）`
          : "";
  return `${APPROVAL_QUESTION_PREFIX}${where}: ${APPROVAL_QUESTION_BODY}`;
}

/**
 * The first H1 of a workflow document, projected for display, or null.
 * Pass normalized content (the text the document hash is computed from), so
 * the title cannot come from a region the hash ignores. Headings inside
 * code fences are skipped; a `## ` line outside fences ends the search, so
 * later sections never supply a title.
 */
export function extractDocumentTitle(normalizedContent: string): string | null {
  const text = normalizedContent.startsWith("\uFEFF")
    ? normalizedContent.slice(1)
    : normalizedContent;
  let fence: { char: string; count: number } | null = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (fence !== null) {
      const closer = /^(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (
        closer !== undefined &&
        closer[0] === fence.char &&
        closer.length >= fence.count
      ) {
        fence = null;
      }
      continue;
    }
    const opener = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (opener !== undefined) {
      fence = { char: opener[0] ?? "`", count: opener.length };
      continue;
    }
    if (line.startsWith("## ")) return null;
    if (line.startsWith("# ")) {
      const title = projectApprovalText(
        line.slice(2),
        MAX_TITLE_CODE_POINTS,
        TITLE_BRACKETS,
      );
      return title === "" ? null : title;
    }
  }
  return null;
}
export interface ApprovalOption {
  label: string;
  description: string;
}
export interface ApprovalQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: ApprovalOption[];
}

/** Keeps the input order. Throws instead of silently truncating or fixing the list. */
export function buildApprovalQuestions(
  docs: readonly ApprovalDoc[],
  workflow: ApprovalWorkflow,
  delegation?: readonly DelegationScopeRow[],
): ApprovalQuestion[] {
  if (docs.length < 1 || docs.length > MAX_DOCS_PER_QUESTION) {
    throw new Error(
      `approval question needs 1-${MAX_DOCS_PER_QUESTION} documents, got ${docs.length}`,
    );
  }
  const names = new Set<string>();
  for (const { name } of docs) {
    if (!WORKFLOW_DOC_NAME.test(name)) {
      throw new Error(`not a workflow document name: ${JSON.stringify(name)}`);
    }
    if (names.has(name)) throw new Error(`duplicate document: ${name}`);
    names.add(name);
  }
  const approval: ApprovalQuestion = {
    question: buildApprovalQuestionText(workflow),
    header: APPROVAL_HEADER,
    multiSelect: true,
    options: [
      ...docs.map(({ name, hash, title, evidence }) => ({
        label: name,
        description: `${HASH_PREFIX}${hash.slice(0, HASH_PREFIX_LENGTH)}${
          title === null ? "" : ` 「${title}」`
        }${evidence === undefined ? "" : ` ${evidence}`}`,
      })),
      { label: DECLINE_LABEL, description: DECLINE_DESCRIPTION },
    ],
  };
  if (delegation === undefined) return [approval];
  if (!names.has("spec.md")) {
    throw new Error(
      "the delegation question is asked only together with spec.md",
    );
  }
  return [approval, buildDelegationQuestion(delegation)];
}

function buildDelegationQuestion(
  rows: readonly DelegationScopeRow[],
): ApprovalQuestion {
  if (rows.length < 1 || rows.every((row) => row.protected)) {
    throw new Error(
      "the delegation question needs a Scope row that can be delegated",
    );
  }
  const listed = rows
    .map((row) =>
      row.protected ? `${row.entry}${SCOPE_ROW_EXCLUDED}` : row.entry,
    )
    .join(", ");
  return {
    question: DELEGATION_QUESTION_TEXT,
    header: DELEGATION_HEADER,
    multiSelect: false,
    options: [
      { label: DELEGATE_NO_LABEL, description: DELEGATE_NO_DESCRIPTION },
      {
        label: DELEGATE_YES_LABEL,
        description: `Scope: ${listed}。レビューを通った plan-N.md は承認を待たずに実装へ進む`,
      },
    ],
  };
}

export type DelegationAnswer = "delegate" | "keep" | "other";

/** The answer to the delegation question. Anything but the two labels is "other". */
export function matchDelegationAnswer(value: unknown): DelegationAnswer {
  if (value === DELEGATE_YES_LABEL) return "delegate";
  if (value === DELEGATE_NO_LABEL) return "keep";
  return "other";
}

/**
 * Whether any question looks like a Document Workflow approval, including
 * paraphrases that bypass the CLI. Shared by the guard and the recorder so
 * both draw the same line. Total: any input, including hostile getters,
 * yields a boolean.
 */
export function isApprovalLikeQuestion(questions: unknown): boolean {
  try {
    if (!Array.isArray(questions)) return false;
    return questions.some((q: unknown) => {
      if (typeof q !== "object" || q === null) return false;
      const { question, options } = q as {
        question?: unknown;
        options?: unknown;
      };
      const text = typeof question === "string" ? question : "";
      if (text.startsWith(APPROVAL_QUESTION_PREFIX)) return true;
      if (!Array.isArray(options)) return false;
      const labels = options.map((o: unknown) =>
        typeof o === "object" && o !== null
          ? (o as { label?: unknown }).label
          : undefined,
      );
      if (labels.includes(DECLINE_LABEL)) return true;
      return (
        text.includes("承認") &&
        labels.some((l) => typeof l === "string" && WORKFLOW_DOC_NAME.test(l))
      );
    });
  } catch {
    return false;
  }
}

export type ApprovalAnswer =
  | { kind: "approve"; docs: string[] }
  | { kind: "decline" }
  | { kind: "freeText"; text: string }
  | { kind: "invalid"; reason: "decline-mixed" };

/**
 * A multiSelect answer as the client sends it: one string joined with ", ",
 * or an array with one element per selection. Claude Code 2.1.288-2.1.289
 * sends both, even within one session.
 */
export type AnswerValue = string | readonly string[];

export function isAnswerValue(value: unknown): value is AnswerValue {
  if (typeof value === "string") return true;
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((element) => typeof element === "string")
  );
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/** The type of an answer value for a diagnosis. The content is user input and stays out. */
export function describeAnswerShape(value: unknown): string {
  if (!Array.isArray(value)) return typeName(value);
  if (value.length === 0) return "array[0]";
  const elementTypes = [...new Set(value.map(typeName))].sort();
  return `array[${value.length}] of ${elementTypes.join("+")}`;
}

/**
 * An array is kept element by element: joining it first would let one
 * element that contains ", " (typed into Other) pass as several selections.
 * An empty array is no selection and never an approval.
 */
export function matchApprovalAnswer(
  expected: readonly ApprovalQuestion[],
  answerValue: AnswerValue,
): ApprovalAnswer {
  const labels = new Set(expected[0]?.options.map((o) => o.label) ?? []);
  const parts =
    typeof answerValue === "string" ? answerValue.split(", ") : answerValue;
  if (parts.length === 0 || !parts.every((p) => labels.has(p))) {
    return { kind: "freeText", text: parts.join(", ") };
  }
  const unique = [...new Set(parts)];
  const declined = unique.includes(DECLINE_LABEL);
  if (declined) {
    return unique.length === 1
      ? { kind: "decline" }
      : { kind: "invalid", reason: "decline-mixed" };
  }
  return { kind: "approve", docs: unique };
}

/** Structural equality where object key order is irrelevant and array order is not. */
export function deepEqualIgnoringKeyOrder(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (a === null || b === null) return false;
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  if (aIsArray) {
    const bArr = b as unknown[];
    return (
      a.length === bArr.length &&
      a.every((v, i) => deepEqualIgnoringKeyOrder(v, bArr[i]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  if (aKeys.length !== Object.keys(bObj).length) return false;
  return aKeys.every(
    (k) =>
      Object.hasOwn(bObj, k) && deepEqualIgnoringKeyOrder(aObj[k], bObj[k]),
  );
}
