import { KnowledgeError, type ExtraScalarValue } from "./types.ts";

// Parity with home/dot_claude/hooks/lib/{invisible-chars,redact-secrets,key-like}.ts
// Verified by tests/agent-knowledge-lint.test.ts.
export const INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u115f\u1160\u200b-\u200f\u202a-\u202e\u2060-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

export const DEFAULT_REDACT_PATTERNS: readonly RegExp[] = [
  /sk-(?:ant-)?[A-Za-z0-9_-]{20,}/,
  /xox[abprs]-[\w-]{10,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /npm_[A-Za-z0-9]{36}/,
  /glpat-[A-Za-z0-9_-]{20,64}/,
  /(?<=:\/\/)[^\s/@:]+:[^\s/@]+(?=@)/,
  /eyJ[\w-]+\.[\w-]+\.[\w-]+/,
  /-----BEGIN (?:[A-Z ]*)?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]*)?PRIVATE KEY-----/,
  /Authorization:\s*Bearer\s+\S+/i,
  /^[A-Z][A-Z0-9_]{2,}=\S+$/m,
];

export const COMPACTION_EXTRA_PATTERNS: readonly RegExp[] = [
  /["']?\b(?:api[_-]?key|secret|token|password|passwd)\b["']?\s*[:=]\s*(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'|\S{1,200})/i,
  /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)[A-Za-z0-9_]*\s*=\s*\S{1,200}/i,
  /(?:Authorization|Cookie|Set-Cookie):[^\n]{1,400}/i,
];

const KEY_LIKE = /[A-Za-z0-9+/=_-]{32,}/g;

export function containsKeyLike(text: string): boolean {
  for (const token of text.match(KEY_LIKE) ?? []) {
    if (/[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9]/.test(token)) {
      return true;
    }
  }
  return false;
}

export const MAX_TITLE_CHARS = 120;
export const MAX_REASON_CHARS = 200;
export const MAX_BODY_BYTES = 65_536;
export const MAX_CODE_BLOCK_BYTES = 8_192;
export const MAX_CODE_BLOCK_LINES = 150;

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export function findDisallowedInvisibleChar(
  text: string,
  options: { allowNewlines: boolean },
): string | null {
  for (const candidate of [text, text.normalize("NFKC")]) {
    const matches = candidate.match(INVISIBLE);
    if (!matches) continue;
    for (const ch of matches) {
      if (options.allowNewlines && (ch === "\n" || ch === "\t")) continue;
      return ch;
    }
  }
  return null;
}

export function detectSecret(text: string): string | null {
  const normalized = text.normalize("NFKC");
  for (const pattern of DEFAULT_REDACT_PATTERNS) {
    if (pattern.test(normalized)) {
      return "secret-pattern";
    }
  }
  for (const pattern of COMPACTION_EXTRA_PATTERNS) {
    if (pattern.test(normalized)) {
      return "secret-assignment";
    }
  }
  if (containsKeyLike(normalized)) {
    return "key-like-token";
  }
  return null;
}

export function checkOversizedCodeBlocks(
  body: string,
): { reason: string; bytes: number; lines: number } | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let blockLines: string[] = [];

  const checkBlock = () => {
    const content = blockLines.join("\n");
    const bytes = utf8ByteLength(content);
    if (
      bytes > MAX_CODE_BLOCK_BYTES ||
      blockLines.length > MAX_CODE_BLOCK_LINES
    ) {
      return {
        reason: "oversized-code-block",
        bytes,
        lines: blockLines.length,
      };
    }
    return null;
  };

  for (const line of lines) {
    if (activeFenceChar === null) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const fence = openMatch[1] ?? "";
        const info = openMatch[2] ?? "";
        const ch = fence[0] === "`" ? "`" : "~";
        // CommonMark: backtick fence info string cannot contain backticks
        if (ch === "`" && info.includes("`")) continue;
        activeFenceChar = ch;
        activeFenceLen = fence.length;
        blockLines = [];
      }
    } else {
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        (closeMatch[1] ?? "")[0] === activeFenceChar &&
        (closeMatch[1] ?? "").length >= activeFenceLen
      ) {
        const oversized = checkBlock();
        if (oversized !== null) return oversized;
        activeFenceChar = null;
        activeFenceLen = 0;
        blockLines = [];
      } else {
        blockLines.push(line);
      }
    }
  }

  if (activeFenceChar !== null) {
    const oversized = checkBlock();
    if (oversized !== null) return oversized;
  }
  return null;
}

