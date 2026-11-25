#!/usr/bin/env node --test

import { deepEqual, equal, ok } from "node:assert";
import { test } from "node:test";
import {
  checkAdrHeadings,
  checkSessionPaths,
  checkAdrLineRefs,
  checkSourceLineRefs,
  isPathCheckTarget,
  createPathExists,
  checkMissingPaths,
  checkExceptionSet,
  exceptionsAboveNumber,
  isNewFormatTarget,
  violationKey,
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
  ADR_SUMMARY_MAX_CHARS,
  ADR_SUMMARY_MAX_SENTENCES,
  ADR_BODY_MAX_LINES,
  ADR_AMENDMENT_MAX_LINES,
} from "../support/doc-structure-checks.ts";

// Structural checks for the docs in this repo (spec K9):
//   (a) ADR headings are the fixed set, and Status / Context / Decision exist
//   (b) ADRs do not point into `.tmp/sessions/` (GC'd after 7 days)
//   (c) nothing points into an ADR by line number
//   (d) repo-relative paths written in backticks exist in the tracked tree
//   (e) ADRs do not point into source files by line number
//
// Each check is a pure function (path + text -> violations). Reading files and
// `git ls-files` stay at the edge so the checks can be unit-tested in memory.
//
// A line number goes stale at the next edit of the target. The checks therefore
// forbid it; the target is named by ID, section or symbol instead.

// ---------------------------------------------------------------------------
// Unit tests (in-memory inputs)
// ---------------------------------------------------------------------------

test("(a) Status, Context and Decision only: no violation", () => {
  deepEqual(checkAdrHeadings("## Status\n\n## Context\n\n## Decision\n"), []);
});

test("(a) missing Status is reported", () => {
  const violations = checkAdrHeadings("## Context\n\n## Decision\n");
  deepEqual(violations, ["missing heading: ## Status"]);
});

test("(a) a heading inside a code fence is ignored", () => {
  const text = [
    "## Status",
    "## Context",
    "## Decision",
    "```md",
    "## Foo",
    "```",
    "~~~",
    "## Bar",
    "~~~",
  ].join("\n");
  deepEqual(checkAdrHeadings(text), []);
});

test("(a) a heading that is not an exact match is a violation", () => {
  const violations = checkAdrHeadings(
    "## Status\n## Context\n## Decision\n## Rejected alternatives\n",
  );
  equal(violations.length, 1);
  ok(violations[0]?.includes("## Rejected alternatives"));
});

test("(a) the other allowed headings are accepted; ### is not a heading here", () => {
  const text = [
    "## Status",
    "## Context",
    "## Decision",
    "## 却下した代替案",
    "## Consequences",
    "## Amendments",
    "## References",
    "### Anything",
  ].join("\n");
  deepEqual(checkAdrHeadings(text), []);
});

test("(b) .tmp/sessions/ is reported with its line", () => {
  deepEqual(checkSessionPaths("a\nsee .tmp/sessions/abcd1234/spec.md\n"), [
    "line 2: references .tmp/sessions/",
  ]);
  deepEqual(checkSessionPaths("see .tmp/docs/CONTEXT.md\n"), []);
});

test("(b) a placeholder name describes the shape and is not a reference", () => {
  deepEqual(checkSessionPaths("`.tmp/sessions/<id>/spec.md`\n"), []);
  deepEqual(
    checkSessionPaths("`<worktree>/.tmp/sessions/<id>` の wfDir\n"),
    [],
  );
  deepEqual(checkSessionPaths("see .tmp/sessions/<id>\n"), []);
});

test("(b) the directory itself and a glued placeholder are still references", () => {
  deepEqual(checkSessionPaths("`.tmp/sessions/` 配下\n"), [
    "line 1: references .tmp/sessions/",
  ]);
  deepEqual(checkSessionPaths("`.tmp/sessions/<id>suffix/spec.md`\n"), [
    "line 1: references .tmp/sessions/",
  ]);
});

