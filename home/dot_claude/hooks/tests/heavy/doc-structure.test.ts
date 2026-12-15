#!/usr/bin/env node --test

import { deepEqual, ok } from "node:assert";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import {
  checkAdrHeadings,
  checkSessionPaths,
  checkAdrLineRefs,
  checkSourceLineRefs,
  checkMissingPaths,
  createPathExists,
  isPathCheckTarget,
  checkExceptionSet,
  exceptionsAboveNumber,
  adrNumberOf,
  isNewFormatTarget,
  violationKey,
  linesOutsideFences,
  checkDuplicateNumbers,
  checkStatusLine,
  checkSummaryParagraph,
  checkBodyLength,
  checkUndecidedSection,
  checkAmendmentEntries,
  checkSupersededTargets,
  parseRuleIds,
  parseEnforcementTable,
  validateEnforcementRows,
} from "../support/doc-structure-checks.ts";
import { fileURLToPath } from "node:url";
import * as docStructureChecks from "../support/doc-structure-checks.ts";
// Import only: the judge is never run here (its main is guarded by import.meta.main).
// @ts-expect-error -- plain .mjs without type declarations
import { QUESTION_IDS } from "../../../../../scripts/adr-judge.mjs";

// Structural checks for the docs in this repo (spec K9):
//   (a) ADR headings are the fixed set, and Status / Context / Decision exist
//   (b) ADRs do not point into `.tmp/sessions/` (GC'd after 7 days)
//   (c) nothing points into an ADR by line number
//   (d) repo-relative paths written in backticks exist in the tracked tree
//   (e) ADRs do not point into source files by line number
//   (f)-(m) ADR structure (plan-2): duplicate numbers, Status line, summary
//       paragraph, body length, new-ADR reason, undecided section, amendment
//       entry length, superseded targets
//   rule IDs <-> the enforcement table in record-migration.md
//
// Each check is a pure function (path + text -> violations). Reading files and
// `git ls-files` stay at the edge so the checks can be unit-tested in memory.
//
// A line number goes stale at the next edit of the target. The checks therefore
// forbid it; the target is named by ID, section or symbol instead.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..", "..", "..");

// ---------------------------------------------------------------------------
// Repository-wide application
// ---------------------------------------------------------------------------

// Every ADR meets these checks, so the sets are empty. An entry is a known
// violation allowed until it is fixed; a listed file that no longer violates, or
// does not exist, fails the test so the sets only shrink. Names are file names
// under docs/decisions/.
const ADR_HEADING_EXCEPTIONS: ReadonlySet<string> = new Set<string>([]);
// 0099 names `.tmp/sessions/` in its Context as an observed tool behavior
// (`claude --restricted` refuses reads outside `--cwd`, this directory included),
// not as a pointer into a session. Rewording it would rewrite the ADR's
// background, which ADR-F3 forbids, so it stays listed.
const ADR_SESSION_PATH_EXCEPTIONS: ReadonlySet<string> = new Set<string>([
  "0099-document-workflow-casm-integration.md",
]);
// 0013 names `docs/adr-rule-mapping.md` in its Decision ("do not update ...");
// that mapping doc was later retired, and rewriting Decision is forbidden by ADR-F3.
const ADR_MISSING_PATH_EXCEPTIONS: ReadonlySet<string> = new Set<string>([
  "0013-workflow-dir-session-derivation.md",
]);
const ADR_SOURCE_LINE_REF_EXCEPTIONS: ReadonlySet<string> = new Set<string>([]);

// ADRs numbered at or above this follow the structure rules (f)-(m) that need a
// new-format ADR. Older ADRs are only subject to the checks that hold for them.
const NEW_FORMAT_THRESHOLD = 68;

// (f): keys are `violationKey` of checkDuplicateNumbers (the file names sharing
// a number, comma-joined). Known duplicates from parallel work; the set only
// shrinks. A third file with the same number changes the key and fails.
const ADR_DUPLICATE_NUMBER_EXCEPTIONS: ReadonlySet<string> = new Set([
  "0018-agent-vm-orbstack.md,0018-workflow-gate-no-in-project-scratch-exemption.md",
  "0032-agent-learnings-store.md,0032-plan-granularity-proportional-verification.md",
  "0046-delivery-policy-ledger.md,0046-skill-requires-gate.md",
  "0050-formal-check-skill.md,0050-word-lists-in-japanese-check.md",
  "0055-delegation-ledger.md,0055-retire-insight-digest.md",
  "0061-delegation-exposure.md,0061-jit-delivery-for-moved-rules.md",
]);

