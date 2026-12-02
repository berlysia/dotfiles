import { KnowledgeError } from "./types.ts";

export const MAX_QUERY_CHARS = 512;
export const MAX_QUERY_TERMS = 16;

const JA_WORD_SEGMENTER = new Intl.Segmenter("ja", { granularity: "word" });

export function segmentWords(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const words: string[] = [];
  for (const segment of JA_WORD_SEGMENTER.segment(normalized)) {
    if (!segment.isWordLike) continue;
    const trimmed = segment.segment.trim();
    if (trimmed.length > 0) {
      words.push(trimmed);
    }
  }
  return words;
}

export function segmentForFts(text: string): string {
  return segmentWords(text).join(" ");
}

export function buildFtsMatchQuery(rawQuery: string): {
  terms: readonly string[];
  ftsQuery: string;
} {
  if (rawQuery.length === 0 || rawQuery.length > MAX_QUERY_CHARS) {
    throw new KnowledgeError(
      1,
      "invalid-query",
      `Query must be 1..${MAX_QUERY_CHARS} characters (got ${rawQuery.length})`,
    );
  }
  const terms = segmentWords(rawQuery);
  if (terms.length === 0 || terms.length > MAX_QUERY_TERMS) {
    throw new KnowledgeError(
      1,
      "invalid-query",
      `Query must contain 1..${MAX_QUERY_TERMS} searchable terms (got ${terms.length})`,
    );
  }
  const ftsQuery = terms
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(" ");
  return { terms, ftsQuery };
}
