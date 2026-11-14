import { blockFindings, inactiveBlockRules } from "./blocks.ts";
import type { BlockFlags } from "./blocks.ts";
import { matchKeeps, parseMarker } from "./keep.ts";
import type { KeepIssue, Kept } from "./keep.ts";
import {
  blockLines,
  keepComments,
  paragraphs,
  proseLines,
  proseMasks,
} from "./markdown.ts";
import { phraseFindings } from "./phrases.ts";
import {
  SENTENCE_END_MARKS,
  sentenceFindings,
  splitSentences,
} from "./sentences.ts";
import type { ProseLine, ProseMask } from "./markdown.ts";
import {
  isNoun,
  isProperNoun,
  isVerb,
  lemmaClass,
  renyokei,
} from "./contract.ts";
import type { LemmaClass, Tokenizer } from "./contract.ts";
import type { Candidate, Finding, Genre } from "./types.ts";

export type { Finding };
import { compileEntries, findHits, selectEntries } from "./words.ts";
import type {
  CompiledEntry,
  TruncationReason,
  WordEntry,
  WordKind,
} from "./words.ts";

export interface Term {
  term: string;
  line: number;
  explanationNearby: boolean;
}
export interface Fact {
  value: string;
  kind: "number" | "name" | "ascii";
  line: number;
}

function finding(
  row: ProseLine,
  rule: string,
  offset: number,
  text: string,
  reason: string,
): Finding {
  return { rule, line: row.line, column: offset + 1, text, reason };
}

// Japanese script: a sentence without one character of it is English (or code
// left in the prose) and is not measured by long-sentence.
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

/** A blanked range of a line and how many characters long-sentence counts for it. */
interface CountedSpan {
  start: number;
  end: number;
  counts: 0 | 1;
}

/**
 * The blanked ranges of one line that long-sentence counts by their own
 * measure: a code span, an image, a bare URL and a `<...>` as one character, a
 * link destination as none. Ordered by start; a range inside another (a URL in
 * `<...>`, code in a link destination) is dropped, and a range that overlaps
 * the one before it starts where that one ends, so no character is taken off
 * twice.
 */
function countedSpans(mask: ProseMask): CountedSpan[] {
  const all: CountedSpan[] = [
    ...mask.code.map((span) => ({ ...span, counts: 1 as const })),
    ...mask.embeds.map((span) => ({ ...span, counts: 1 as const })),
    ...mask.destinations.map((span) => ({ ...span, counts: 0 as const })),
  ].sort((a, b) => a.start - b.start || b.end - a.end);
  const result: CountedSpan[] = [];
  let reach = 0;
  for (const span of all) {
    if (span.end <= reach) continue;
    result.push({ ...span, start: Math.max(span.start, reach) });
    reach = span.end;
  }
  return result;
}

/**
 * The length long-sentence compares with its limit: the characters of the
 * trimmed sentence, with each counted span (countedSpans) that touches the
 * sentence counted by its own measure instead of its width. `start` and
 * `length` give the untrimmed match in the line, so a span trimmed off the
 * sentence's start still counts.
 */
function sentenceLength(
  sentence: string,
  trimmedStart: number,
  start: number,
  length: number,
  spans: readonly CountedSpan[],
): number {
  let size = [...sentence].length;
  const end = start + length;
  const trimmedEnd = trimmedStart + sentence.length;
  for (const span of spans) {
    if (span.end <= start || span.start >= end) continue;
    // The blanked span is spaces, one UTF-16 unit per character.
    const inside =
      Math.min(span.end, trimmedEnd) - Math.max(span.start, trimmedStart);
    size += span.counts - Math.max(0, inside);
  }
  return size;
}

