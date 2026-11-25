import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The index covers ADRs up to this number. Later ADRs record only external
// facts (ADR-F2), so they need no entry and adding one must not fail this test.
const LAST_INDEXED = 94;
const KINDS = new Set([
  "契約",
  "合意",
  "保全・セキュリティ",
  "ツールの挙動",
  "計測",
]);
const NO_FACTS = "- 外部の事実なし";
const FACT_LINE = /^- ([^:]+): .+。支える決定: .+$/;
const QUOTE_LINE = /^ {2}- 引用: 「(.+)」$/;

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

export function parseIndex(text) {
  const sections = [];
  let current = null;
  for (const line of text.split("\n")) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      current = { name: heading[1].trim(), lines: [] };
      sections.push(current);
    } else if (current && line.trim() !== "") {
      current.lines.push(line);
    }
  }
  return sections;
}

// Returns one message per problem; an empty array means the index is valid.
export function checkIndex(indexText, adrs) {
  const errors = [];
  const sections = parseIndex(indexText);
  const seen = new Set();
  for (const section of sections) {
    if (seen.has(section.name)) errors.push(`duplicate: ${section.name}`);
    seen.add(section.name);
    const adrText = adrs.get(section.name);
    if (adrText === undefined) {
      errors.push(`unknown ADR: ${section.name}`);
      continue;
    }
    if (section.lines.length === 1 && section.lines[0] === NO_FACTS) continue;
    let fact = null;
    const closeFact = () => {
      if (fact && fact.quotes === 0)
        errors.push(`no quote: ${section.name}: ${fact.line}`);
    };
    for (const line of section.lines) {
      const factMatch = FACT_LINE.exec(line);
      const quoteMatch = QUOTE_LINE.exec(line);
      if (factMatch) {
        closeFact();
        fact = { line, quotes: 0 };
        if (!KINDS.has(factMatch[1]))
          errors.push(`unknown kind: ${section.name}: ${factMatch[1]}`);
        const supports = line.slice(line.indexOf("支える決定: "));
        for (const ref of supports.match(/K\d+/g) ?? []) {
          if (!new RegExp(`${ref}(?!\\d)`).test(adrText))
            errors.push(`unknown decision: ${section.name}: ${ref}`);
        }
      } else if (quoteMatch && fact) {
        fact.quotes += 1;
        if (!adrText.includes(quoteMatch[1]))
          errors.push(`quote not in ADR: ${section.name}: ${quoteMatch[1]}`);
      } else {
        errors.push(`malformed line: ${section.name}: ${line}`);
      }
    }
    closeFact();
    if (fact === null) errors.push(`empty section: ${section.name}`);
  }
  for (const name of adrs.keys()) {
    const number = Number(name.slice(0, 4));
    if (number <= LAST_INDEXED && !seen.has(name))
      errors.push(`missing: ${name}`);
  }
  return errors;
}

function readAdrs(dir) {
  const adrs = new Map();
  for (const name of readdirSync(dir)) {
    if (/^\d{4}-.+\.md$/.test(name))
      adrs.set(name, readFileSync(join(dir, name), "utf8"));
  }
  return adrs;
}

const ADR = "# ADR\n\nPlan Mode は一度しか検証できない。\n";
const GOOD_FACT =
  "- ツールの挙動: 一度だけ検証する。支える決定: Decision 全体\n  - 引用: 「一度しか検証できない」\n";

describe("adr-facts index", () => {
  it("accepts a fact with a verbatim quote and a no-fact section", () => {
    const adrs = new Map([
      ["0001-a.md", ADR],
      ["0002-b.md", ADR],
    ]);
    const index = `## 0001-a.md\n\n${GOOD_FACT}\n## 0002-b.md\n\n${NO_FACTS}\n`;
    assert.deepEqual(checkIndex(index, adrs), []);
  });

  it("reports a missing section by file name", () => {
    const adrs = new Map([
      ["0001-a.md", ADR],
      ["0002-b.md", ADR],
    ]);
    const errors = checkIndex(`## 0001-a.md\n\n${NO_FACTS}\n`, adrs);
    assert.deepEqual(errors, ["missing: 0002-b.md"]);
  });

  it("does not require a section for an ADR after the indexed range", () => {
    const adrs = new Map([
      ["0001-a.md", ADR],
      ["0095-x.md", ADR],
    ]);
    assert.deepEqual(checkIndex(`## 0001-a.md\n\n${NO_FACTS}\n`, adrs), []);
  });

  it("reports a duplicate section and an unknown file", () => {
    const adrs = new Map([["0001-a.md", ADR]]);
    const index = `## 0001-a.md\n\n${NO_FACTS}\n## 0001-a.md\n\n${NO_FACTS}\n## 0009-z.md\n\n${NO_FACTS}\n`;
    assert.deepEqual(checkIndex(index, adrs), [
      "duplicate: 0001-a.md",
      "unknown ADR: 0009-z.md",
    ]);
  });

  it("reports a kind outside the five", () => {
    const adrs = new Map([["0001-a.md", ADR]]);
    const index = `## 0001-a.md\n\n${GOOD_FACT.replace("ツールの挙動", "推測")}`;
    assert.deepEqual(checkIndex(index, adrs), [
      "unknown kind: 0001-a.md: 推測",
    ]);
  });

  it("reports a fact without a quote", () => {
    const adrs = new Map([["0001-a.md", ADR]]);
    const index = "## 0001-a.md\n\n- 計測: 29 件。支える決定: Decision 全体\n";
    assert.equal(checkIndex(index, adrs).length, 1);
    assert.match(checkIndex(index, adrs)[0], /^no quote: 0001-a.md/);
  });

  it("reports a decision reference that the ADR does not have", () => {
    const adrs = new Map([["0001-a.md", `${ADR}\n### K1: 決定\n`]]);
    const index = `## 0001-a.md\n\n${GOOD_FACT.replace("Decision 全体", "K1、K999")}`;
    assert.deepEqual(checkIndex(index, adrs), [
      "unknown decision: 0001-a.md: K999",
    ]);
  });

  it("reports a quote that differs from the ADR by one character", () => {
    const adrs = new Map([["0001-a.md", ADR]]);
    const index = `## 0001-a.md\n\n${GOOD_FACT.replace("一度しか検証できない」", "一度しか検証できなかった」")}`;
    assert.deepEqual(checkIndex(index, adrs), [
      "quote not in ADR: 0001-a.md: 一度しか検証できなかった",
    ]);
  });

  it("holds for the repository index and every ADR", () => {
    const indexPath = join(repoRoot, "docs", "adr-facts.md");
    assert.ok(existsSync(indexPath), `${indexPath} does not exist`);
    const errors = checkIndex(
      readFileSync(indexPath, "utf8"),
      readAdrs(join(repoRoot, "docs", "decisions")),
    );
    assert.deepEqual(errors, []);
  });
});