// (l): keys are `<file name>#<violationKey>`. An entry already over the limit
// is allowed until it is shortened; an entry that grows further is not
// detected (known limit).
const ADR_AMENDMENT_LENGTH_EXCEPTIONS: ReadonlySet<string> = new Set([
  "0020-boundary-deny-rephrase.md#F3b: データとしてだけ使う heredoc の本文を判定から外す（2026-10-02）",
  "0020-boundary-deny-rephrase.md#綴りの deny に何に当たったかを出し、案内を分ける（2026-10-06）",
  "0020-boundary-deny-rephrase.md#deny-node-modules は ask を返さない（2026-10-10）",
  "0020-boundary-deny-rephrase.md#自動承認の hook を止めて auto mode を観察する（2026-10-10）",
  "0020-boundary-deny-rephrase.md#deny して別の方法に誘導する候補は足さない（2026-10-10）",
  "0023-workflow-identity.md#改訂（2026-10-03）: 予約したプロンプトの承認（課題 J）",
  "0023-workflow-identity.md#改訂（2026-10-03）: AskUserQuestion による承認の経路",
  "0023-workflow-identity.md#改訂（2026-10-23）: 承認の質問に作業の識別と文書の題を載せる",
  "0033-claude-worktrees-under-git-dir.md#2026-10-31: hook の経路でも依存を準備する",
  "0039-actions-lint-jactionlint.md#2026-10-21: install-chezmoi の `unverified-download` を直した",
  "0041-usage-line-mod.md#(見出し無し)",
  "0046-delivery-policy-ledger.md#2026-10-25: Bot が付けた commit status を必須の context として数える",
  "0046-delivery-policy-ledger.md#2026-10-29: merge は背景の 1 回の呼び出しで check の完了まで待つ",
  "0046-delivery-policy-ledger.md#2026-10-31: 保護パスの PR は CI の後に権限プロンプトで merge する",
  "0046-delivery-policy-ledger.md#2026-11-01: 範囲に `push` と `direct` を足し、PR なしの着地は `land` が判定する",
  "0048-japanese-check-keep-markers.md#2026-10-25: dotfiles の注記を shiori の台帳で追い、CI で台帳と比べる",
  "0056-codex-delegation-destinations.md#Sarashina を委譲先に加える (2026-10-29)",
]);

// (i) D-10 and (k) ADR-N1 are write-time rules: fixing them later would add to
// Decision or cut the body, which ADR-F3 forbids. A new ADR must meet them and
// is never listed here; only ADRs numbered at or below
// WRITE_TIME_EXCEPTION_MAX_NUMBER that were found violating after they were
// written may be. The sets are exact: an entry that stops violating fails.
const WRITE_TIME_EXCEPTION_MAX_NUMBER = 94;
const ADR_BODY_LENGTH_EXCEPTIONS: ReadonlySet<string> = new Set([
  "0078-triage-routes-details-to-implementation.md",
  "0083-ssh-route.md",
]);
const ADR_UNDECIDED_EXCEPTIONS: ReadonlySet<string> = new Set([
  "0084-agent-learnings-expiry.md",
  "0086-agent-collection-inbox-listing.md",
  "0093-reviewer-evidence-per-document.md",
]);

function listTrackedFiles(): string[] {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return output.split("\0").filter((path) => path.length > 0);
}

/**
 * Text of a tracked regular file, or undefined when it is not readable text:
 * symlinks (tracked ones point at directories), files deleted in the working
 * tree, and binary files (NUL byte).
 */
function readTrackedText(path: string): string | undefined {
  const fullPath = join(repoRoot, path);
  let stat;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  const buffer = readFileSync(fullPath);
  if (buffer.includes(0)) return undefined;
  return buffer.toString("utf-8");
}

const tracked = listTrackedFiles();
const adrPaths = tracked.filter(
  (path) =>
    /^docs\/decisions\/[^/]+\.md$/.test(path) && !path.endsWith("/README.md"),
);
const adrNames = new Set(adrPaths.map((path) => posix.basename(path)));

function adrFilesViolating(
  check: (path: string, text: string) => string[],
): Set<string> {
  const files = new Set<string>();
  for (const path of adrPaths) {
    const text = readTrackedText(path);
    if (text === undefined) continue;
    if (check(path, text).length > 0) files.add(posix.basename(path));
  }
  return files;
}

function assertAdrExceptions(
  exceptions: ReadonlySet<string>,
  check: (path: string, text: string) => string[],
): void {
  ok(adrPaths.length > 0, "expected to find ADRs");
  const problems = checkExceptionSet(
    exceptions,
    adrFilesViolating(check),
    adrNames,
  );
  deepEqual(problems, []);
}