test("(b) a line with a placeholder and a concrete path is one violation", () => {
  deepEqual(
    checkSessionPaths("`.tmp/sessions/<id>` と `.tmp/sessions/abc/x.md`\n"),
    ["line 1: references .tmp/sessions/"],
  );
});

test("(c) an ADR file name followed by a line suffix is a violation", () => {
  const adr = "0029-workflow-records-move-into-adr.md";
  equal(checkAdrLineRefs(`see ${adr}${"#L"}12`).length, 1);
  equal(checkAdrLineRefs(`see ${adr}${":"}12-14`).length, 1);
  deepEqual(checkAdrLineRefs(`see ${adr} and ${adr}#section`), []);
  deepEqual(checkAdrLineRefs("see foo.md:12"), []);
});

test("(e) source file line references are violations; markdown ones are not", () => {
  const violations = checkSourceLineRefs(
    "a foo.ts:12 and bar.yml#L3 and foo.md:12",
  );
  equal(violations.length, 2);
  deepEqual(checkSourceLineRefs("run foo.ts or bar.yml"), []);
});

test("(d) only the missing concrete path is reported", () => {
  const exists = createPathExists(["docs/real.md", "tests/other/run.sh"]);
  const text = [
    "`docs/no-such.md`",
    "`docs/*.md`",
    "`tests/<name>/run.sh`",
    "`docs/real.md#anchor`",
    "`docs/ with space.md`",
    "```",
    "`docs/in-fence.md`",
    "```",
  ].join("\n");
  deepEqual(checkMissingPaths("README.md", text, exists), [
    "missing path: docs/no-such.md",
  ]);
});

test("(d) a path is also resolved relative to the doc's own directory", () => {
  const exists = createPathExists([
    "tests/pkg/scripts/run.sh",
    "docs/dir/x.md",
  ]);
  deepEqual(
    checkMissingPaths("tests/pkg/README.md", "`scripts/run.sh`", exists),
    [],
  );
  // Not under PATH_PREFIXES, so never checked.
  deepEqual(checkMissingPaths("README.md", "`lib/none.ts`", exists), []);
  // A directory counts, with or without a trailing slash.
  deepEqual(
    checkMissingPaths("README.md", "`docs/dir/` `docs/dir`", exists),
    [],
  );
});

test("(d) target selection", () => {
  ok(isPathCheckTarget("docs/decisions/0001-x.md"));
  ok(isPathCheckTarget("docs/guide.md"));
  ok(isPathCheckTarget("CONTEXT.md"));
  ok(isPathCheckTarget("home/dot_claude/hooks/README.md"));
  ok(!isPathCheckTarget("docs/plans/x.md"));
  ok(!isPathCheckTarget("home/dot_claude/rules/workflow.md"));
  ok(!isPathCheckTarget("docs/data.json"));
});

test("exception set: an entry that no longer violates is reported", () => {
  const problems = checkExceptionSet(
    new Set(["a.md", "b.md"]),
    new Set(["a.md"]),
    new Set(["a.md", "b.md"]),
  );
  deepEqual(problems, ["exception no longer violates, remove it: b.md"]);
});

test("exception set: an entry naming a missing file is reported", () => {
  const problems = checkExceptionSet(
    new Set(["gone.md"]),
    new Set(),
    new Set(["a.md"]),
  );
  deepEqual(problems, ["exception names a file that does not exist: gone.md"]);
});

test("exception set: a violation outside the set is reported", () => {
  const problems = checkExceptionSet(
    new Set(),
    new Set(["new.md"]),
    new Set(["new.md"]),
  );
  deepEqual(problems, ["unexpected violation: new.md"]);
});

test("write-time exceptions: entries above the number cap are returned", () => {
  deepEqual(exceptionsAboveNumber(["0078-a.md", "0095-x.md"], 94), [
    "0095-x.md",
  ]);
  deepEqual(exceptionsAboveNumber(["0094-a.md"], 94), []);
});

test("write-time exceptions: an entry without an ADR number is returned", () => {
  deepEqual(exceptionsAboveNumber(["README.md"], 94), ["README.md"]);
});

// ---------------------------------------------------------------------------
// ADR structure checks (plan-2 T1)
// ---------------------------------------------------------------------------

