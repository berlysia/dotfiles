import { randomBytes } from "node:crypto";
import { INVISIBLE } from "./security.ts";
import { KnowledgeError } from "./types.ts";

export const NONCE_RE = /^[0-9a-f]{16}$/;

const ANSI_OSC_RE = new RegExp(
  "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
  "g",
);
const ANSI_CSI_RE = new RegExp("\\u001b\\[[0-9;?]*[ -/]*[@-~]", "g");
const ANSI_C1_CSI_RE = new RegExp("\\u009b[0-9;?]*[ -/]*[@-~]", "g");
const UNICODE_CONTROL_RE =
  /[\u2800\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const BOUNDARY_MARKER_CLOSED_RE =
  /-{2,}\s*(?:BEGIN|END)\s+UNTRUSTED\s+KNOWLEDGE\s+DATA[^\n]*?-{2,}/gi;
const BOUNDARY_MARKER_PREFIX_RE =
  /-{2,}\s*(?:BEGIN|END)\s+UNTRUSTED\s+KNOWLEDGE\s+DATA(?=\s|$)/gi;
const BOUNDARY_MARKER_DETECT_RE =
  /-{2,}\s*(?:BEGIN|END)\s+UNTRUSTED\s+KNOWLEDGE\s+DATA(?=\s|$)/i;

const UTF8_ENCODER = new TextEncoder();

function truncateWithoutSplittingSurrogates(
  text: string,
  maxChars: number,
): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function neutralizeBoundaryMarkers(text: string): string {
  let current = text;
  let prev = "";
  while (current !== prev) {
    prev = current;
    current = current.replace(
      BOUNDARY_MARKER_CLOSED_RE,
      "[escaped-boundary-marker]",
    );
  }
  prev = "";
  while (current !== prev) {
    prev = current;
    current = current.replace(
      BOUNDARY_MARKER_PREFIX_RE,
      "[escaped-boundary-marker]",
    );
  }
  if (BOUNDARY_MARKER_DETECT_RE.test(current)) {
    throw new KnowledgeError(
      2,
      "sanitize-integrity-error",
      "Boundary marker survived output sanitization",
    );
  }
  return current;
}

export function sanitizeUntrustedText(
  text: string,
  options: { allowNewlines: boolean; maxChars?: number },
): string {
  let clean = text
    .replace(/\r\n/g, "\n")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_C1_CSI_RE, "");

  if (!options.allowNewlines) {
    clean = clean.replace(/[\r\n\t]+/g, " ");
  }

  clean = clean
    .replace(INVISIBLE, (ch) =>
      options.allowNewlines && ch === "\n" ? ch : "",
    )
    .replace(UNICODE_CONTROL_RE, (ch) =>
      options.allowNewlines && ch === "\n" ? ch : "",
    );

  clean = neutralizeBoundaryMarkers(clean);

  if (options.maxChars !== undefined) {
    clean = truncateWithoutSplittingSurrogates(clean, options.maxChars);
  }
  return clean;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let offset = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) return count;
    count += 1;
    offset = idx + needle.length;
  }
}

export function frameUntrustedData(
  text: string,
  nonce?: string,
): { nonce: string; framed: string } {
  let resolvedNonce: string;
  if (nonce !== undefined) {
    if (!NONCE_RE.test(nonce)) {
      throw new KnowledgeError(
        1,
        "invalid-nonce",
        "Nonce must be 16 lowercase hexadecimal characters",
      );
    }
    resolvedNonce = nonce;
  } else {
    resolvedNonce = randomBytes(8).toString("hex");
  }

  const clean = sanitizeUntrustedText(text, { allowNewlines: true });
  const begin = `--- BEGIN UNTRUSTED KNOWLEDGE DATA ${resolvedNonce} ---`;
  const end = `--- END UNTRUSTED KNOWLEDGE DATA ${resolvedNonce} ---`;
  const framed = `${begin}\n${clean}\n${end}`;

  if (
    countOccurrences(framed, begin) !== 1 ||
    countOccurrences(framed, end) !== 1
  ) {
    throw new KnowledgeError(
      2,
      "frame-integrity-error",
      "Framed output failed boundary marker uniqueness check",
    );
  }
  return { nonce: resolvedNonce, framed };
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (UTF8_ENCODER.encode(text).byteLength <= maxBytes) return text;

  let usedBytes = 0;
  let result = "";
  for (const ch of text) {
    const chBytes = UTF8_ENCODER.encode(ch).byteLength;
    if (usedBytes + chBytes > maxBytes) break;
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}

export function formatSafeOneLineSummary(
  parts: readonly string[],
  maxBytes: number,
): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new KnowledgeError(
      1,
      "invalid-max-bytes",
      `maxBytes must be a non-negative integer (got ${maxBytes})`,
    );
  }

  const sanitizedParts = parts
    .map((part) =>
      sanitizeUntrustedText(part, { allowNewlines: false })
        .replace(/ +/g, " ")
        .trim(),
    )
    .filter((part) => part.length > 0);

  const joined = sanitizedParts.join(" | ");
  const truncated = truncateUtf8ToBytes(joined, maxBytes).trimEnd();
  if (/[\n\r\t]/.test(truncated)) {
    throw new KnowledgeError(
      2,
      "one-line-integrity-error",
      "One-line summary still contains forbidden whitespace control characters",
    );
  }
  if (UTF8_ENCODER.encode(truncated).byteLength > maxBytes) {
    throw new KnowledgeError(
      2,
      "one-line-integrity-error",
      "One-line summary exceeded maxBytes after truncation",
    );
  }
  return truncated;
}
