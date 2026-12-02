import { parseFrontmatter } from "./frontmatter.ts";
import {
  ARCHIVE_PREFIX,
  THINKING_PREFIX,
  isArchiveRelPath,
  isValidCommitSha,
  isValidIsoDate,
  isValidNoteId,
  isValidRepoPath,
  isValidTag,
  parseScope,
  resolveNoteRelPath,
} from "./paths.ts";
import { isValidRepoKey } from "./repo-key.ts";
import {
  validateBodyText,
  validateExtraScalarValue,
  validateReasonText,
  validateTitleText,
} from "./security.ts";
import {
  KnowledgeError,
  type LintIssue,
  type ParsedNote,
  type VaultNoteRecord,
} from "./types.ts";

export const MAX_TAGS = 16;
export const MAX_RELATED_TARGETS = 16;
export const MAX_TARGET_PATHS = 64;

function stripCodeSpansForLinks(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const proseLines: string[] = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    if (activeFenceChar === null) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const fence = openMatch[1] ?? "";
        const info = openMatch[2] ?? "";
        const ch = fence[0] === "`" ? "`" : "~";
        if (!(ch === "`" && info.includes("`"))) {
          activeFenceChar = ch;
          activeFenceLen = fence.length;
          continue;
        }
      }
      proseLines.push(line);
    } else {
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        (closeMatch[1] ?? "")[0] === activeFenceChar &&
        (closeMatch[1] ?? "").length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }
  }

  let withoutInline = "";
  const joined = proseLines.join("\n");
  let i = 0;
  while (i < joined.length) {
    if (joined[i] !== "`") {
      withoutInline += joined[i];
      i += 1;
      continue;
    }
    let tickCount = 0;
    while (i + tickCount < joined.length && joined[i + tickCount] === "`") {
      tickCount += 1;
    }
    const closer = "`".repeat(tickCount);
    const closeIdx = joined.indexOf(closer, i + tickCount);
    if (closeIdx === -1) {
      withoutInline += joined.slice(i, i + tickCount);
      i += tickCount;
    } else {
      let exactClose = closeIdx;
      while (exactClose !== -1) {
        const after = exactClose + tickCount;
        if (joined[after] !== "`") break;
        const nextOpen = joined.indexOf(closer, after + 1);
        exactClose = nextOpen;
      }
      if (exactClose === -1) {
        withoutInline += joined.slice(i, i + tickCount);
        i += tickCount;
      } else {
        withoutInline += " ";
        i = exactClose + tickCount;
      }
    }
  }
  return withoutInline;
}

export function extractWikiLinks(body: string): string[] {
  const cleaned = stripCodeSpansForLinks(body);
  const seen = new Set<string>();
  const links: string[] = [];
  for (const match of cleaned.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
    const target = (match[1] ?? "").trim();
    if (target.length === 0) continue;
    if (!seen.has(target)) {
      seen.add(target);
      links.push(target);
    }
  }
  return links;
}

function captureError(
  issues: LintIssue[],
  relPath: string,
  fn: () => void,
  id?: string,
  fallbackCode = "validation-error",
): void {
  try {
    fn();
  } catch (error) {
    if (error instanceof KnowledgeError) {
      issues.push({
        relPath,
        code: error.code,
        message: error.message,
        ...(id !== undefined ? { id } : {}),
      });
    } else {
      issues.push({
        relPath,
        code: fallbackCode,
        message: error instanceof Error ? error.message : String(error),
        ...(id !== undefined ? { id } : {}),
      });
    }
  }
}