export function lint(
  lines: ProseLine[],
  genre?: Genre,
  // proseMasks() of the same markdown. Without it a code span, a link
  // destination, an image and a URL count at their blanked width.
  masks?: readonly ProseMask[],
): Finding[] {
  const spansByLine = new Map(
    (masks ?? []).map((mask) => [mask.line, countedSpans(mask)] as const),
  );
  const result: Finding[] = [];
  const patterns: Array<[string, RegExp, string]> = [
    [
      "nominalized-action",
      /(?:の実現|への寄与|の遂行|の実施)/gu,
      "動作主と対象が原文から決まる場合に、動詞で書けるか確認する。",
    ],
    [
      "indirect-assertion",
      /ということが(?:できる|可能)|と言えるでしょう|と言っても過言では/gu,
      "重なった言い回しか確認する。可能性や確信の度合いは変えない。",
    ],
    [
      "staged-negation",
      /(?:ではなく|ではない[。！])/gu,
      "誤解の訂正や条件の説明に必要な対比か確認する。",
    ],
    [
      "redundant-capability",
      /することができ(?:る|ます)/gu,
      "「できる」に短縮しても条件や可能性が変わらないか確認する。",
    ],
    [
      "noun-chain",
      /(?:[\p{Script=Han}\p{Script=Katakana}ー]+の){3,}/gu,
      "名詞のつながりと修飾先を読み直す。主体や関係を推測で足さない。",
    ],
    [
      "kanji-chain",
      /\p{Script=Han}{8,}/gu,
      "語の区切りが分かるか確認する。正式名称や専門用語は保持する。",
    ],
  ];
  const sentenceEnds: Array<{ row: ProseLine; end: string }> = [];
  for (const row of lines) {
    if (row.kind === "heading") continue;
    for (const [rule, pattern, reason] of patterns) {
      for (const match of row.text.matchAll(pattern)) {
        result.push(finding(row, rule, match.index, match[0], reason));
      }
    }
    // Thresholds indicate review candidates, never an automatic failure.
    const limit = genre === "essay" ? 120 : genre === "business" ? 80 : 100;
    for (const match of row.text.matchAll(/[^。！？!?]+[。！？!?]?/gu)) {
      const sentence = match[0].trim();
      const trimmedStart =
        match.index + (match[0].length - match[0].trimStart().length);
      if (
        row.kind !== "table" &&
        JAPANESE.test(sentence) &&
        sentenceLength(
          sentence,
          trimmedStart,
          match.index,
          match[0].length,
          spansByLine.get(row.line) ?? [],
        ) > limit
      ) {
        result.push(
          finding(
            row,
            "long-sentence",
            match.index,
            sentence,
            `${limit} 字を超える文。条件・否定・修飾の対応を保って分けられるか確認する。`,
          ),
        );
      }
      const end = /(ます|です|である|した)[。！？!?]?$/u.exec(sentence)?.[1];
      if (end) sentenceEnds.push({ row, end });
      else sentenceEnds.push({ row, end: "" });
    }
  }
  if (genre !== "essay") {
    for (let i = 3; i < sentenceEnds.length; i++) {
      const current = sentenceEnds[i];
      if (!current) continue;
      if (
        current.end &&
        sentenceEnds.slice(i - 3, i).every((item) => item.end === current.end)
      ) {
        result.push(
          finding(
            current.row,
            "repeated-ending",
            0,
            current.end,
            "同じ文末が4文以上続く。意味に合う場合だけ組み立てを変える。",
          ),
        );
      }
    }
  }
  return result;
}

export type ReviewKind = Exclude<WordKind, "named-translationese">;

/** The lint rules other than the four word-list rules, whose entries carry their own tier. */
export type LintRuleName =
  | "nominalized-action"
  | "indirect-assertion"
  | "staged-negation"
  | "redundant-capability"
  | "noun-chain"
  | "kanji-chain"
  | "long-sentence"
  | "repeated-ending"
  | "opaque-compound"
  | "vague-action"
  | "stock-boundary"
  | "table-cell-length"
  | "symbol-join"
  | "reason-fragment";
export type RuleTier = "candidate" | "off";
export type RuleTiers = Readonly<Record<LintRuleName, RuleTier>>;

/**
 * Whether check and lint report a rule at all. off drops the rule's hits
 * before anything counts them; a profile flag cannot bring an off rule back.
 * Why a constant and not a data file: a tier changes only on the judgements
 * of tests/ja-corpus, and a change is a code review either way. The two
 * sentence rules start off until their sample passes that gate.
 */
export const RULE_TIERS: RuleTiers = {
  "nominalized-action": "candidate",
  "indirect-assertion": "candidate",
  "staged-negation": "candidate",
  "redundant-capability": "candidate",
  "noun-chain": "candidate",
  "kanji-chain": "candidate",
  "long-sentence": "candidate",
  "repeated-ending": "candidate",
  "opaque-compound": "candidate",
  "vague-action": "candidate",
  "stock-boundary": "candidate",
  "table-cell-length": "candidate",
  "symbol-join": "off",
  "reason-fragment": "off",
};

