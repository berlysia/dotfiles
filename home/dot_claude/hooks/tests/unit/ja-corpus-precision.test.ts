// The judgement record of tests/ja-corpus and the tier rule it enforces. The
// report reads only the record and the word list, so this never calls git.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildReport,
  findDuplicates,
  judge,
  readJudgements,
  readWordTiers,
} from "../../../../../tests/ja-corpus/precision.mjs";

interface Row {
  path: string;
  line: number;
  column: number;
  rule: string;
  word: string | null;
  surface: string;
  verdict: string;
}

const judgements = readJudgements() as Row[];
const words = readWordTiers() as Array<{ word: string; tier: string }>;

const sample = (word: string, a: number, n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    path: "x.md",
    line: i + 1,
    column: 1,
    rule: "word-jargon",
    word,
    surface: "x",
    verdict: i < a ? "a" : "b",
  }));

describe("tests/ja-corpus judgements", () => {
  it("has no violation, and ok for exactly the five items measured off", () => {
    const report = buildReport({ judgements, words });
    assert.deepEqual(report.violations, []);
    assert.deepEqual(report.unknown, []);
    assert.deepEqual(
      report.items
        .filter((item: { judgement: string }) => item.judgement === "ok")
        .map((item: { name: string }) => item.name)
        .sort(),
      [
        "reason-fragment",
        "symbol-join",
        "動作の動詞（拾う・通る・足す）",
        "検査",
        "走る",
      ].sort(),
    );
  });

  it("names only entries that data/words.json has", () => {
    const known = new Set(words.map((entry) => entry.word));
    for (const row of judgements)
      if (row.word !== null) assert.ok(known.has(row.word), row.word);
  });

  it("holds a verdict of a, b or c and no document text", () => {
    for (const row of judgements) {
      assert.ok(["a", "b", "c"].includes(row.verdict), JSON.stringify(row));
      for (const field of ["ctx", "excerpt", "text"])
        assert.ok(!(field in row), field);
    }
  });

  it("reports a violation when 走る is candidate again", () => {
    const report = buildReport({
      judgements,
      words: words.map((entry) =>
        entry.word === "走る" ? { ...entry, tier: "candidate" } : entry,
      ),
    });
    assert.deepEqual(
      report.violations.map((item: { name: string }) => item.name),
      ["走る"],
    );
  });
});

describe("judge", () => {
  const verdictOf = (rows: Row[], tier: string) =>
    buildReport({ judgements: rows, words: [{ word: "w", tier }] }).items[0]
      ?.judgement;

  it("calls 9 judgements with no a unmeasured", () => {
    assert.equal(verdictOf(sample("w", 0, 9), "candidate"), "unmeasured");
  });

  it("calls a warn item named and never a violation, whatever its precision", () => {
    const report = buildReport({
      judgements: sample("w", 0, 10),
      words: [{ word: "w", tier: "warn" }],
    });
    assert.equal(report.items[0]?.judgement, "named");
    assert.deepEqual(report.violations, []);
  });

  it("draws the line at 50% from 10 judgements on", () => {
    assert.equal(verdictOf(sample("w", 5, 10), "candidate"), "ok");
    assert.equal(verdictOf(sample("w", 4, 10), "candidate"), "violation");
    assert.equal(verdictOf(sample("w", 4, 10), "off"), "ok");
    assert.equal(verdictOf(sample("w", 5, 10), "off"), "review");
  });

  it("leaves an item with no judgement out of the table", () => {
    assert.equal(judge({ n: 0, a: 0, tier: "candidate" }), "none");
    const report = buildReport({
      judgements: [],
      words: [{ word: "w", tier: "candidate" }],
    });
    assert.deepEqual(report.items, []);
    assert.ok(report.summary.unjudged >= 1);
  });
});

describe("findDuplicates", () => {
  const row = (extra: Partial<Row> = {}): Row => ({
    path: "docs/x.md",
    line: 3,
    column: 5,
    rule: "symbol-join",
    word: null,
    surface: "x",
    verdict: "a",
    ...extra,
  });

  it("returns one duplicate for two rows of the same key and verdict", () => {
    assert.equal(findDuplicates([row(), row()]).length, 1);
  });

  it("returns one duplicate for two rows of the same key and other verdicts", () => {
    assert.equal(findDuplicates([row(), row({ verdict: "b" })]).length, 1);
  });

  it("returns none for two rows that differ only in line", () => {
    assert.deepEqual(findDuplicates([row(), row({ line: 4 })]), []);
  });

  it("finds none in the record", () => {
    assert.deepEqual(findDuplicates(judgements), []);
  });
});
