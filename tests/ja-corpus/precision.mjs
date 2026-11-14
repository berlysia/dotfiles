#!/usr/bin/env node
// Precision of the word list entries and the lint rules, from the judgements
// recorded in judgements.jsonl. `report` reads only the judgements, the word
// list and the rule tiers; `verify` reads the judged documents from git.
//
// Usage:
//   node tests/ja-corpus/precision.mjs report
//   node tests/ja-corpus/precision.mjs verify

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RULE_TIERS } from "../../home/dot_local/share/japanese-check/analyze.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "../..");
export const JUDGEMENTS_PATH = join(HERE, "judgements.jsonl");
export const META_PATH = join(HERE, "meta.json");
export const WORDS_PATH = join(
  REPO_ROOT,
  "home/dot_local/share/japanese-check/data/words.json",
);

/** A tier may change only on at least this many judgements. */
export const MIN_SAMPLE = 10;
export const MIN_PRECISION = 0.5;
export const VERDICTS = ["a", "b", "c"];

/** @param {string} text */
export function parseJudgements(text) {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

export function readJudgements(path = JUDGEMENTS_PATH) {
  return parseJudgements(readFileSync(path, "utf8"));
}

/** The entries of data/words.json as `{ word, tier }`. */
export function readWordTiers(path = WORDS_PATH) {
  const list = JSON.parse(readFileSync(path, "utf8"));
  return list.entries.map((entry) => ({ word: entry.word, tier: entry.tier }));
}

/**
 * The judgement for one item. Every (sample, precision, tier) falls on exactly
 * one row: warn is never gated (the user named those words), the rest are
 * gated only from MIN_SAMPLE judgements on.
 * @param {{ n: number, a: number, tier: string }} item
 */
export function judge({ n, a, tier }) {
  if (n === 0) return "none";
  if (tier === "warn") return "named";
  if (n < MIN_SAMPLE) return "unmeasured";
  const high = a / n >= MIN_PRECISION;
  if (tier === "candidate") return high ? "ok" : "violation";
  return high ? "review" : "ok";
}

function tally(rows) {
  const counts = { n: 0, a: 0, b: 0, c: 0 };
  for (const row of rows) {
    counts.n += 1;
    counts[row.verdict] += 1;
  }
  return counts;
}

/**
 * @param {{
 *   judgements: Array<{ rule: string, word: string | null, verdict: string }>,
 *   words: Array<{ word: string, tier: string }>,
 *   ruleTiers?: Record<string, string>,
 * }} input
 */
export function buildReport({ judgements, words, ruleTiers = RULE_TIERS }) {
  const items = [];
  const unknown = [];
  const byWord = new Map();
  const byRule = new Map();
  for (const row of judgements) {
    const map = row.word === null ? byRule : byWord;
    const name = row.word === null ? row.rule : row.word;
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(row);
  }
  const known = new Set(words.map((entry) => entry.word));
  for (const name of byWord.keys())
    if (!known.has(name)) unknown.push({ kind: "word", name });
  for (const name of byRule.keys())
    if (!Object.hasOwn(ruleTiers, name)) unknown.push({ kind: "rule", name });

  const add = (kind, name, tier, rows) => {
    const counts = tally(rows);
    items.push({
      kind,
      name,
      tier,
      ...counts,
      precision: counts.n === 0 ? null : counts.a / counts.n,
      judgement: judge({ n: counts.n, a: counts.a, tier }),
    });
  };
  for (const entry of words)
    add("word", entry.word, entry.tier, byWord.get(entry.word) ?? []);
  for (const [rule, tier] of Object.entries(ruleTiers))
    add("rule", rule, tier, byRule.get(rule) ?? []);

  const listed = items.filter((item) => item.judgement !== "none");
  const candidates = items.filter((item) => item.tier === "candidate");
  const candidateCounts = candidates.reduce(
    (sum, item) => ({ n: sum.n + item.n, a: sum.a + item.a }),
    { n: 0, a: 0 },
  );
  return {
    items: listed,
    violations: listed.filter((item) => item.judgement === "violation"),
    unknown,
    summary: {
      candidateSample: candidateCounts.n,
      candidatePrecision:
        candidateCounts.n === 0 ? null : candidateCounts.a / candidateCounts.n,
      unmeasured: listed.filter((item) => item.judgement === "unmeasured")
        .length,
      unjudged: items.length - listed.length,
    },
  };
}

const percent = (value) =>
  value === null ? "—" : `${Math.round(value * 100)}%`;

export function formatReport(report) {
  const lines = [
    "| kind | name | tier | n | a | b | c | precision | judgement |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const item of report.items)
    lines.push(
      `| ${item.kind} | ${item.name} | ${item.tier} | ${item.n} | ${item.a} | ${item.b} | ${item.c} | ${percent(item.precision)} | ${item.judgement} |`,
    );
  const { summary } = report;
  lines.push(
    "",
    `candidate items together: n ${summary.candidateSample}, precision ${percent(summary.candidatePrecision)}`,
    `unmeasured items (1-${MIN_SAMPLE - 1} judgements): ${summary.unmeasured}`,
    `items with no judgement: ${summary.unjudged}`,
    `violations: ${report.violations.length}`,
  );
  for (const entry of report.unknown)
    lines.push(`unknown ${entry.kind} in judgements: ${entry.name}`);
  return lines.join("\n");
}

/** Judgements whose surface is not at their line and column in the commit. */
export function findDrift(judgements, readDocument) {
  const drift = [];
  const cache = new Map();
  for (const row of judgements) {
    if (!cache.has(row.path)) cache.set(row.path, readDocument(row.path));
    const text = cache.get(row.path);
    const line = text === null ? undefined : text.split("\n")[row.line - 1];
    const at =
      line === undefined
        ? null
        : line.slice(row.column - 1, row.column - 1 + row.surface.length);
    if (at !== row.surface) drift.push(row);
  }
  return drift;
}

/**
 * The keys (path, rule, word, line, column) that more than one judgement
 * holds, whatever their verdicts: one entry per key, with its rows. A detection
 * judged twice changes the sample and its precision.
 */
export function findDuplicates(judgements) {
  const byKey = new Map();
  for (const row of judgements) {
    const key = JSON.stringify([
      row.path,
      row.rule,
      row.word,
      row.line,
      row.column,
    ]);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }
  return [...byKey.values()]
    .filter((rows) => rows.length > 1)
    .map((rows) => ({ key: rows[0], rows }));
}

function gitShow(commit, path) {
  try {
    return execFileSync("git", ["-C", REPO_ROOT, "show", `${commit}:${path}`], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function main(command) {
  if (command === "report") {
    const report = buildReport({
      judgements: readJudgements(),
      words: readWordTiers(),
    });
    console.log(formatReport(report));
    if (report.violations.length > 0 || report.unknown.length > 0)
      process.exitCode = 1;
    return;
  }
  if (command === "verify") {
    const { commit } = JSON.parse(readFileSync(META_PATH, "utf8"));
    const judgements = readJudgements();
    const drift = findDrift(judgements, (path) => gitShow(commit, path));
    for (const row of drift)
      console.log(`drift: ${row.path}:${row.line}:${row.column} ${row.rule}`);
    const duplicates = findDuplicates(judgements);
    for (const { key, rows } of duplicates)
      console.log(
        `duplicate: ${key.path}:${key.line}:${key.column} ${key.rule} ${key.word ?? "-"} (${rows.length} rows)`,
      );
    console.log(
      `checked ${judgements.length}, drift ${drift.length}, duplicates ${duplicates.length}`,
    );
    if (drift.length > 0 || duplicates.length > 0) process.exitCode = 1;
    return;
  }
  console.error("usage: precision.mjs report|verify");
  process.exitCode = 2;
}

if (import.meta.main) main(process.argv[2]);
