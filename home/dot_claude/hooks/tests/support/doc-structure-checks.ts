// Shared by unit/doc-structure.test.ts and heavy/doc-structure.test.ts.
// Pure checks (path + text -> violations) only: reading tracked files and
// `git ls-files` stay in the heavy file.
import { posix } from "node:path";

// ---------------------------------------------------------------------------
// Pure checks
// ---------------------------------------------------------------------------

export const ALLOWED_HEADINGS: readonly string[] = [
  "Status",
  "Context",
  "Decision",
  "却下した代替案",
  "Consequences",
  "Amendments",
  "References",
];
export const REQUIRED_HEADINGS: readonly string[] = [
  "Status",
  "Context",
  "Decision",
];

export const FENCE_LINE = /^\s*(```|~~~)/;

/** Lines outside code fences, with their 1-based line numbers. */
export function linesOutsideFences(
  text: string,
): ReadonlyArray<{ line: string; lineNumber: number }> {
  const result: Array<{ line: string; lineNumber: number }> = [];
  let inFence = false;
  text.split("\n").forEach((line, index) => {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      return;
    }
    if (!inFence) result.push({ line, lineNumber: index + 1 });
  });
  return result;
}

/** (a) Headings must match the allowed set exactly (no prefix or case match). */
export function checkAdrHeadings(text: string): string[] {
  const violations: string[] = [];
  const found = new Set<string>();
  for (const { line, lineNumber } of linesOutsideFences(text)) {
    const match = /^## (.*?)\s*$/.exec(line);
    if (!match) continue;
    const heading = match[1] ?? "";
    found.add(heading);
    if (!ALLOWED_HEADINGS.includes(heading)) {
      violations.push(`line ${lineNumber}: heading not allowed: ## ${heading}`);
    }
  }
  for (const required of REQUIRED_HEADINGS) {
    if (!found.has(required))
      violations.push(`missing heading: ## ${required}`);
  }
  return violations;
}

/** (b) `.tmp/sessions/` is a session scratch path, GC'd after 7 days. */
export function checkSessionPaths(text: string): string[] {
  const violations: string[] = [];
  text.split("\n").forEach((line, index) => {
    if (line.includes(".tmp/sessions/")) {
      violations.push(`line ${index + 1}: references .tmp/sessions/`);
    }
  });
  return violations;
}

// Built from parts so this file never contains an ADR file name followed by a
// line number, which check (c) would flag in this very file.
export const LINE_SUFFIX = "(?::|#L)[0-9]+";
export const ADR_FILE_LINE_REF = new RegExp(
  `[0-9]{4}-[a-z0-9-]+\\.md${LINE_SUFFIX}`,
  "g",
);
export const SOURCE_LINE_REF = new RegExp(
  `\\.(?:ts|mjs|js|sh|tmpl|toml|yaml|yml)${LINE_SUFFIX}`,
  "g",
);

export function checkPattern(
  text: string,
  pattern: RegExp,
  label: string,
): string[] {
  const violations: string[] = [];
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(pattern)) {
      violations.push(`line ${index + 1}: ${label}: ${match[0]}`);
    }
  });
  return violations;
}

/** (c) Line-number reference to an ADR file. Applies to every tracked text file. */
export function checkAdrLineRefs(text: string): string[] {
  return checkPattern(text, ADR_FILE_LINE_REF, "ADR line reference");
}

/** (e) Line-number reference to a source file. Applies to ADRs. */
export function checkSourceLineRefs(text: string): string[] {
  return checkPattern(text, SOURCE_LINE_REF, "source line reference");
}