test("(a) ADR headings are the fixed set (exceptions must shrink)", () => {
  assertAdrExceptions(ADR_HEADING_EXCEPTIONS, (_path, text) =>
    checkAdrHeadings(text),
  );
});

test("(b) ADRs do not reference .tmp/sessions/ (exceptions must shrink)", () => {
  assertAdrExceptions(ADR_SESSION_PATH_EXCEPTIONS, (_path, text) =>
    checkSessionPaths(text),
  );
});

test("(c) no tracked text file references an ADR by line number", () => {
  const hits: string[] = [];
  for (const path of tracked) {
    const text = readTrackedText(path);
    if (text === undefined) continue;
    for (const violation of checkAdrLineRefs(text)) {
      hits.push(`${path}: ${violation}`);
    }
  }
  deepEqual(hits, []);
});

test("(d) ADRs reference existing paths (exceptions must shrink)", () => {
  const exists = createPathExists(tracked);
  assertAdrExceptions(ADR_MISSING_PATH_EXCEPTIONS, (path, text) =>
    checkMissingPaths(path, text, exists),
  );
});

test("(d) docs other than ADRs reference only existing paths (no exceptions)", () => {
  const exists = createPathExists(tracked);
  const hits: string[] = [];
  for (const path of tracked) {
    if (!isPathCheckTarget(path) || path.startsWith("docs/decisions/"))
      continue;
    const text = readTrackedText(path);
    if (text === undefined) continue;
    for (const violation of checkMissingPaths(path, text, exists)) {
      hits.push(`${path}: ${violation}`);
    }
  }
  deepEqual(hits, []);
});

test("(e) ADRs do not reference source files by line number (exceptions must shrink)", () => {
  assertAdrExceptions(ADR_SOURCE_LINE_REF_EXCEPTIONS, (_path, text) =>
    checkSourceLineRefs(text),
  );
});

// ---------------------------------------------------------------------------
// ADR structure (plan-2 T2): (f)(l)(m) on every ADR, (g)(h)(i)(k) on ADRs
// numbered at or above NEW_FORMAT_THRESHOLD
// ---------------------------------------------------------------------------

const adrNumbers: ReadonlySet<number> = new Set(
  [...adrNames].flatMap((name) => {
    const number = adrNumberOf(name);
    return number === undefined ? [] : [number];
  }),
);

function readAdrTexts(): Array<{ name: string; text: string }> {
  const texts: Array<{ name: string; text: string }> = [];
  for (const path of adrPaths) {
    const text = readTrackedText(path);
    if (text !== undefined) texts.push({ name: posix.basename(path), text });
  }
  return texts;
}

function assertNewFormat(
  check: (text: string, number: number) => string[],
): void {
  const hits: string[] = [];
  for (const { name, text } of readAdrTexts()) {
    const number = adrNumberOf(name);
    if (number === undefined || !isNewFormatTarget(name, NEW_FORMAT_THRESHOLD))
      continue;
    for (const violation of check(text, number)) {
      hits.push(`${name}: ${violation}`);
    }
  }
  deepEqual(hits, []);
}

test("(f) ADR numbers are not shared (exceptions must shrink)", () => {
  ok(adrNames.size > 0, "expected to find ADRs");
  const violating = new Set(
    checkDuplicateNumbers([...adrNames]).map(violationKey),
  );
  deepEqual(
    checkExceptionSet(
      ADR_DUPLICATE_NUMBER_EXCEPTIONS,
      violating,
      new Set([...violating, ...ADR_DUPLICATE_NUMBER_EXCEPTIONS]),
    ),
    [],
  );
});

test("(g) Status first line has the fixed form (new ADRs)", () => {
  assertNewFormat((text) => checkStatusLine(text));
});

test("(h) the summary paragraph follows H1 within its limits (new ADRs)", () => {
  assertNewFormat((text) => checkSummaryParagraph(text));
});

function assertWriteTimeExceptions(
  exceptions: ReadonlySet<string>,
  check: (text: string) => string[],
): void {
  deepEqual(
    exceptionsAboveNumber(exceptions, WRITE_TIME_EXCEPTION_MAX_NUMBER),
    [],
  );
  const violating = new Set<string>();
  for (const { name, text } of readAdrTexts()) {
    if (!isNewFormatTarget(name, NEW_FORMAT_THRESHOLD)) continue;
    if (check(text).length > 0) violating.add(name);
  }
  deepEqual(checkExceptionSet(exceptions, violating, adrNames), []);
}