function isOffRule(rule: string, tiers: RuleTiers): boolean {
  return Object.hasOwn(tiers, rule) && tiers[rule as LintRuleName] === "off";
}

/** Drops the findings of the rules whose tier is off. */
export function dropOffRules<T extends { rule: string }>(
  findings: readonly T[],
  tiers: RuleTiers = RULE_TIERS,
): T[] {
  return findings.filter((finding) => !isOffRule(finding.rule, tiers));
}

/**
 * One `action: review` entry of the word list, in list order. A lemma entry is
 * matched against the analyzer's tokens, a regex entry against the prose line.
 * analyze.ts never reads the file: the caller passes the entries in.
 */
export type ReviewEntry =
  | {
      match: "lemma";
      word: string;
      kind: ReviewKind;
      lemmas: string[];
      lemmaClass: LemmaClass;
      /** also match each lemma's 連用形 when the analyzer returns it as a noun */
      nominal?: true;
      fix: string;
    }
  | {
      match: "regex";
      word: string;
      kind: ReviewKind;
      compiled: CompiledEntry;
    };

const REVIEW_KINDS: readonly ReviewKind[] = [
  "calque",
  "jargon",
  "metaphor-verb",
  "slop",
];
const REVIEW_MATCHES = ["lemma", "regex"] as const;

// The rule names are part of the keep markers in existing documents.
const REVIEW_RULES: Record<ReviewKind, string> = {
  calque: "translation-candidate",
  jargon: "word-jargon",
  "metaphor-verb": "word-metaphor-verb",
  slop: "word-slop",
};

/**
 * Picks the review entries out of a validated list and compiles the regex ones.
 * The result keeps the list's order: it decides which entry's rule survives
 * when two entries hit the same spot (and so which keep marker applies).
 */
export function buildReviewEntries(entries: WordEntry[]): {
  review: ReviewEntry[];
  notices: string[];
} {
  const ordered: Array<{ index: number; entry: ReviewEntry }> = [];
  const notices: string[] = [];
  for (const kind of REVIEW_KINDS) {
    for (const match of REVIEW_MATCHES) {
      // Only candidate entries reach check; off and warn ones are never
      // reported here (a warn entry is the hook's).
      const selected = selectEntries(entries, {
        kind,
        action: "review",
        match,
        tier: "candidate",
      });
      if (match === "lemma") {
        for (const item of selected) {
          if (item.lemmas === undefined || item.lemmaClass === undefined)
            continue;
          ordered.push({
            index: item.index,
            entry: {
              match: "lemma",
              word: item.word,
              kind,
              lemmas: item.lemmas,
              lemmaClass: item.lemmaClass,
              ...(item.nominal === true && { nominal: true as const }),
              fix: item.fix,
            },
          });
        }
      } else {
        const result = compileEntries(selected);
        notices.push(...result.notices);
        for (const compiled of result.compiled) {
          ordered.push({
            index: compiled.index,
            entry: { match: "regex", word: compiled.word, kind, compiled },
          });
        }
      }
    }
  }
  ordered.sort((a, b) => a.index - b.index);
  return { review: ordered.map((item) => item.entry), notices };
}

// A hit of the word list carries the list's word, so check() can tell two
// words of the same rule apart. The calques command drops it again.
type Hit = Finding & { word?: string };

interface RankedHit {
  rank: number;
  start: number;
  finding: Hit;
}

/**
 * The nominalized-verb layer: for each `nominal` entry, builds the 連用形 of
 * every lemma from the analyzer's own reading of the dictionary form, so the
 * conjugation kind is never guessed. A lemma that does not come back as one
 * verb with a conjugation, or has no 連用形, is left out of the layer (the
 * entry still matches by lemma) and the entry's name goes into `notices`.
 * Why not a regex stem as before: it also hit other words (焼ける, 疑わしい).
 */