// (d) Path existence.
//
// Targets: docs/decisions/*.md (with an exception list), the .md files under
// docs/ other than ADRs and docs/plans/, root CONTEXT.md, and tracked
// *README*.md. docs/plans/ is excluded because plans name files that do not
// exist yet.
//
// Tokens: text in backticks outside code fences that starts with one of
// PATH_PREFIXES. Tokens containing `* ? < > { } …` or whitespace are skipped:
// they are globs, placeholders, elisions or commands, not one concrete path.
// Everything from the first `#` or `:` on is dropped (anchors, line numbers).
//
// Resolution: a path counts as present when the tracked set has it as a file,
// or as a directory (trailing `/` or any tracked path under it). It is tried
// relative to the repo root and relative to the directory of the doc that
// wrote it, because a README writes paths relative to its own package or
// directory (`tests/foo/run.sh` inside `tests/README.md`'s neighbour).
export const PATH_PREFIXES: readonly string[] = [
  "docs/",
  "home/",
  ".skills/",
  "mods/",
  "scripts/",
  "tests/",
];
export const SKIP_CHARS = /[*?<>{}…]/;

export function isPathCheckTarget(path: string): boolean {
  if (!path.endsWith(".md")) return false;
  if (path.startsWith("docs/decisions/")) return true;
  if (path.startsWith("docs/plans/")) return false;
  if (path === "CONTEXT.md") return true;
  if (/(^|\/)[^/]*README[^/]*\.md$/.test(path)) return true;
  return path.startsWith("docs/");
}

export function extractBacktickTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const { line } of linesOutsideFences(text)) {
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      tokens.push((match[1] ?? "").trim());
    }
  }
  return tokens;
}

export type PathExists = (candidate: string) => boolean;

export function createPathExists(tracked: readonly string[]): PathExists {
  const trackedSet = new Set(tracked);
  return (candidate) => {
    const normalized = posix.normalize(candidate);
    if (normalized.endsWith("/")) {
      return tracked.some((path) => path.startsWith(normalized));
    }
    if (trackedSet.has(normalized)) return true;
    const asDirectory = `${normalized}/`;
    return tracked.some((path) => path.startsWith(asDirectory));
  };
}