test("(i) the body stays within its line limit (new ADRs, write-time exceptions)", () => {
  assertWriteTimeExceptions(ADR_BODY_LENGTH_EXCEPTIONS, checkBodyLength);
});

test("(k) Decision has the undecided section (new ADRs, write-time exceptions)", () => {
  assertWriteTimeExceptions(ADR_UNDECIDED_EXCEPTIONS, checkUndecidedSection);
});

test("(l) Amendments entries stay within their line limit (exceptions must shrink)", () => {
  ok(adrPaths.length > 0, "expected to find ADRs");
  const violating = new Set<string>();
  for (const { name, text } of readAdrTexts()) {
    for (const violation of checkAmendmentEntries(text)) {
      violating.add(`${name}#${violationKey(violation)}`);
    }
  }
  const existing = new Set(violating);
  for (const entry of ADR_AMENDMENT_LENGTH_EXCEPTIONS) {
    if (adrNames.has(entry.split("#")[0] ?? "")) existing.add(entry);
  }
  deepEqual(
    checkExceptionSet(ADR_AMENDMENT_LENGTH_EXCEPTIONS, violating, existing),
    [],
  );
});

test("(m) superseded-by targets exist (no exceptions)", () => {
  const hits: string[] = [];
  for (const { name, text } of readAdrTexts()) {
    for (const violation of checkSupersededTargets(text, adrNumbers)) {
      hits.push(`${name}: ${violation}`);
    }
  }
  deepEqual(hits, []);
});

// ---------------------------------------------------------------------------
// Rule IDs <-> enforcement table (plan-2 T4)
// ---------------------------------------------------------------------------

const AUTHORING_PATH = ".skills/adr-session/references/adr-authoring.md";
const MIGRATION_PATH =
  ".skills/document-workflow-reference/references/record-migration.md";

// `check*` exports that are helpers, not one rule's check.
const NON_RULE_HELPERS: readonly string[] = [
  "checkPattern",
  "checkExceptionSet",
];

function readRepoFile(path: string): string {
  return readFileSync(join(repoRoot, path), "utf-8");
}

function findDuplicates(values: readonly string[]): string[] {
  return values.filter((value, index) => values.indexOf(value) !== index);
}

const exportedNames = Object.keys(docStructureChecks);
const exportedFunctions = exportedNames.filter(
  (name) =>
    typeof (docStructureChecks as Record<string, unknown>)[name] === "function",
);
const checkFunctions = exportedFunctions.filter((name) =>
  name.startsWith("check"),
);

test("rule IDs: the canonical file and the enforcement table list the same rules", () => {
  const canonicalIds = parseRuleIds(readRepoFile(AUTHORING_PATH));
  const rows = parseEnforcementTable(readRepoFile(MIGRATION_PATH));
  const tableIds = rows.map((row) => row.id);
  ok(canonicalIds.length > 0, "expected rule IDs in the canonical file");
  ok(tableIds.length > 0, "expected rows in the enforcement table");
  deepEqual(findDuplicates(canonicalIds), []);
  deepEqual(findDuplicates(tableIds), []);
  const expected = new Set([
    ...canonicalIds,
    ...tableIds.filter((id) => /^D-\d+$/.test(id)),
  ]);
  deepEqual([...new Set(tableIds)].sort(), [...expected].sort());
});

test("rule IDs: enforcement is deny, 警告 or レビュー, and the 検査 cells match", () => {
  const rows = parseEnforcementTable(readRepoFile(MIGRATION_PATH));
  deepEqual(
    validateEnforcementRows(rows, exportedFunctions, QUESTION_IDS as string[]),
    [],
  );
});

test("rule IDs: every exported check is in the table or a listed helper", () => {
  for (const name of NON_RULE_HELPERS) {
    ok(checkFunctions.includes(name), `helper is not an export: ${name}`);
  }
  const referenced = new Set(
    parseEnforcementTable(readRepoFile(MIGRATION_PATH)).flatMap(
      (row) => row.checks,
    ),
  );
  const orphans = checkFunctions.filter(
    (name) => !NON_RULE_HELPERS.includes(name) && !referenced.has(name),
  );
  deepEqual(orphans, []);
});

test("rule IDs: constants named in record-migration are exported", () => {
  const names = new Set<string>();
  for (const { line } of linesOutsideFences(readRepoFile(MIGRATION_PATH))) {
    for (const match of line.matchAll(/`(ADR_[A-Z_]+)`/g)) {
      names.add(match[1] ?? "");
    }
  }
  ok(names.size > 0, "expected constant names in record-migration");
  deepEqual(
    [...names].filter((name) => !exportedNames.includes(name)),
    [],
  );
});
