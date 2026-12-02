import { isValidRepoKey, keyToRepoSlug } from "./repo-key.ts";
import {
  KnowledgeError,
  type Category,
  type ParsedScope,
  type Status,
} from "./types.ts";

export const ARCHIVE_PREFIX = "99_archive/";
export const THINKING_PREFIX = "95_thinking/";

const NOTE_ID_RE = /^[a-z0-9][a-z0-9-]{2,79}$/;
const GROUP_NAME_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DEFAULT_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/;

export function isValidNoteId(id: string): boolean {
  return NOTE_ID_RE.test(id);
}

export function isValidGroupName(name: string): boolean {
  return GROUP_NAME_RE.test(name);
}

export function isValidTag(tag: string): boolean {
  return TAG_RE.test(tag);
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function isValidDefaultBranch(branch: string): boolean {
  if (!DEFAULT_BRANCH_RE.test(branch)) return false;
  if (
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("^") ||
    branch.includes("~") ||
    branch.includes(":") ||
    branch.includes("//") ||
    branch.endsWith(".lock") ||
    branch.endsWith("/")
  ) {
    return false;
  }
  for (const seg of branch.split("/")) {
    if (
      seg.length === 0 ||
      seg.startsWith(".") ||
      seg.endsWith(".") ||
      seg.endsWith(".lock")
    ) {
      return false;
    }
  }
  return true;
}

export function isValidCommitSha(sha: string): boolean {
  return COMMIT_SHA_RE.test(sha);
}

export function isValidRepoPath(repoPath: string): boolean {
  if (repoPath.length === 0 || repoPath.length > 512) return false;
  if (repoPath.startsWith("/") || repoPath.endsWith("/")) return false;
  if (repoPath.includes("\\")) return false;
  // Block Git pathspec magic syntax like `:(glob)src/**` or `(top)`
  if (repoPath.startsWith(":") || repoPath.startsWith("(")) return false;
  for (let i = 0; i < repoPath.length; i++) {
    const code = repoPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const segments = repoPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") return false;
  }
  return true;
}

export function parseScope(scope: string): ParsedScope | null {
  if (scope === "global") return { kind: "global" };
  if (scope.startsWith("group:")) {
    const name = scope.slice("group:".length);
    return isValidGroupName(name) ? { kind: "group", name } : null;
  }
  if (scope.startsWith("project:")) {
    const repoKey = scope.slice("project:".length);
    return isValidRepoKey(repoKey) ? { kind: "project", repoKey } : null;
  }
  return null;
}

const NON_THINKING_DIRS: Record<Exclude<Category, "thinking">, string> = {
  domain: "domain",
  architecture: "architecture",
  runbook: "runbooks",
};

export function expectedBaseRelPath(input: {
  scope: string;
  category: Category;
  id: string;
}): string {
  const parsedScope = parseScope(input.scope);
  if (parsedScope === null) {
    throw new KnowledgeError(
      1,
      "invalid-scope",
      `Invalid scope: ${input.scope}`,
    );
  }
  if (!isValidNoteId(input.id)) {
    throw new KnowledgeError(1, "invalid-id", `Invalid note id: ${input.id}`);
  }
  if (input.category === "thinking") {
    return `${THINKING_PREFIX}${input.id}.md`;
  }
  const dir = NON_THINKING_DIRS[input.category];
  switch (parsedScope.kind) {
    case "global":
      return `global/${dir}/${input.id}.md`;
    case "group":
      return `groups/${parsedScope.name}/${dir}/${input.id}.md`;
    case "project":
      return `projects/${keyToRepoSlug(parsedScope.repoKey)}/${dir}/${input.id}.md`;
  }
}

export function resolveNoteRelPath(input: {
  scope: string;
  category: Category;
  status: Status;
  id: string;
}): string {
  const base = expectedBaseRelPath(input);
  if (input.status === "draft") {
    if (input.category !== "thinking") {
      throw new KnowledgeError(
        1,
        "invalid-status-category",
        "draft status is only allowed for category: thinking",
      );
    }
    return base;
  }
  if (input.status === "active" || input.status === "stale") {
    if (input.category === "thinking") {
      throw new KnowledgeError(
        1,
        "invalid-status-category",
        `status ${input.status} is not allowed for category: thinking`,
      );
    }
    return base;
  }
  return `${ARCHIVE_PREFIX}${base}`;
}

export function isArchiveRelPath(relPath: string): boolean {
  return relPath.startsWith(ARCHIVE_PREFIX);
}

export function archiveRelPathFor(relPath: string): string {
  if (isArchiveRelPath(relPath)) {
    throw new KnowledgeError(
      1,
      "already-archived",
      `Path is already under ${ARCHIVE_PREFIX}: ${relPath}`,
    );
  }
  return `${ARCHIVE_PREFIX}${relPath}`;
}

export function isVaultNoteRelPath(relPath: string): boolean {
  if (!relPath.endsWith(".md")) return false;
  return relPath !== "AGENTS.md";
}