/** (d) Backtick paths in `docPath`'s text that resolve to nothing. */
export function checkMissingPaths(
  docPath: string,
  text: string,
  exists: PathExists,
): string[] {
  const violations: string[] = [];
  const docDir = posix.dirname(docPath);
  for (const raw of extractBacktickTokens(text)) {
    if (!PATH_PREFIXES.some((prefix) => raw.startsWith(prefix))) continue;
    if (SKIP_CHARS.test(raw) || /\s/.test(raw)) continue;
    const token = raw.replace(/[#:].*$/, "");
    if (!token) continue;
    if (exists(token) || exists(posix.join(docDir, token))) continue;
    violations.push(`missing path: ${raw}`);
  }
  return violations;
}

/**
 * Compares the files that violate a check with its exception set. A file in the
 * set that no longer violates, or that does not exist, is a problem: the set
 * must shrink as ADRs are fixed.
 */
export function checkExceptionSet(
  exceptions: ReadonlySet<string>,
  violatingFiles: ReadonlySet<string>,
  existingFiles: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  for (const file of [...violatingFiles].sort()) {
    if (!exceptions.has(file)) problems.push(`unexpected violation: ${file}`);
  }
  for (const file of [...exceptions].sort()) {
    if (!existingFiles.has(file)) {
      problems.push(`exception names a file that does not exist: ${file}`);
    } else if (!violatingFiles.has(file)) {
      problems.push(`exception no longer violates, remove it: ${file}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// ADR structure checks for ADRs numbered at or above the threshold
// (rules: .skills/adr-session/references/adr-authoring.md; enforcement table:
// .skills/document-workflow-reference/references/record-migration.md)
//
// Every violation string starts with the ID of the rule it enforces. Checks
// that are keyed (f, l) end with ` key=<key>`; use `violationKey` to read it.
// ---------------------------------------------------------------------------

/** D-9: upper bound of the summary paragraph, in code points. */
export const ADR_SUMMARY_MAX_CHARS = 240;
/** D-9: upper bound of the summary paragraph, in sentences. */
export const ADR_SUMMARY_MAX_SENTENCES = 3;
/** D-10: upper bound of the body (H1 up to `## References`), in lines. */
export const ADR_BODY_MAX_LINES = 120;
/** D-11: upper bound of one Amendments entry, in non-blank lines below its heading. */
export const ADR_AMENDMENT_MAX_LINES = 5;

const ADR_FILE_NAME = /^(\d{4})-.*\.md$/;
const NO_AMENDMENT_HEADING = "(見出し無し)";

/** The four-digit number of an ADR file name, or undefined. */
export function adrNumberOf(fileName: string): number | undefined {
  const match = ADR_FILE_NAME.exec(fileName);
  return match ? Number(match[1]) : undefined;
}

/** True when the ADR number is at or above `threshold`. */
export function isNewFormatTarget(
  fileName: string,
  threshold: number,
): boolean {
  const number = adrNumberOf(fileName);
  return number !== undefined && number >= threshold;
}

/** The key of a violation produced by a keyed check (f, l). */
export function violationKey(violation: string): string {
  const index = violation.indexOf(" key=");
  return index < 0 ? violation : violation.slice(index + " key=".length);
}

/** Non-fenced lines of the `## <heading>` section (up to the next `## `). */
function sectionLines(text: string, heading: string): string[] | undefined {
  let inSection = false;
  let found = false;
  const lines: string[] = [];
  for (const { line } of linesOutsideFences(text)) {
    const match = /^## (.*?)\s*$/.exec(line);
    if (match) {
      inSection = match[1] === heading;
      if (inSection) found = true;
      continue;
    }
    if (inSection) lines.push(line);
  }
  return found ? lines : undefined;
}

/** (f) ADR-R2: two or more files share one number. */
export function checkDuplicateNumbers(fileNames: readonly string[]): string[] {
  const byNumber = new Map<string, string[]>();
  for (const name of fileNames) {
    const match = ADR_FILE_NAME.exec(name);
    if (!match) continue;
    const number = match[1] ?? "";
    byNumber.set(number, [...(byNumber.get(number) ?? []), name]);
  }
  const violations: string[] = [];
  for (const [number, names] of [...byNumber].sort()) {
    if (names.length < 2) continue;
    violations.push(
      `ADR-R2: number ${number} is used by ${names.length} files key=${[...names].sort().join(",")}`,
    );
  }
  return violations;
}

const STATUS_LINE =
  /^(?:(?:accepted|proposed|rejected) |superseded by ADR-\d{4} )\(\d{4}-\d{2}-\d{2}\)$/;

/** (g) D-3: the first non-blank line of Status has the fixed form. */
export function checkStatusLine(text: string): string[] {
  const lines = sectionLines(text, "Status");
  if (lines === undefined) return ["D-3: missing ## Status"];
  const first = lines.find((line) => line.trim() !== "");
  if (first === undefined) return ["D-3: Status has no line"];
  return STATUS_LINE.test(first)
    ? []
    : [`D-3: first line of Status is not in the fixed form: ${first}`];
}

const BLOCK_START =
  /^(?:#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|\s*>|\s*\||\s*<|\s*(?:```|~~~))/;

/** Number of sentences: runs of `。！？!?` outside inline code, plus a trailing one. */
function countSentences(paragraph: string): number {
  const stripped = paragraph.replace(/`[^`]*`/g, "");
  const terminators = stripped.match(/[。！？!?]+/g)?.length ?? 0;
  if (terminators === 0) return 1;
  const tail = stripped.replace(/^.*[。！？!?]/s, "").trim();
  return terminators + (tail.length > 0 ? 1 : 0);
}

/** (h) ADR-S1 / D-9: the first block after H1 is a short paragraph. */
export function checkSummaryParagraph(text: string): string[] {
  const lines = text.split("\n");
  let inFence = false;
  let h1 = -1;
  for (const [index, line] of lines.entries()) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && line.startsWith("# ")) {
      h1 = index;
      break;
    }
  }
  if (h1 < 0) return ["ADR-S1: missing H1"];
  let start = h1 + 1;
  while (start < lines.length && (lines[start] ?? "").trim() === "") start++;
  const firstLine = lines[start];
  if (firstLine === undefined) {
    return ["ADR-S1: no summary paragraph after H1"];
  }
  if (BLOCK_START.test(firstLine)) {
    return [`ADR-S1: first block after H1 is not a paragraph: ${firstLine}`];
  }
  const paragraph: string[] = [];
  for (let index = start; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line.trim() === "" || BLOCK_START.test(line)) break;
    paragraph.push(line);
  }
  const joined = paragraph.join("");
  const violations: string[] = [];
  const chars = [...joined].length;
  if (chars > ADR_SUMMARY_MAX_CHARS) {
    violations.push(
      `D-9: summary paragraph is ${chars} chars, limit ${ADR_SUMMARY_MAX_CHARS}`,
    );
  }
  const sentences = countSentences(joined);
  if (sentences > ADR_SUMMARY_MAX_SENTENCES) {
    violations.push(
      `D-9: summary paragraph is ${sentences} sentences, limit ${ADR_SUMMARY_MAX_SENTENCES}`,
    );
  }
  return violations;
}

/** (i) D-10: lines from H1 up to `## References`. Blank and fenced lines count. */
export function checkBodyLength(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  let inFence = false;
  let start = 0;
  let end = lines.length;
  let foundH1 = false;
  for (const [index, line] of lines.entries()) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!foundH1 && line.startsWith("# ")) {
      foundH1 = true;
      start = index;
    } else if (/^## References\s*$/.test(line)) {
      end = index;
      break;
    }
  }
  const count = end - start;
  return count > ADR_BODY_MAX_LINES
    ? [`D-10: body is ${count} lines, limit ${ADR_BODY_MAX_LINES}`]
    : [];
}

/** (j) ADR-E7: Context has a `新規にした理由:` line naming earlier ADRs. */
export function checkNewReason(
  text: string,
  ownNumber: number,
  knownNumbers: ReadonlySet<number>,
): string[] {
  const lines = sectionLines(text, "Context") ?? [];
  const reason = lines.find((line) => line.startsWith("新規にした理由:"));
  if (reason === undefined) {
    return ["ADR-E7: Context has no line starting with 新規にした理由:"];
  }
  const numbers = [...reason.matchAll(/ADR-(\d{4})/g)].map((match) =>
    Number(match[1]),
  );
  if (numbers.length === 0) {
    return ["ADR-E7: 新規にした理由 names no ADR-NNNN"];
  }
  const violations: string[] = [];
  for (const number of numbers) {
    if (!knownNumbers.has(number)) {
      violations.push(`ADR-E7: 新規にした理由 names unknown ADR-${number}`);
    } else if (number >= ownNumber) {
      violations.push(
        `ADR-E7: 新規にした理由 names ADR-${number}, which is not earlier than this ADR`,
      );
    }
  }
  return violations;
}

/** (k) ADR-N1: Decision contains `### 決定しないこと`. */
export function checkUndecidedSection(text: string): string[] {
  const lines = sectionLines(text, "Decision") ?? [];
  return lines.some((line) => line.trimEnd() === "### 決定しないこと")
    ? []
    : ["ADR-N1: Decision has no ### 決定しないこと"];
}

/** (l) D-11: each Amendments entry (split at `###`) stays within the limit. */
export function checkAmendmentEntries(text: string): string[] {
  const lines = sectionLines(text, "Amendments") ?? [];
  const entries: Array<{ key: string; count: number }> = [];
  let current = { key: NO_AMENDMENT_HEADING, count: 0 };
  for (const line of lines) {
    const heading = /^### (.*?)\s*$/.exec(line);
    if (heading) {
      entries.push(current);
      current = {
        key: (heading[1] ?? "").replace(/\s+/g, " "),
        count: 0,
      };
    } else if (line.trim() !== "") {
      current.count++;
    }
  }
  entries.push(current);
  return entries
    .filter((entry) => entry.count > ADR_AMENDMENT_MAX_LINES)
    .map(
      (entry) =>
        `D-11: Amendments entry has ${entry.count} lines, limit ${ADR_AMENDMENT_MAX_LINES} key=${entry.key}`,
    );
}

/** (m) ADR-R3: `superseded by ADR-NNNN` in Status names an existing ADR. */
export function checkSupersededTargets(
  text: string,
  knownNumbers: ReadonlySet<number>,
): string[] {
  const violations: string[] = [];
  for (const line of sectionLines(text, "Status") ?? []) {
    for (const match of line.matchAll(/superseded by ADR-(\d{4})/g)) {
      if (!knownNumbers.has(Number(match[1]))) {
        violations.push(
          `ADR-R3: superseded by ADR-${match[1]}, which does not exist`,
        );
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Rule ID <-> enforcement table (record-migration.md)
// ---------------------------------------------------------------------------

/** Rule IDs listed as `- **ADR-X1**（MUST|SHOULD）` outside code fences. */
export function parseRuleIds(text: string): string[] {
  const ids: string[] = [];
  for (const { line } of linesOutsideFences(text)) {
    const match = /^- \*\*(ADR-[A-Z]\d+)\*\*（(?:MUST|SHOULD)）/.exec(line);
    if (match) ids.push(match[1] ?? "");
  }
  return ids;
}

export interface EnforcementRow {
  id: string;
  enforcement: string;
  /** The raw 検査 cell. */
  checksCell: string;
  /** Identifiers written in backticks in the 検査 cell. */
  checks: string[];
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** Rows of the `| 規則 ID | 執行 | 検査 |` table outside code fences. */
export function parseEnforcementTable(text: string): EnforcementRow[] {
  const rows: EnforcementRow[] = [];
  let state: "before" | "in" | "done" = "before";
  for (const { line } of linesOutsideFences(text)) {
    if (state === "done") break;
    const isRow = line.trim().startsWith("|");
    if (state === "before") {
      const cells = splitTableRow(line);
      if (
        isRow &&
        cells.length === 3 &&
        cells[0] === "規則 ID" &&
        cells[1] === "執行" &&
        cells[2] === "検査"
      ) {
        state = "in";
      }
      continue;
    }
    if (!isRow) {
      state = "done";
      continue;
    }
    const cells = splitTableRow(line);
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    const checksCell = cells[2] ?? "";
    rows.push({
      id: cells[0] ?? "",
      enforcement: cells[1] ?? "",
      checksCell,
      checks: [...checksCell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ""),
    });
  }
  return rows;
}

/**
 * Problems in the 執行 / 検査 columns. `deny` cells name exported check
 * functions, `警告` cells name judge question IDs, `レビュー` cells are empty,
 * and every question ID appears in some `警告` row.
 */
export function validateEnforcementRows(
  rows: readonly EnforcementRow[],
  exportedFunctions: readonly string[],
  questionIds: readonly string[],
): string[] {
  const problems: string[] = [];
  const listPattern = /^`[^`]+`(?:[、,]\s*`[^`]+`)*$/;
  const warned = new Set<string>();
  for (const row of rows) {
    if (row.enforcement === "deny" || row.enforcement === "警告") {
      if (!listPattern.test(row.checksCell)) {
        problems.push(`${row.id}: 検査 must list backticked names`);
      }
    }
    if (row.enforcement === "deny") {
      for (const name of row.checks) {
        if (!exportedFunctions.includes(name)) {
          problems.push(`${row.id}: ${name} is not an exported function`);
        }
      }
    } else if (row.enforcement === "警告") {
      for (const name of row.checks) {
        if (!questionIds.includes(name)) {
          problems.push(`${row.id}: ${name} is not a judge question ID`);
        }
        warned.add(name);
      }
    } else if (row.enforcement === "レビュー") {
      if (row.checksCell !== "") problems.push(`${row.id}: レビュー has 検査`);
    } else {
      problems.push(`${row.id}: unknown 執行 ${row.enforcement}`);
    }
  }
  for (const id of questionIds) {
    if (!warned.has(id)) problems.push(`question ID ${id} has no 警告 row`);
  }
  return problems;
}
