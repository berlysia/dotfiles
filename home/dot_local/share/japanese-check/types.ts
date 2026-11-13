// 検査器とゲートが共有する、型と値の列挙。import は持たない。

export const GENRES = ["tech", "business", "essay"] as const;
export const STRUCTURES = ["business", "book", "keep", "caller"] as const;
export const READERS = ["adhd"] as const;

export type Genre = (typeof GENRES)[number];
export type Structure = (typeof STRUCTURES)[number];
export type Reader = (typeof READERS)[number];

// One candidate a check reports: a line, a 1-based UTF-16 column and the text
// of the range. It lives here so that analyze.ts and phrases.ts both read it
// without importing each other.
export interface Finding {
  rule: string;
  line: number;
  column: number;
  text: string;
  reason: string;
}

// One entry of check's `candidates`: the hits of one rule (and, for a word of
// the word list, one word) merged into one item. Only `excerpt` carries text of
// the document; `word` is the list's own word, never the document's spelling.
export interface Candidate {
  ruleId: string;
  word?: string;
  line: number;
  excerpt: string;
  question: string;
  count: number;
  lines?: number[];
}
