import { createHash } from "node:crypto";
import {
  formatSafeOneLineSummary,
  frameUntrustedData,
} from "./output-frame.ts";
import { isValidRepoPath } from "./paths.ts";
import { INVISIBLE } from "./security.ts";
import type { Category, FreshnessPathStatus, Status } from "./types.ts";

export const HOOK_READERS = ["claude", "codex", "agy"] as const;
export type HookReader = (typeof HOOK_READERS)[number];

export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const SESSION_START_MAX_ITEMS = 12;
export const SESSION_START_MAX_BYTES = 2048;
export const PRE_TOOL_USE_MAX_ITEMS = 3;
export const PRE_TOOL_USE_MAX_BYTES = 1024;
export const PRE_TOOL_USE_SESSION_CAP = 12;
export const MAX_HOOK_PATHS = 64;
export const MAX_EXPANDED_PATH_CANDIDATES = 256;

export const PULL_HINT_LINE =
  "Details: knowledge_get(id) / agent-knowledge get <id>";

const UTF8_ENCODER = new TextEncoder();
const UNEXPECTED_CONTROL_RE =
  /[\r\t\u0000-\u0009\u000b-\u001f\u007f\u2800\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

export type HookIndexCandidate = {
  id: string;
  title: string;
  scope: string;
  category: Category;
  status: Status;
  freshnessStatuses: readonly FreshnessPathStatus[];
};

export type HookFormattedOutput = {
  framed: string;
  nonce: string;
  emittedIds: readonly string[];
};

export function isValidHookReader(value: unknown): value is HookReader {
  return (
    typeof value === "string" &&
    (HOOK_READERS as readonly string[]).includes(value)
  );
}

export function isValidHookSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_RE.test(value);
}

function hasControlCharsOrBackslash(text: string): boolean {
  if (text.includes("\\")) return true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeAbsolutePosix(absPath: string): string | null {
  if (!absPath.startsWith("/") || hasControlCharsOrBackslash(absPath)) {
    return null;
  }
  const stack: string[] = [];
  for (const part of absPath.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return `/${stack.join("/")}`;
}

function normalizeLexicalRelative(
  baseAbs: string,
  relPath: string,
): string | null {
  if (relPath === "" || hasControlCharsOrBackslash(relPath)) return null;
  if (relPath.startsWith("/")) {
    return normalizeAbsolutePosix(relPath);
  }
  return normalizeAbsolutePosix(`${baseAbs}/${relPath}`);
}

export function normalizeHookRepoPaths(
  rawPaths: readonly string[],
  toplevel: string,
  cwd: string,
): string[] {
  const topNorm = normalizeAbsolutePosix(toplevel);
  const cwdNorm = normalizeAbsolutePosix(cwd);
  if (topNorm === null || cwdNorm === null) return [];

  const topPrefix = topNorm === "/" ? "/" : `${topNorm}/`;
  const result: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawPaths) {
    if (result.length >= MAX_HOOK_PATHS) break;
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) {
      continue;
    }
    const resolved = normalizeLexicalRelative(cwdNorm, raw);
    if (resolved === null) continue;
    if (!resolved.startsWith(topPrefix)) continue;

    const repoRel = resolved.slice(topPrefix.length);
    if (!isValidRepoPath(repoRel) || seen.has(repoRel)) continue;
    seen.add(repoRel);
    result.push(repoRel);
  }

  return result;
}

export function expandAncestorPaths(repoPaths: readonly string[]): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const repoPath of repoPaths) {
    if (!isValidRepoPath(repoPath)) continue;
    const segments = repoPath.split("/");
    for (let len = segments.length; len >= 1; len -= 1) {
      const candidate = segments.slice(0, len).join("/");
      if (!seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
        if (candidates.length >= MAX_EXPANDED_PATH_CANDIDATES) {
          return candidates;
        }
      }
    }
  }

  return candidates;
}

