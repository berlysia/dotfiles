// Sentence splitting, and two checks that read a sentence's shape:
//
//   symbol-join      two Japanese words joined by an arrow, a slash or a plus
//                    instead of a sentence ("調査 → 実装", "すべて/全体")
//   reason-fragment  a sentence that is only a reason ("…要るため。"), which
//                    leaves the reader to find what it is the reason for
//
// The part of speech is read through the predicates of contract.ts only.
// analyze.ts imports this module, never the other way round.
import { isAuxiliary, isNoun, isParticle, isSymbol } from "./contract.ts";
import type { Token, Tokenizer } from "./contract.ts";
import type { ProseLine, ProseMask } from "./markdown.ts";
import type { Finding } from "./types.ts";

export const SENTENCE_END_MARKS = new Set(["。", "！", "？", "!", "?"]);
const OPENING_BRACKETS = new Set(["「", "『", "（"]);
const CLOSING_BRACKETS = new Set(["」", "』", "）"]);

// One forward pass over a paragraph. The per-line regex used by `long-sentence`
// is not reused: it cuts "はい。」" into "はい。" and "」", so `last` would
// become a lone closing bracket. Sentences are sliced out of the original string
// by index and trimmed with String.prototype.trim only; a trailing-whitespace
// regex such as /\s+$/ is quadratic on long runs of spaces.
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  let offset = 0;
  let depth = 0;
  // True after a depth-0 end mark, while closers and further end marks are
  // still being absorbed into the sentence that mark ended.
  let absorbing = false;
  const cutAt = (end: number) => {
    const sentence = text.slice(start, end).trim();
    if (sentence !== "") sentences.push(sentence);
    start = end;
  };
  for (const char of text) {
    if (absorbing) {
      if (CLOSING_BRACKETS.has(char) || SENTENCE_END_MARKS.has(char)) {
        offset += char.length;
        continue;
      }
      cutAt(offset);
      absorbing = false;
    }
    if (OPENING_BRACKETS.has(char)) depth += 1;
    else if (CLOSING_BRACKETS.has(char)) depth = Math.max(0, depth - 1);
    else if (SENTENCE_END_MARKS.has(char) && depth === 0) absorbing = true;
    offset += char.length;
  }
  cutAt(text.length);
  return sentences;
}

export const SYMBOL_JOIN = "symbol-join";
export const REASON_FRAGMENT = "reason-fragment";

const SYMBOL_JOIN_REASON =
  "記号で語をつないだ箇所。語の関係（順序、並列、言い換え）を文で書けるか確認する。";
const REASON_FRAGMENT_REASON =
  "理由だけの文。何の理由かを読み手が前の文から取れるか確認する。";

const JOINERS = new Set(["→", "⇒", "←", "↔", "/", "／", "+", "＋"]);
const JOINER_CHARACTER = /[→⇒←↔/／+＋]/u;
const SLASHES = new Set(["/", "／"]);
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const DIGITS = /^[0-9０-９]+$/u;
// A gap this wide between the symbol and a word is where code was blanked:
// "`claude` / `codex`" joins no words of the prose.
const BLANKED_GAP = 2;
const MIN_FRAGMENT_LENGTH = 8;

function isJapaneseWord(token: Token | undefined): token is Token {
  return (
    token !== undefined &&
    JAPANESE.test(token.surface) &&
    !isSymbol(token) &&
    !isParticle(token) &&
    !isAuxiliary(token)
  );
}

function symbolJoins(
  row: ProseLine,
  mask: ProseMask,
  tokenize: Tokenizer,
): Finding[] {
  if (!JOINER_CHARACTER.test(row.text)) return [];
  const tokens = tokenize(row.text);
  const result: Finding[] = [];
  for (let index = 1; index + 1 < tokens.length; index++) {
    const symbol = tokens[index];
    if (symbol === undefined || !JOINERS.has(symbol.surface)) continue;
    const left = tokens[index - 1];
    const right = tokens[index + 1];
    if (!isJapaneseWord(left) || !isJapaneseWord(right)) continue;
    if (
      symbol.start - left.end >= BLANKED_GAP ||
      right.start - symbol.end >= BLANKED_GAP
    )
      continue;
    // A unit such as "30 分/日".
    const beforeLeft = tokens[index - 2];
    if (
      SLASHES.has(symbol.surface) &&
      beforeLeft !== undefined &&
      DIGITS.test(beforeLeft.surface)
    )
      continue;
    result.push({
      rule: SYMBOL_JOIN,
      line: row.line,
      column: left.start + 1,
      text: mask.raw.slice(left.start, right.end),
      reason: SYMBOL_JOIN_REASON,
    });
  }
  return result;
}