const idsOf = (violations: string[]): string[] =>
  violations.map((violation) => violation.split(":")[0] ?? "");

test("threshold: 0067 is out, 0068 is in, non-ADR names are out", () => {
  equal(isNewFormatTarget("0067-a.md", 68), false);
  equal(isNewFormatTarget("0068-a.md", 68), true);
  equal(isNewFormatTarget("0068a-b.md", 68), false);
  equal(isNewFormatTarget("0068-a.txt", 68), false);
});

test("(f) two files with one number: one violation keyed by both names", () => {
  const violations = checkDuplicateNumbers(["0075-a.md", "0075-b.md"]);
  deepEqual(violations.map(violationKey), ["0075-a.md,0075-b.md"]);
  deepEqual(idsOf(violations), ["ADR-R2"]);
});

test("(f) a third file changes the key", () => {
  const violations = checkDuplicateNumbers([
    "0075-c.md",
    "0075-a.md",
    "0075-b.md",
  ]);
  deepEqual(violations.map(violationKey), ["0075-a.md,0075-b.md,0075-c.md"]);
});

test("(f) distinct numbers and non-ADR names: no violation", () => {
  deepEqual(
    checkDuplicateNumbers(["0075-a.md", "0076-a.md", "README.md", "x.md"]),
    [],
  );
});

test("(g) fixed Status forms pass", () => {
  deepEqual(checkStatusLine("## Status\n\naccepted (2026-11-03)\n"), []);
  deepEqual(checkStatusLine("## Status\nproposed (2026-11-03)\n"), []);
  deepEqual(checkStatusLine("## Status\nrejected (2026-11-03)\n"), []);
  deepEqual(
    checkStatusLine("## Status\n\nsuperseded by ADR-0070 (2026-11-03)\n"),
    [],
  );
});

test("(g) malformed Status lines are reported with D-3", () => {
  for (const status of [
    "accepted",
    "Accepted (2026-11-03)",
    "accepted (2026-11-03)。注記",
    "superseded by ADR-70 (2026-11-03)",
  ]) {
    deepEqual(
      idsOf(checkStatusLine(`## Status\n\n${status}\n`)),
      ["D-3"],
      status,
    );
  }
});

test("(g) missing Status and a Status inside a fence are reported", () => {
  deepEqual(idsOf(checkStatusLine("## Context\n")), ["D-3"]);
  deepEqual(
    idsOf(checkStatusLine("```\n## Status\naccepted (2026-11-03)\n```\n")),
    ["D-3"],
  );
});

const SUMMARY_EXAMPLE = [
  "# ADR-0099: 通知の再送は送信側の台帳で 1 回だけ行う",
  "",
  "送信に失敗した通知は、送信側の台帳に記録して 1 回だけ再送する。受信側に重複の判定を持たせると、受信側が 3 つあるため同じ判定が 3 か所に要るからである。再送の間隔は決めない。",
  "",
  "## Status",
].join("\n");

test("(h) the canonical summary example passes", () => {
  deepEqual(checkSummaryParagraph(SUMMARY_EXAMPLE), []);
});

test("(h) missing H1 is reported", () => {
  deepEqual(idsOf(checkSummaryParagraph("本文。\n")), ["ADR-S1"]);
});

test("(h) a first block that is not a paragraph is reported with ADR-S1", () => {
  for (const block of [
    "## Status",
    "- item",
    "> quote",
    "```",
    "| a | b |",
    "<!-- comment -->",
  ]) {
    deepEqual(
      idsOf(checkSummaryParagraph(`# T\n\n${block}\n\n本文。\n`)),
      ["ADR-S1"],
      block,
    );
  }
});

test("(h) sentence count: 3 pass, 4 fail, no terminator is 1", () => {
  deepEqual(checkSummaryParagraph("# T\n\nあ。い。う。\n"), []);
  deepEqual(idsOf(checkSummaryParagraph("# T\n\nあ。い。う。え。\n")), ["D-9"]);
  deepEqual(checkSummaryParagraph("# T\n\n終わりの記号が無い段落\n"), []);
  equal(ADR_SUMMARY_MAX_SENTENCES, 3);
});