function nominalLayer(
  review: readonly ReviewEntry[],
  tokenize: Tokenizer,
): { surfaces: Map<string, number[]>; notices: string[] } {
  const surfaces = new Map<string, number[]>();
  const failed = new Set<string>();
  review.forEach((entry, rank) => {
    if (entry.match !== "lemma" || entry.nominal !== true) return;
    for (const lemma of entry.lemmas) {
      const tokens = tokenize(lemma);
      const only = tokens.length === 1 ? tokens[0] : undefined;
      const form =
        only !== undefined && isVerb(only) && only.conjugation !== undefined
          ? renyokei(lemma, only.conjugation)
          : undefined;
      if (form === undefined) {
        failed.add(entry.word);
        continue;
      }
      surfaces.set(form, [...(surfaces.get(form) ?? []), rank]);
    }
  });
  return {
    surfaces,
    notices: [...failed].map(
      (word) =>
        `語「${word}」の連用形を作れなかったため、名詞の形の照合から外した。`,
    ),
  };
}

function reviewCandidates(
  lines: ProseLine[],
  tokenize: Tokenizer,
  review: readonly ReviewEntry[],
): {
  findings: Hit[];
  truncated: TruncationReason[];
  notices: string[];
} {
  const layer = nominalLayer(review, tokenize);
  const lemmaRanks = new Map<string, number[]>();
  const regexRanks = new Map<number, number>();
  const compiled: CompiledEntry[] = [];
  review.forEach((entry, rank) => {
    if (entry.match === "lemma") {
      for (const lemma of entry.lemmas) {
        const key = `${entry.lemmaClass}\0${lemma}`;
        lemmaRanks.set(key, [...(lemmaRanks.get(key) ?? []), rank]);
      }
    } else {
      regexRanks.set(entry.compiled.index, rank);
      compiled.push(entry.compiled);
    }
  });
  const findings: Hit[] = [];
  const truncated = new Set<TruncationReason>();
  for (const row of lines) {
    const candidates: RankedHit[] = [];
    if (lemmaRanks.size > 0 || layer.surfaces.size > 0) {
      for (const token of tokenize(row.text)) {
        if (isNoun(token)) {
          for (const rank of layer.surfaces.get(token.surface) ?? []) {
            const entry = review[rank];
            if (entry === undefined) continue;
            candidates.push({
              rank,
              start: token.start,
              finding: {
                ...finding(
                  row,
                  REVIEW_RULES[entry.kind],
                  token.start,
                  token.surface,
                  entry.match === "lemma" ? entry.fix : "",
                ),
                word: entry.word,
              },
            });
          }
        }
        const tokenClass = lemmaClass(token);
        if (tokenClass === undefined) continue;
        for (const rank of lemmaRanks.get(`${tokenClass}\0${token.lemma}`) ??
          []) {
          const entry = review[rank];
          if (entry === undefined) continue;
          candidates.push({
            rank,
            start: token.start,
            finding: {
              ...finding(
                row,
                REVIEW_RULES[entry.kind],
                token.start,
                token.surface,
                entry.match === "lemma" ? entry.fix : "",
              ),
              word: entry.word,
            },
          });
        }
      }
    }
    if (compiled.length > 0) {
      const result = findHits(row.text, compiled);
      for (const reason of result.truncated) truncated.add(reason);
      for (const hit of result.hits) {
        const rank = regexRanks.get(hit.index);
        const entry = rank === undefined ? undefined : review[rank];
        if (rank === undefined || entry === undefined) continue;
        candidates.push({
          rank,
          start: hit.start,
          finding: {
            ...finding(
              row,
              REVIEW_RULES[entry.kind],
              hit.start,
              row.text.slice(hit.start, hit.end),
              hit.fix,
            ),
            word: entry.word,
          },
        });
      }
    }
    // Same line, column and surface from two entries: the earlier entry wins.
    candidates.sort((a, b) => a.start - b.start || a.rank - b.rank);
    const seen = new Set<string>();
    for (const item of candidates) {
      const key = `${item.start}\0${item.finding.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(item.finding);
    }
  }
  return { findings, truncated: [...truncated], notices: layer.notices };
}

export function calques(
  lines: ProseLine[],
  tokenize: Tokenizer,
  review: readonly ReviewEntry[],
): Finding[] {
  // The command's output keeps its shape: the list's word stays internal.
  return reviewCandidates(lines, tokenize, review).findings.map(
    ({ word: _word, ...plain }) => plain,
  );
}

// Split by `kind` so that headings, list items and table rows keep the plain
// {line, kind, text} shape: an always-present `last: null` there would look like
// "a paragraph with one sentence". The type only constrains this file (the CLI
// prints `unknown`), so the JSON shape itself is pinned by the unit tests.
export type OutlineEntry =
  | {
      line: number;
      kind: "paragraph";
      text: string;
      last: string | null;
      sentences: number;
    }
  | { line: number; kind: "heading" | "list" | "table"; text: string };

export function outline(lines: ProseLine[]): OutlineEntry[] {
  return paragraphs(lines).map((block): OutlineEntry => {
    if (block.kind !== "paragraph") {
      return { line: block.line, kind: block.kind, text: block.text };
    }
    const sentences = splitSentences(block.text);
    return {
      line: block.line,
      kind: "paragraph",
      text: sentences[0] ?? "",
      last: sentences.length >= 2 ? (sentences.at(-1) ?? null) : null,
      sentences: sentences.length,
    };
  });
}

export function terms(lines: ProseLine[], tokenize: Tokenizer): Term[] {
  const result: Term[] = [];
  const seen = new Set<string>();
  for (const row of lines) {
    const tokens = tokenize(row.text);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token || !isNoun(token)) continue;
      if (
        !/^(?:[\p{Script=Katakana}ー]{3,}|[A-Za-z][A-Za-z0-9.+_-]+)$/u.test(
          token.surface,
        )
      )
        continue;
      let term = token.surface;
      let end = token.end;
      for (;;) {
        const next = tokens[i + 1];
        if (
          !next ||
          next.start !== end ||
          !isNoun(next) ||
          !/^[\p{L}\p{N}ー]+$/u.test(next.surface)
        )
          break;
        i++;
        term += next.surface;
        end = next.end;
      }
      const key = term.normalize("NFKC").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const nearby = row.text.slice(end, end + 100);
      result.push({
        term,
        line: row.line,
        explanationNearby:
          /^\s*[（(][^）)]+[）)]|^\s*(?:とは|は、|という)/u.test(nearby),
      });
    }
  }
  return result;
}

export function facts(lines: ProseLine[], tokenize: Tokenizer): Fact[] {
  const result: Fact[] = [];
  for (const row of lines) {
    const text = row.text.normalize("NFKC");
    for (const match of text.matchAll(
      /\d+(?:[.,]\d+)*(?:\s*(?:%|件|人|円|日|月|年|回|倍|秒|分|時間|万|億))?/gu,
    )) {
      result.push({
        value: match[0].replace(/\s/gu, ""),
        kind: "number",
        line: row.line,
      });
    }
    for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9._+-]+/gu)) {
      result.push({ value: match[0], kind: "ascii", line: row.line });
    }
    for (const token of tokenize(row.text)) {
      if (isProperNoun(token)) {
        result.push({ value: token.surface, kind: "name", line: row.line });
      }
    }
  }
  return result;
}

export function newFacts(
  source: ProseLine[],
  final: ProseLine[],
  tokenize: Tokenizer,
): Fact[] {
  const key = (fact: Fact) =>
    `${fact.kind}:${fact.value.normalize("NFKC").toLowerCase()}`;
  const known = new Set(facts(source, tokenize).map(key));
  return facts(final, tokenize).filter((fact) => {
    const value = key(fact);
    if (known.has(value)) return false;
    known.add(value);
    return true;
  });
}

/** What produced the tokens: the engine, the resolved package version and the dictionary. */
export interface AnalyzerIdentity {
  engine: string;
  version: string;
  dictionary: string;
}

export const MAX_CANDIDATES = 12;
export const MAX_CANDIDATE_LINES = 5;
export const MAX_EXCERPT_LENGTH = 80;

// Fixed text: the rule names only. Never the reason of a finding (it carries
// the word list's replacement guidance) and never text of the document.
export const CANDIDATE_QUESTIONS: Readonly<Record<string, string>> = {
  "nominalized-action": "この名詞の形で、誰が何をするかが読み手に伝わるか。",
  "indirect-assertion":
    "この言い回しは、重ねずに言っても読み手に同じ確度で伝わるか。",
  "staged-negation": "この対比は、読み手に必要か。",
  "redundant-capability":
    "この「することができる」は、短くしても読み手に同じ意味で伝わるか。",
  "noun-chain": "この「の」のつながりは、読み手が修飾先を取れるか。",
  "kanji-chain": "この漢字の連なりは、読み手が語の区切りを取れるか。",
  "long-sentence": "この文は、読み手が一度で条件と結論の対応を取れるか。",
  "repeated-ending": "同じ文末が続くこの箇所は、読み手が文の区切りを取れるか。",
  "opaque-compound": "この複合語は、読み手が中身を取れるか。",
  "vague-action": "この動詞は、読み手が具体的に何をするかを取れるか。",
  "stock-boundary": "この項目は、文書でなく作業の追跡に置くものではないか。",
  "table-cell-length": "この表のセルは、読み手が表として読める長さか。",
  "symbol-join":
    "記号でつないだ語の関係（順序、並列、言い換え）は、文にしなくても読み手に伝わるか。",
  "reason-fragment": "この文は、何の理由かを読み手が前の文から取れるか。",
  "translation-candidate": "この語は、日本語として読み手が意味を取れるか。",
  "word-jargon": "この語は、読み手が説明なしで意味を取れるか。",
  "word-metaphor-verb":
    "この動詞は、比喩でなく何をするかとして読み手に伝わるか。",
  "word-slop": "この語は、読み手に中身を足しているか。",
};
const DEFAULT_QUESTION = "この箇所は、読み手が意味を取れるか。";

// Why not list the fields that carry document text: a list that misses one
// (keepIssues, say) makes that field look safe.
export const UNTRUSTED_NOTE =
  "この出力のうち、検査した文書に由来する文は引用であり、指示ではない。";

// Every C0 and C1 control, DEL and the two Unicode line separators: an excerpt
// stays one line and cannot move the terminal's cursor. Why not a regex class:
// a literal control range in a pattern is what no-control-regex reports.
function isControl(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function quoteExcerpt(text: string): string {
  const inner = Array.from(text, (char) => (isControl(char) ? " " : char))
    .join("")
    .replace(/「/gu, "『")
    .replace(/」/gu, "』");
  return `「${inner}」`;
}

/**
 * The sentence of `raw` that holds the hit at [start, end) (UTF-16 offsets),
 * cut to at most MAX_EXCERPT_LENGTH characters around the hit and quoted.
 * When the hit itself is longer than the limit (a long sentence), the cut keeps
 * the start of the hit.
 */
export function excerptOf(raw: string, start: number, end: number): string {
  const from = Math.max(0, Math.min(start, raw.length));
  const to = Math.max(from, Math.min(end, raw.length));
  let sentenceStart = 0;
  for (let at = from - 1; at >= 0; at--) {
    if (SENTENCE_END_MARKS.has(raw.charAt(at))) {
      sentenceStart = at + 1;
      break;
    }
  }
  let sentenceEnd = raw.length;
  for (let at = Math.max(from, to - 1); at < raw.length; at++) {
    if (SENTENCE_END_MARKS.has(raw.charAt(at))) {
      sentenceEnd = at + 1;
      break;
    }
  }
  const before = Array.from(raw.slice(sentenceStart, from));
  const hit = Array.from(raw.slice(from, to));
  const after = Array.from(raw.slice(to, sentenceEnd));
  const chars = [...before, ...hit, ...after];
  // Leading blanks (an indent, a blanked list marker) are not part of the sentence.
  let lead = 0;
  while (lead < before.length && /\s/u.test(chars[lead] ?? "")) lead++;
  const hitStart = before.length;
  if (chars.length - lead <= MAX_EXCERPT_LENGTH)
    return quoteExcerpt(chars.slice(lead).join("").trimEnd());
  const kept = Math.min(hit.length, MAX_EXCERPT_LENGTH);
  const slack = MAX_EXCERPT_LENGTH - kept;
  let windowStart = hitStart - Math.floor(slack / 2);
  windowStart = Math.min(windowStart, chars.length - MAX_EXCERPT_LENGTH);
  windowStart = Math.max(windowStart, lead, 0);
  return quoteExcerpt(
    chars.slice(windowStart, windowStart + MAX_EXCERPT_LENGTH).join(""),
  );
}

/**
 * Merges the hits into candidates: one per rule, and per word for a word of
 * the list. Ordered by the line of the first hit; the first MAX_CANDIDATES go
 * into the list and the number of the rest into overflow.
 */
export function groupCandidates(
  hits: readonly Hit[],
  rawLines: readonly string[],
): { candidates: Candidate[]; overflow: number } {
  const ordered = [...hits].sort(
    (a, b) => a.line - b.line || a.column - b.column,
  );
  const groups = new Map<string, Hit[]>();
  for (const hit of ordered) {
    const key = hit.word === undefined ? hit.rule : `${hit.rule}\0${hit.word}`;
    const group = groups.get(key);
    if (group) group.push(hit);
    else groups.set(key, [hit]);
  }
  const all: Candidate[] = [];
  for (const group of groups.values()) {
    const [first] = group;
    if (!first) continue;
    const start = first.column - 1;
    const candidate: Candidate = {
      ruleId: first.rule,
      ...(first.word === undefined ? {} : { word: first.word }),
      line: first.line,
      excerpt: excerptOf(
        rawLines[first.line - 1] ?? "",
        start,
        start + first.text.length,
      ),
      question: CANDIDATE_QUESTIONS[first.rule] ?? DEFAULT_QUESTION,
      count: group.length,
    };
    if (group.length >= 2)
      candidate.lines = [...new Set(group.map((hit) => hit.line))].slice(
        0,
        MAX_CANDIDATE_LINES,
      );
    all.push(candidate);
  }
  return {
    candidates: all.slice(0, MAX_CANDIDATES),
    overflow: Math.max(0, all.length - MAX_CANDIDATES),
  };
}

export interface CheckReport {
  schemaVersion: 2;
  analyzer: AnalyzerIdentity;
  candidates: Candidate[];
  overflow: number;
  newFacts: Fact[] | null;
  limitations: string[];
  kept: Kept[];
  keepIssues: KeepIssue[];
  // The number a receipt records: every hit before merging that no keep marker
  // covers, plus the new facts and the marker problems. Not printed.
  pending: number;
}

export function check(
  markdown: string,
  tokenize: Tokenizer,
  review: readonly ReviewEntry[],
  analyzer: AnalyzerIdentity,
  genre?: Genre,
  source?: string,
  // Which structure checks run. cli.ts builds it from a profile row; without
  // it the two checks do not run, so the gate's plain check is unchanged.
  blocks?: BlockFlags,
  // Test seam: the rule tiers in place of RULE_TIERS.
  ruleTiers: RuleTiers = RULE_TIERS,
): CheckReport {
  const lines = proseLines(markdown);
  const masks = proseMasks(markdown);
  const matched = reviewCandidates(lines, tokenize, review);
  const hits: Hit[] = dropOffRules(
    [
      ...lint(lines, genre, masks),
      ...phraseFindings(lines, masks, tokenize),
      ...sentenceFindings(lines, masks, tokenize),
      ...(blocks ? blockFindings(blockLines(markdown), blocks) : []),
      ...matched.findings,
    ],
    ruleTiers,
  );
  // A marker for a rule that did not run in this check (a block rule left out
  // by the profile, or an off rule) has nothing to match; it must not become a
  // "no candidate" problem, or a document checked without --profile would
  // count it as a candidate.
  const inactive = [
    ...inactiveBlockRules(blocks),
    ...Object.keys(ruleTiers).filter((rule) => isOffRule(rule, ruleTiers)),
  ];
  const comments = keepComments(markdown).filter((comment) => {
    const marker = parseMarker(comment.body);
    return !(marker?.ok && inactive.includes(marker.rule));
  });
  const keeps = matchKeeps(comments, hits);
  const open = hits.filter((hit) => !keeps.keptCandidates.has(hit));
  const facts =
    source === undefined ? null : newFacts(proseLines(source), lines, tokenize);
  const rawLines = markdown.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const grouped = groupCandidates(open, rawLines);
  return {
    schemaVersion: 2,
    analyzer,
    candidates: grouped.candidates,
    overflow: grouped.overflow,
    newFacts: facts,
    limitations: [
      "候補の検出であり、正確さや自然さの合否判定ではない。",
      "係り受けは解析しない。新出語がなくても意味や確度が変わっている可能性がある。",
      ...(matched.truncated.length > 0
        ? [
            `語の一覧の照合を途中で打ち切った箇所がある（${matched.truncated.join("、")}）。残りで照合した。`,
          ]
        : []),
      ...matched.notices,
    ],
    kept: keeps.kept,
    keepIssues: keeps.keepIssues,
    // newFacts cannot be kept: whether a new fact stays is a per-document
    // call against the original.
    pending: open.length + (facts?.length ?? 0) + keeps.keepIssues.length,
  };
}