export function validateSingleNote(
  relPath: string,
  raw: string,
): { parsed?: ParsedNote; issues: LintIssue[] } {
  const issues: LintIssue[] = [];
  let parsed: ParsedNote;
  try {
    parsed = parseFrontmatter(raw);
  } catch (error) {
    if (error instanceof KnowledgeError) {
      issues.push({ relPath, code: error.code, message: error.message });
    } else {
      issues.push({
        relPath,
        code: "invalid-frontmatter",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return { issues };
  }

  const fm = parsed.frontmatter;
  const id = fm.id;

  if (!isValidNoteId(id)) {
    issues.push({
      relPath,
      id,
      code: "invalid-id",
      message: `Invalid note id: ${id}`,
    });
  }

  captureError(
    issues,
    relPath,
    () => {
      validateTitleText(fm.title);
    },
    id,
  );

  if (parseScope(fm.scope) === null) {
    issues.push({
      relPath,
      id,
      code: "invalid-scope",
      message: `Invalid scope: ${fm.scope}`,
    });
  }

  for (const [dateField, dateValue] of [
    ["created", fm.created],
    ["updated", fm.updated],
    ["verified_at", fm.verified_at],
  ] as const) {
    if (!isValidIsoDate(dateValue)) {
      issues.push({
        relPath,
        id,
        code: "invalid-date",
        message: `Field ${dateField} is not a valid YYYY-MM-DD date: ${dateValue}`,
      });
    }
  }

  if (fm.tags.length > MAX_TAGS) {
    issues.push({
      relPath,
      id,
      code: "too-many-tags",
      message: `tags exceeds limit of ${MAX_TAGS}`,
    });
  }
  for (const tag of fm.tags) {
    if (!isValidTag(tag)) {
      issues.push({
        relPath,
        id,
        code: "invalid-tag",
        message: `Invalid tag: ${tag}`,
      });
    }
  }

  if (fm.related_targets.length > MAX_RELATED_TARGETS) {
    issues.push({
      relPath,
      id,
      code: "too-many-related-targets",
      message: `related_targets exceeds limit of ${MAX_RELATED_TARGETS}`,
    });
  }
  for (const target of fm.related_targets) {
    if (!isValidRepoKey(target.repo)) {
      issues.push({
        relPath,
        id,
        code: "invalid-target-repo",
        message: `related_targets[].repo must be a canonical repo_key: ${target.repo}`,
      });
    }
    if (!isValidCommitSha(target.verified_commit)) {
      issues.push({
        relPath,
        id,
        code: "invalid-verified-commit",
        message: `related_targets[].verified_commit must be 7..40 lowercase hex SHA: ${target.verified_commit}`,
      });
    }
    if (target.paths.length > MAX_TARGET_PATHS) {
      issues.push({
        relPath,
        id,
        code: "too-many-target-paths",
        message: `related_targets[].paths exceeds limit of ${MAX_TARGET_PATHS}`,
      });
    }
    for (const repoPath of target.paths) {
      if (!isValidRepoPath(repoPath)) {
        issues.push({
          relPath,
          id,
          code: "invalid-target-path",
          message: `Invalid repo_path in related_targets: ${repoPath}`,
        });
      }
    }
  }

  if (fm.status === "superseded") {
    if (fm.superseded_by === undefined || !isValidNoteId(fm.superseded_by)) {
      issues.push({
        relPath,
        id,
        code: "invalid-superseded-by",
        message: "status: superseded requires valid superseded_by note id",
      });
    }
    if (!isArchiveRelPath(relPath)) {
      issues.push({
        relPath,
        id,
        code: "archive-path-required",
        message: `status: superseded must be placed under ${ARCHIVE_PREFIX}`,
      });
    }
  } else if (fm.superseded_by !== undefined) {
    issues.push({
      relPath,
      id,
      code: "unexpected-superseded-by",
      message: "superseded_by is only allowed when status is superseded",
    });
  }

  if (fm.status === "retired") {
    if (fm.retired_reason === undefined) {
      issues.push({
        relPath,
        id,
        code: "missing-retired-reason",
        message: "status: retired requires retired_reason",
      });
    } else {
      captureError(
        issues,
        relPath,
        () => {
          validateReasonText(fm.retired_reason ?? "");
        },
        id,
      );
    }
    if (!isArchiveRelPath(relPath)) {
      issues.push({
        relPath,
        id,
        code: "archive-path-required",
        message: `status: retired must be placed under ${ARCHIVE_PREFIX}`,
      });
    }
  } else if (fm.retired_reason !== undefined) {
    issues.push({
      relPath,
      id,
      code: "unexpected-retired-reason",
      message: "retired_reason is only allowed when status is retired",
    });
  }

  for (const [k, v] of fm.extraScalars) {
    captureError(
      issues,
      relPath,
      () => {
        validateExtraScalarValue(k, v);
      },
      id,
    );
  }

  captureError(
    issues,
    relPath,
    () => {
      validateBodyText(parsed.body);
    },
    id,
  );

  if (relPath.startsWith(THINKING_PREFIX)) {
    if (fm.category !== "thinking" || fm.status !== "draft") {
      issues.push({
        relPath,
        id,
        code: "invalid-thinking-dir-note",
        message: `${THINKING_PREFIX} allows only category: thinking and status: draft`,
      });
    }
  }

  captureError(
    issues,
    relPath,
    () => {
      const expected = resolveNoteRelPath({
        scope: fm.scope,
        category: fm.category,
        status: fm.status,
        id: fm.id,
      });
      if (relPath !== expected) {
        throw new KnowledgeError(
          1,
          "path-mismatch",
          `Note path '${relPath}' does not match expected path '${expected}'`,
        );
      }
    },
    id,
  );

  return { parsed, issues };
}

export function lintVaultNotes(notes: readonly VaultNoteRecord[]): {
  parsedNotes: ReadonlyArray<{ relPath: string; parsed: ParsedNote }>;
  issues: LintIssue[];
} {
  const issues: LintIssue[] = [];
  const parsedNotes: Array<{ relPath: string; parsed: ParsedNote }> = [];
  const byId = new Map<
    string,
    Array<{ relPath: string; parsed: ParsedNote }>
  >();

  for (const record of notes) {
    const res = validateSingleNote(record.relPath, record.raw);
    issues.push(...res.issues);
    if (res.parsed !== undefined) {
      const entry = { relPath: record.relPath, parsed: res.parsed };
      parsedNotes.push(entry);
      const id = res.parsed.frontmatter.id;
      const list = byId.get(id);
      if (list) {
        list.push(entry);
      } else {
        byId.set(id, [entry]);
      }
    }
  }

  for (const [id, group] of byId) {
    if (group.length <= 1) continue;
    for (const item of group) {
      issues.push({
        relPath: item.relPath,
        id,
        code: "duplicate-id",
        message: `Duplicate note id '${id}' across ${group.length} files`,
      });
    }
  }

  for (const { relPath, parsed } of parsedNotes) {
    const id = parsed.frontmatter.id;
    for (const linkId of extractWikiLinks(parsed.body)) {
      if (!byId.has(linkId)) {
        issues.push({
          relPath,
          id,
          code: "broken-wikilink",
          message: `Broken wikilink [[${linkId}]]`,
        });
      }
    }
  }

  // Validate superseded_by references and detect any cycles
  const supersedesEdge = new Map<string, { relPath: string; nextId: string }>();
  for (const { relPath, parsed } of parsedNotes) {
    const fm = parsed.frontmatter;
    if (fm.status === "superseded" && fm.superseded_by !== undefined) {
      if (!byId.has(fm.superseded_by)) {
        issues.push({
          relPath,
          id: fm.id,
          code: "broken-superseded-by",
          message: `superseded_by target '${fm.superseded_by}' does not exist`,
        });
      } else {
        supersedesEdge.set(fm.id, { relPath, nextId: fm.superseded_by });
      }
    }
  }

  for (const [startId, edge] of supersedesEdge) {
    const visited = new Set<string>([startId]);
    let cursor: string | undefined = edge.nextId;
    while (cursor !== undefined) {
      if (visited.has(cursor)) {
        issues.push({
          relPath: edge.relPath,
          id: startId,
          code: "cyclic-superseded-by",
          message: `Cyclic superseded_by chain detected involving '${startId}' -> '${cursor}'`,
        });
        break;
      }
      visited.add(cursor);
      cursor = supersedesEdge.get(cursor)?.nextId;
    }
  }

  return { parsedNotes, issues };
}