test("(h) text after the last terminator counts as a sentence", () => {
  deepEqual(idsOf(checkSummaryParagraph("# T\n\nあ。い。う。え\n")), ["D-9"]);
});

test("(h) terminators inside inline code are not counted", () => {
  deepEqual(checkSummaryParagraph("# T\n\n`a。b。c。d。` を使う。\n"), []);
});

test("(h) char count: 240 pass, 241 fail", () => {
  equal(ADR_SUMMARY_MAX_CHARS, 240);
  deepEqual(checkSummaryParagraph(`# T\n\n${"あ".repeat(239)}。\n`), []);
  deepEqual(idsOf(checkSummaryParagraph(`# T\n\n${"あ".repeat(240)}。\n`)), [
    "D-9",
  ]);
});

test("(h) a two-line paragraph is joined without the newline", () => {
  const half = "あ".repeat(120);
  deepEqual(checkSummaryParagraph(`# T\n\n${half}\n${half}。\n`), [
    `D-9: summary paragraph is 241 chars, limit 240`,
  ]);
});

test("(i) body length: 120 pass, 121 fail, References not counted", () => {
  equal(ADR_BODY_MAX_LINES, 120);
  const body = (lines: number) =>
    ["# T", ...Array.from({ length: lines - 1 }, () => "x")].join("\n");
  deepEqual(checkBodyLength(`${body(120)}\n`), []);
  deepEqual(idsOf(checkBodyLength(`${body(121)}\n`)), ["D-10"]);
  deepEqual(
    checkBodyLength(`${body(120)}\n## References\n${"y\n".repeat(50)}`),
    [],
  );
});

test("(i) lines inside a code fence count, a References heading in a fence does not end the body", () => {
  const fenced = [
    "# T",
    "```",
    "## References",
    ...Array(118).fill("x"),
    "```",
  ];
  equal(fenced.length, 122);
  deepEqual(idsOf(checkBodyLength(`${fenced.join("\n")}\n`)), ["D-10"]);
});

const KNOWN = new Set([10, 20]);

test("(k) the undecided heading must be inside Decision", () => {
  deepEqual(idsOf(checkUndecidedSection("## Decision\n\n本文\n")), ["ADR-N1"]);
  deepEqual(
    idsOf(checkUndecidedSection("## Consequences\n\n### 決定しないこと\n")),
    ["ADR-N1"],
  );
  deepEqual(
    checkUndecidedSection("## Decision\n\n### 決定しないこと\n\n- x\n"),
    [],
  );
});

test("(k) a heading inside a code fence is ignored", () => {
  deepEqual(
    idsOf(checkUndecidedSection("## Decision\n```\n### 決定しないこと\n```\n")),
    ["ADR-N1"],
  );
});

const amendment = (heading: string, lines: number) =>
  `### ${heading}\n${"x\n".repeat(lines)}`;

test("(l) 5 lines pass, 6 fail with the heading as key", () => {
  equal(ADR_AMENDMENT_MAX_LINES, 5);
  deepEqual(
    checkAmendmentEntries(
      `## Amendments\n\n${amendment("2026-11-03 変更", 5)}`,
    ),
    [],
  );
  const violations = checkAmendmentEntries(
    `## Amendments\n\n${amendment("2026-11-03 変更", 6)}`,
  );
  deepEqual(violations.map(violationKey), ["2026-11-03 変更"]);
  deepEqual(idsOf(violations), ["D-11"]);
});

test("(l) blank lines are not counted; each entry is counted separately", () => {
  const text = `## Amendments\n\n${amendment("a", 5)}\n\n${amendment("b", 6)}`;
  deepEqual(checkAmendmentEntries(text).map(violationKey), ["b"]);
});

test("(l) lines before the first ### form one entry without a heading", () => {
  const violations = checkAmendmentEntries(`## Amendments\n${"x\n".repeat(6)}`);
  deepEqual(violations.map(violationKey), ["(見出し無し)"]);
});