// The sentence without its closing 。, and without the emphasis marks and the
// bracketed notes ("（ADR-0077）") before it; undefined when it does not end
// in 。 (a list item without one, or a sentence that ends inside 「」).
function bodyOf(sentence: string): string | undefined {
  if (!sentence.endsWith("。")) return undefined;
  let body = sentence.slice(0, -1);
  for (;;) {
    const before = body;
    body = body
      .trimEnd()
      .replace(/[*_~]+$/u, "")
      .replace(/[（(][^（()）]*[）)]$/u, "");
    if (body === before) return body;
  }
}

interface Block {
  // Each line with its mask and the offset in `text` where it begins.
  parts: Array<{ row: ProseLine; mask: ProseMask; start: number }>;
  text: string;
}

// A paragraph's lines joined by newlines, or one list item. Quoted lines are
// left out: a quotation is someone else's wording.
function blocksOf(
  lines: readonly ProseLine[],
  masks: readonly ProseMask[],
): Block[] {
  const blocks: Block[] = [];
  let open: Block | undefined;
  for (const [index, row] of lines.entries()) {
    const mask = masks[index];
    if (mask === undefined || mask.line !== row.line)
      throw new Error("行の一覧と範囲の一覧が対応しません。");
    if (mask.quote || (row.kind !== "paragraph" && row.kind !== "list")) {
      open = undefined;
      continue;
    }
    const previous = open?.parts.at(-1)?.row;
    if (
      open !== undefined &&
      row.kind === "paragraph" &&
      previous?.kind === "paragraph" &&
      previous.line + 1 === row.line
    ) {
      open.parts.push({ row, mask, start: open.text.length + 1 });
      open.text += `\n${row.text}`;
      continue;
    }
    open = { parts: [{ row, mask, start: 0 }], text: row.text };
    blocks.push(open);
  }
  return blocks;
}

function reasonFragments(block: Block, tokenize: Tokenizer): Finding[] {
  const result: Finding[] = [];
  let cursor = 0;
  for (const sentence of splitSentences(block.text)) {
    // splitSentences slices in order and only trims, so each sentence is found
    // at or after the end of the one before.
    const at = block.text.indexOf(sentence, cursor);
    cursor = at + sentence.length;
    const body = bodyOf(sentence);
    if (body === undefined || !body.endsWith("ため")) continue;
    if ([...body].length < MIN_FRAGMENT_LENGTH) continue;
    const last = tokenize(body).at(-1);
    if (last?.surface !== "ため" || last.end !== body.length || !isNoun(last))
      continue;
    const offset = at + body.length - "ため".length;
    // The last line that begins at or before the ため: the one holding it.
    const part = block.parts.findLast((item) => item.start <= offset);
    if (part === undefined) continue;
    result.push({
      rule: REASON_FRAGMENT,
      line: part.row.line,
      column: offset - part.start + 1,
      text: "ため",
      reason: REASON_FRAGMENT_REASON,
    });
  }
  return result;
}

/**
 * Both checks over paragraphs and list items. `masks` is proseMasks() of the
 * same markdown as `lines`, entry for entry. Headings, tables and quoted lines
 * are not read; text blanked out of the prose (code, URLs) is no word.
 */
export function sentenceFindings(
  lines: readonly ProseLine[],
  masks: readonly ProseMask[],
  tokenize: Tokenizer,
): Finding[] {
  const result: Finding[] = [];
  for (const block of blocksOf(lines, masks)) {
    for (const { row, mask } of block.parts)
      result.push(...symbolJoins(row, mask, tokenize));
    result.push(...reasonFragments(block, tokenize));
  }
  return result;
}