export function deriveHookStateFileName(
  sessionId: string,
  agentId?: string,
): string | null {
  if (!isValidHookSessionId(sessionId)) return null;
  if (agentId === undefined) {
    return `${sessionId}.jsonl`;
  }
  if (!isValidHookSessionId(agentId)) return null;
  const agentHash = createHash("sha256")
    .update(agentId, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `${sessionId}--${agentHash}.jsonl`;
}

function buildFreshnessTag(
  candidate: HookIndexCandidate,
  includeStaleTag: boolean,
): string | null {
  if (includeStaleTag && candidate.status === "stale") {
    return "[stale]";
  }
  if (candidate.freshnessStatuses.includes("missing")) return "[missing]";
  if (candidate.freshnessStatuses.includes("unknown")) return "[unknown]";
  if (candidate.freshnessStatuses.includes("dirty")) return "[dirty]";
  return null;
}

function assertCleanPayloadLines(lines: readonly string[]): boolean {
  for (const line of lines) {
    if (/[\r\n\t]/.test(line)) return false;
    INVISIBLE.lastIndex = 0;
    if (INVISIBLE.test(line)) return false;
    UNEXPECTED_CONTROL_RE.lastIndex = 0;
    if (UNEXPECTED_CONTROL_RE.test(line)) return false;
  }
  return true;
}

function buildSingleLineFramedAttempt(
  subset: readonly HookIndexCandidate[],
  perLineMaxBytes: number,
  maxBytes: number,
  includeStaleTag: boolean,
  nonce?: string,
): HookFormattedOutput | null {
  const renderedLines: string[] = [];
  const emittedIds: string[] = [];

  for (const item of subset) {
    const tag = buildFreshnessTag(item, includeStaleTag);
    const parts = [
      `[${item.id}]`,
      item.title,
      `(${item.scope}/${item.category})`,
      ...(tag !== null ? [tag] : []),
    ];
    const summary = formatSafeOneLineSummary(parts, perLineMaxBytes);
    if (summary.length === 0) continue;
    renderedLines.push(`- ${summary}`);
    emittedIds.push(item.id);
  }

  if (renderedLines.length === 0) return null;
  if (!assertCleanPayloadLines(renderedLines)) return null;

  const inner = `${renderedLines.join("\n")}\n${PULL_HINT_LINE}`;
  const { framed, nonce: resolvedNonce } = frameUntrustedData(inner, nonce);
  if (UTF8_ENCODER.encode(framed).byteLength > maxBytes) {
    return null;
  }
  return { framed, nonce: resolvedNonce, emittedIds };
}

function formatBoundedIndex(
  items: readonly HookIndexCandidate[],
  maxItems: number,
  maxBytes: number,
  includeStaleTag: boolean,
  nonce?: string,
): HookFormattedOutput | null {
  if (items.length === 0) return null;

  const capped = items.slice(0, maxItems);
  const sampleFramed = frameUntrustedData(
    PULL_HINT_LINE,
    nonce ?? "0000000000000000",
  ).framed;
  const frameOverheadBytes = UTF8_ENCODER.encode(sampleFramed).byteLength;
  const availableForLines = maxBytes - frameOverheadBytes;
  if (availableForLines < 35) return null;

  for (let count = capped.length; count >= 1; count -= 1) {
    const subset = capped.slice(0, count);
    const rawBudget = Math.floor(availableForLines / count) - 3;
    const perLineMaxBytes = Math.min(
      availableForLines - 3,
      Math.min(256, Math.max(64, rawBudget)),
    );

    if (perLineMaxBytes >= 32) {
      const attempt = buildSingleLineFramedAttempt(
        subset,
        perLineMaxBytes,
        maxBytes,
        includeStaleTag,
        nonce,
      );
      if (attempt !== null) return attempt;
    }

    if (count === 1) {
      const shrunkBudget = availableForLines - 3;
      if (shrunkBudget >= 32 && shrunkBudget !== perLineMaxBytes) {
        return buildSingleLineFramedAttempt(
          subset,
          shrunkBudget,
          maxBytes,
          includeStaleTag,
          nonce,
        );
      }
    }
  }

  return null;
}

export function formatSessionStartIndex(
  items: readonly HookIndexCandidate[],
  nonce?: string,
): HookFormattedOutput | null {
  return formatBoundedIndex(
    items,
    SESSION_START_MAX_ITEMS,
    SESSION_START_MAX_BYTES,
    false,
    nonce,
  );
}

export function formatPreToolUseIndex(
  items: readonly HookIndexCandidate[],
  nonce?: string,
): HookFormattedOutput | null {
  return formatBoundedIndex(
    items,
    PRE_TOOL_USE_MAX_ITEMS,
    PRE_TOOL_USE_MAX_BYTES,
    true,
    nonce,
  );
}