test("(l) whitespace in the heading is collapsed in the key", () => {
  const violations = checkAmendmentEntries(
    `## Amendments\n### a   b \n${"x\n".repeat(6)}`,
  );
  deepEqual(violations.map(violationKey), ["a b"]);
});

test("(m) superseded target must exist; other sections are ignored", () => {
  deepEqual(
    idsOf(
      checkSupersededTargets(
        "## Status\n\nsuperseded by ADR-0099 (2026-11-03)\n",
        KNOWN,
      ),
    ),
    ["ADR-R3"],
  );
  deepEqual(
    checkSupersededTargets(
      "## Status\n\nsuperseded by ADR-0010 (2026-11-03)\n",
      KNOWN,
    ),
    [],
  );
  deepEqual(
    checkSupersededTargets("## Context\n\nsuperseded by ADR-0099\n", KNOWN),
    [],
  );
});

// ---------------------------------------------------------------------------
// Rule ID <-> enforcement table (plan-2 T4)
// ---------------------------------------------------------------------------

test("parseRuleIds collects two-digit numbers and ignores fenced lines", () => {
  const text = [
    "- **ADR-E1**（MUST）a",
    "- **ADR-E10**（SHOULD）b",
    "```",
    "- **ADR-E2**（MUST）in a fence",
    "```",
    "- **ADR-E3**（MAY）not a rule",
  ].join("\n");
  deepEqual(parseRuleIds(text), ["ADR-E1", "ADR-E10"]);
});

test("parseEnforcementTable reads rows and splits the 検査 column", () => {
  const text = [
    "| 規則 ID | 執行 | 検査 |",
    "| ------- | ---- | ---- |",
    "| ADR-E1 | レビュー |  |",
    "| D-3 | deny | `a`、`b` |",
    "| D-4 | deny | `c`,`d` |",
    "",
    "| 他の表 | x | y |",
  ].join("\n");
  deepEqual(parseEnforcementTable(text), [
    { id: "ADR-E1", enforcement: "レビュー", checksCell: "", checks: [] },
    {
      id: "D-3",
      enforcement: "deny",
      checksCell: "`a`、`b`",
      checks: ["a", "b"],
    },
    {
      id: "D-4",
      enforcement: "deny",
      checksCell: "`c`,`d`",
      checks: ["c", "d"],
    },
  ]);
});

test("parseEnforcementTable ignores a table inside a code fence", () => {
  const text = [
    "```",
    "| 規則 ID | 執行 | 検査 |",
    "| D-1 | deny | `a` |",
    "```",
  ].join("\n");
  deepEqual(parseEnforcementTable(text), []);
});

const ROW_FNS = ["checkA"];
const ROW_IDS = ["q-x"];
const row = (enforcement: string, checks: string[]) => ({
  id: "ADR-X1",
  enforcement,
  checksCell: checks.map((c) => `\`${c}\``).join("、"),
  checks,
});

test("validateEnforcementRows accepts a 警告 row with a question ID", () => {
  deepEqual(
    validateEnforcementRows([row("警告", ["q-x"])], ROW_FNS, ROW_IDS),
    [],
  );
});

test("validateEnforcementRows rejects a function name in a 警告 row", () => {
  const problems = validateEnforcementRows(
    [row("警告", ["checkA"]), row("警告", ["q-x"])],
    ROW_FNS,
    ROW_IDS,
  );
  deepEqual(problems, ["ADR-X1: checkA is not a judge question ID"]);
});

test("validateEnforcementRows rejects a question ID in a deny row", () => {
  const problems = validateEnforcementRows(
    [row("deny", ["q-x"]), row("警告", ["q-x"])],
    ROW_FNS,
    ROW_IDS,
  );
  deepEqual(problems, ["ADR-X1: q-x is not an exported function"]);
});

test("validateEnforcementRows reports a question ID with no 警告 row", () => {
  deepEqual(validateEnforcementRows([row("レビュー", [])], ROW_FNS, ROW_IDS), [
    "question ID q-x has no 警告 row",
  ]);
});