export function validateTitleText(title: string): string {
  if (findDisallowedInvisibleChar(title, { allowNewlines: false }) !== null) {
    throw new KnowledgeError(
      1,
      "invisible-char",
      "Title contains disallowed control or invisible characters",
    );
  }
  const normalized = title.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (normalized.length === 0 || normalized.length > MAX_TITLE_CHARS) {
    throw new KnowledgeError(
      1,
      "invalid-title-length",
      `Title length must be 1..${MAX_TITLE_CHARS} characters after NFKC normalization`,
    );
  }
  const secret = detectSecret(title);
  if (secret !== null) {
    throw new KnowledgeError(
      1,
      secret,
      `Title rejected by security check (${secret})`,
    );
  }
  return normalized;
}

export function validateReasonText(reason: string): string {
  if (findDisallowedInvisibleChar(reason, { allowNewlines: false }) !== null) {
    throw new KnowledgeError(
      1,
      "invisible-char",
      "Reason contains disallowed control or invisible characters",
    );
  }
  const normalized = reason.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (normalized.length === 0 || normalized.length > MAX_REASON_CHARS) {
    throw new KnowledgeError(
      1,
      "invalid-reason-length",
      `Reason length must be 1..${MAX_REASON_CHARS} characters after NFKC normalization`,
    );
  }
  const secret = detectSecret(reason);
  if (secret !== null) {
    throw new KnowledgeError(
      1,
      secret,
      `Reason rejected by security check (${secret})`,
    );
  }
  return normalized;
}

export function validateBodyText(body: string): string {
  const normalizedLf = body.replace(/\r\n/g, "\n");
  if (normalizedLf.includes("\r")) {
    throw new KnowledgeError(
      1,
      "invisible-char",
      "Body contains stray CR characters",
    );
  }
  if (utf8ByteLength(normalizedLf) > MAX_BODY_BYTES) {
    throw new KnowledgeError(
      1,
      "body-too-large",
      `Body exceeds maximum ${MAX_BODY_BYTES} UTF-8 bytes`,
    );
  }
  if (
    findDisallowedInvisibleChar(normalizedLf, { allowNewlines: true }) !== null
  ) {
    throw new KnowledgeError(
      1,
      "invisible-char",
      "Body contains disallowed control or invisible characters",
    );
  }
  const secret = detectSecret(normalizedLf);
  if (secret !== null) {
    throw new KnowledgeError(
      1,
      secret,
      `Body rejected by security check (${secret})`,
    );
  }
  const oversized = checkOversizedCodeBlocks(normalizedLf);
  if (oversized !== null) {
    throw new KnowledgeError(
      1,
      oversized.reason,
      `Single fenced code block exceeds limit (${oversized.bytes} bytes, ${oversized.lines} lines)`,
    );
  }
  return normalizedLf;
}

const EXTRA_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,79}$/;

export function validateExtraScalarValue(
  key: string,
  value: ExtraScalarValue,
): void {
  if (!EXTRA_KEY_RE.test(key)) {
    throw new KnowledgeError(
      1,
      "invalid-extra-key",
      `Invalid frontmatter key: ${key}`,
    );
  }
  if (typeof value === "string") {
    if (findDisallowedInvisibleChar(value, { allowNewlines: false }) !== null) {
      throw new KnowledgeError(
        1,
        "invisible-char",
        `Frontmatter field ${key} contains disallowed characters`,
      );
    }
    const secret = detectSecret(value);
    if (secret !== null) {
      throw new KnowledgeError(
        1,
        secret,
        `Frontmatter field ${key} rejected by security check (${secret})`,
      );
    }
  }
}
