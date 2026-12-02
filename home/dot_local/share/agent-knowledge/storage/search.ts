import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  frameUntrustedData,
  sanitizeUntrustedText,
} from "../core/output-frame.ts";
import { isValidNoteId, isValidRepoPath, parseScope } from "../core/paths.ts";
import { isValidRepoKey } from "../core/repo-key.ts";
import {
  computeBaseScore,
  computeCompositeScore,
  computeDaysSinceVerified,
  computeGitFresh,
  computeHubPenalty,
  computePathBoost,
  computeScopeWeight,
  computeTimeDecay,
  resolveSupersededChain,
  type SupersededNode,
  type SupersededResolution,
} from "../core/scoring.ts";
import { buildFtsMatchQuery } from "../core/tokenize.ts";
import {
  CATEGORIES,
  KnowledgeError,
  type Category,
  type DecayProfile,
  type FreshnessPathStatus,
  type RelatedTarget,
  type ReposConfig,
  type Status,
} from "../core/types.ts";
import type { IndexLockOptions } from "./index-lock.ts";
import { ensureIndexReady, openIndexReadOnly } from "./sqlite-index.ts";

export const MAX_QUERY_PATHS = 64;
export const MAX_QUERY_LIMIT = 50;
export const DEFAULT_SEARCH_LIMIT = 10;
export const DEFAULT_STALE_LIMIT = 50;

type DocRow = {
  id: string;
  rel_path: string;
  title: string;
  scope: string;
  category: string;
  status: string;
  decay_profile: string;
  created: string;
  updated: string;
  verified_at: string;
  tags_json: string;
  related_targets_json: string;
  superseded_by: string | null;
  retired_reason: string | null;
  content_hash: string;
  body: string;
};

type FtsDocRow = DocRow & {
  rank_bm25: number;
};

type DocPathRow = {
  doc_id: string;
  repo_id: string;
  repo_path: string;
  verified_commit: string;
  path_status: string;
  dirty_commits: number;
  dirty_lines: number;
  ref_updated_at: string | null;
};

export type SearchDocPathInfo = {
  repoId: string;
  repoPath: string;
  verifiedCommit: string;
  pathStatus: FreshnessPathStatus;
  dirtyCommits: number;
  dirtyLines: number;
  refUpdatedAt: string | null;
};

export type SearchKnowledgeInput = {
  vaultDir: string;
  cacheDir: string;
  reposConfig: ReposConfig;
  query: string;
  paths?: readonly string[];
  scope?: string;
  category?: string;
  includeOtherProjects?: boolean;
  includeSuperseded?: boolean;
  limit?: number;
  currentRepoKey?: string | null;
  now?: Date;
  lockOptions?: IndexLockOptions;
};

export type SearchResultItem = {
  id: string;
  title: string;
  scope: string;
  category: Category;
  status: Status;
  score: number;
  relPath: string;
  tags: readonly string[];
  snippet: string;
  redirectedFrom?: readonly string[];
};

export type SearchKnowledgeResult = {
  nonce: string;
  untrustedDataFramed: true;
  total: number;
  items: readonly SearchResultItem[];
  framedText: string;
};

export type ForFilesKnowledgeInput = {
  vaultDir: string;
  cacheDir: string;
  reposConfig: ReposConfig;
  paths: readonly string[];
  repoKey?: string;
  limit?: number;
  currentRepoKey?: string | null;
  now?: Date;
  lockOptions?: IndexLockOptions;
};

export type ForFilesResultItem = {
  id: string;
  title: string;
  scope: string;
  category: Category;
  status: Status;
  score: number;
  relPath: string;
  matchedPaths: readonly string[];
  tags: readonly string[];
};

export type ForFilesKnowledgeResult = {
  nonce: string;
  untrustedDataFramed: true;
  total: number;
  items: readonly ForFilesResultItem[];
  framedText: string;
};

export type GetKnowledgeNoteInput = {
  vaultDir: string;
  cacheDir: string;
  id: string;
  lockOptions?: IndexLockOptions;
};

export type GetKnowledgeNoteResult = {
  nonce: string;
  untrustedDataFramed: true;
  id: string;
  title: string;
  scope: string;
  category: Category;
  status: Status;
  decayProfile: DecayProfile;
  created: string;
  updated: string;
  verifiedAt: string;
  relPath: string;
  contentHash: string;
  tags: readonly string[];
  relatedTargets: readonly RelatedTarget[];
  outgoingLinks: readonly string[];
  incomingLinks: readonly string[];
  retiredReason?: string;
  supersededBy?: string;
  supersededRedirect?: SupersededResolution & { terminalTitle?: string };
  framedBody: string;
  framedText: string;
};

export type GetStaleReportInput = {
  vaultDir: string;
  cacheDir: string;
  limit?: number;
  now?: Date;
  lockOptions?: IndexLockOptions;
};

export type StaleReportItem = {
  id: string;
  title: string;
  scope: string;
  category: Category;
  status: Status;
  verifiedAt: string;
  daysSinceVerified: number;
  timeDecay: number;
  paths: readonly SearchDocPathInfo[];
};

export type GetStaleReportResult = {
  nonce: string;
  untrustedDataFramed: true;
  total: number;
  items: readonly StaleReportItem[];
  framedText: string;
};

function validateLimit(
  rawLimit: number | undefined,
  defaultVal: number,
): number {
  const limit = rawLimit ?? defaultVal;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    throw new KnowledgeError(
      1,
      "invalid-limit",
      `limit must be an integer 1..${MAX_QUERY_LIMIT} (got ${String(limit)})`,
    );
  }
  return limit;
}

function validatePathsList(
  paths: readonly string[] | undefined,
  requiredNonEmpty: boolean,
): readonly string[] | undefined {
  if (paths === undefined) {
    if (requiredNonEmpty) {
      throw new KnowledgeError(
        1,
        "invalid-paths",
        "At least 1 path is required",
      );
    }
    return undefined;
  }
  if (requiredNonEmpty && paths.length === 0) {
    throw new KnowledgeError(1, "invalid-paths", "At least 1 path is required");
  }
  if (paths.length > MAX_QUERY_PATHS) {
    throw new KnowledgeError(
      1,
      "invalid-paths",
      `paths exceeds maximum of ${MAX_QUERY_PATHS} entries`,
    );
  }
  for (const repoPath of paths) {
    if (!isValidRepoPath(repoPath)) {
      throw new KnowledgeError(
        1,
        "invalid-paths",
        `Invalid repo path: ${repoPath}`,
      );
    }
  }
  return paths;
}

function sanitizeLine(text: string, maxChars?: number): string {
  return sanitizeUntrustedText(
    text,
    maxChars !== undefined
      ? { allowNewlines: false, maxChars }
      : { allowNewlines: false },
  )
    .replace(/ +/g, " ")
    .trim();
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === "string")
      .map((v) => sanitizeLine(v));
  } catch {
    return [];
  }
}

function parseRelatedTargetsSanitized(raw: string): RelatedTarget[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RelatedTarget[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.repo !== "string" ||
        typeof obj.verified_commit !== "string" ||
        !Array.isArray(obj.paths)
      ) {
        continue;
      }
      out.push({
        repo: sanitizeLine(obj.repo),
        verified_commit: sanitizeLine(obj.verified_commit),
        paths: obj.paths
          .filter((p): p is string => typeof p === "string")
          .map((p) => sanitizeLine(p)),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function toDocPathInfo(row: DocPathRow): SearchDocPathInfo {
  return {
    repoId: sanitizeLine(row.repo_id),
    repoPath: sanitizeLine(row.repo_path),
    verifiedCommit: sanitizeLine(row.verified_commit),
    pathStatus: row.path_status as FreshnessPathStatus,
    dirtyCommits: Number(row.dirty_commits),
    dirtyLines: Number(row.dirty_lines),
    refUpdatedAt:
      row.ref_updated_at !== null ? sanitizeLine(row.ref_updated_at) : null,
  };
}

function extractSnippet(body: string, terms: readonly string[]): string {
  const normalizedBody = body.replace(/\r\n/g, "\n");
  const lower = normalizedBody.normalize("NFKC").toLowerCase();
  let start = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      start = Math.max(0, idx - 40);
      break;
    }
  }
  const slice = normalizedBody.slice(start, start + 220);
  return sanitizeLine(slice, 180);
}

function resolveLinkedGroups(
  reposConfig: ReposConfig,
  currentRepoKey: string | null,
): ReadonlySet<string> {
  if (currentRepoKey === null) return new Set();
  const entry = reposConfig.repos[currentRepoKey];
  return new Set(entry?.groups ?? []);
}

function loadDocPathsForDoc(
  db: DatabaseSync,
  docId: string,
): SearchDocPathInfo[] {
  const rows = db
    .prepare(
      `SELECT doc_id, repo_id, repo_path, verified_commit, path_status, dirty_commits, dirty_lines, ref_updated_at
       FROM doc_paths WHERE doc_id = ? ORDER BY repo_id ASC, repo_path ASC`,
    )
    .all(docId) as DocPathRow[];
  return rows.map(toDocPathInfo);
}

function loadInDegree(db: DatabaseSync, docId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT l.from_doc_id) AS cnt
       FROM doc_links l
       INNER JOIN docs src ON src.id = l.from_doc_id
       WHERE l.to_doc_id = ? AND src.status IN ('active', 'stale')`,
    )
    .get(docId) as { cnt?: unknown } | undefined;
  return Number(row?.cnt ?? 0);
}

function createSupersededLookup(
  db: DatabaseSync,
): (id: string) => (SupersededNode & { doc?: DocRow }) | undefined {
  const stmt = db.prepare(
    `SELECT id, rel_path, title, scope, category, status, decay_profile,
            created, updated, verified_at, tags_json, related_targets_json,
            superseded_by, retired_reason, content_hash, body
     FROM docs WHERE id = ?`,
  );
  const cache = new Map<string, DocRow | null>();
  return (id: string) => {
    let doc = cache.get(id);
    if (doc === undefined) {
      const fetched = stmt.get(id) as DocRow | undefined;
      doc = fetched ?? null;
      cache.set(id, doc);
    }
    if (doc === null) return undefined;
    return {
      id: doc.id,
      status: doc.status as Status,
      ...(doc.superseded_by !== null
        ? { supersededBy: doc.superseded_by }
        : {}),
      doc,
    };
  };
}

export async function searchKnowledge(
  input: SearchKnowledgeInput,
): Promise<SearchKnowledgeResult> {
  const { terms, ftsQuery } = buildFtsMatchQuery(input.query);
  const paths = validatePathsList(input.paths, false);
  const limit = validateLimit(input.limit, DEFAULT_SEARCH_LIMIT);

  if (input.scope !== undefined && parseScope(input.scope) === null) {
    throw new KnowledgeError(
      1,
      "invalid-scope",
      `Invalid scope filter: ${input.scope}`,
    );
  }
  if (
    input.category !== undefined &&
    !(CATEGORIES as readonly string[]).includes(input.category)
  ) {
    throw new KnowledgeError(
      1,
      "invalid-category",
      `Invalid category filter: ${input.category}`,
    );
  }

  await ensureIndexReady({
    vaultDir: input.vaultDir,
    cacheDir: input.cacheDir,
    ...(input.lockOptions !== undefined
      ? { lockOptions: input.lockOptions }
      : {}),
  });

  const currentRepoKey = input.currentRepoKey ?? null;
  const linkedGroups = resolveLinkedGroups(input.reposConfig, currentRepoKey);
  const includeOtherProjects = Boolean(input.includeOtherProjects);
  const includeSuperseded = Boolean(input.includeSuperseded);
  const now = input.now ?? new Date();
  const pathSet = new Set(paths ?? []);

  const { db } = openIndexReadOnly(input.cacheDir);
  try {
    const clauses = [
      "docs_fts MATCH ?",
      "d.status NOT IN ('draft', 'retired')",
    ];
    const params: SQLInputValue[] = [ftsQuery];

    if (input.scope !== undefined) {
      if (includeSuperseded) {
        clauses.push("d.scope = ?");
      } else {
        clauses.push("(d.status = 'superseded' OR d.scope = ?)");
      }
      params.push(input.scope);
    }
    if (input.category !== undefined) {
      if (includeSuperseded) {
        clauses.push("d.category = ?");
      } else {
        clauses.push("(d.status = 'superseded' OR d.category = ?)");
      }
      params.push(input.category);
    }

    const sql = `
      SELECT d.id, d.rel_path, d.title, d.scope, d.category, d.status, d.decay_profile,
             d.created, d.updated, d.verified_at, d.tags_json, d.related_targets_json,
             d.superseded_by, d.retired_reason, d.content_hash, d.body,
             bm25(docs_fts, 0.0, 3.0, 2.0, 1.0) AS rank_bm25
      FROM docs_fts
      INNER JOIN docs d ON d.id = docs_fts.id
      WHERE ${clauses.join(" AND ")}
    `;
    const rows = db.prepare(sql).all(...params) as FtsDocRow[];
    const lookupNode = createSupersededLookup(db);
    const getDocStmt = db.prepare(
      `SELECT id, rel_path, title, scope, category, status, decay_profile,
              created, updated, verified_at, tags_json, related_targets_json,
              superseded_by, retired_reason, content_hash, body
       FROM docs WHERE id = ?`,
    );

    const aggregated = new Map<
      string,
      {
        doc: DocRow;
        bestBaseScore: number;
        snippetSourceBody: string;
        redirectedFrom: Set<string>;
      }
    >();

    for (const row of rows) {
      const baseScore = computeBaseScore(Number(row.rank_bm25));
      let targetDoc: DocRow = row;
      let redirectedSourceId: string | null = null;

      if (row.status === "superseded" && !includeSuperseded) {
        const resolution = resolveSupersededChain(row.id, lookupNode, 16);
        if (resolution.terminalId === null) continue;
        const resolved = getDocStmt.get(resolution.terminalId) as
          | DocRow
          | undefined;
        if (
          !resolved ||
          (resolved.status !== "active" && resolved.status !== "stale")
        ) {
          continue;
        }
        targetDoc = resolved;
        redirectedSourceId = row.id;
      }

      if (input.scope !== undefined && targetDoc.scope !== input.scope) {
        continue;
      }
      if (
        input.category !== undefined &&
        targetDoc.category !== input.category
      ) {
        continue;
      }

      const existing = aggregated.get(targetDoc.id);
      if (existing) {
        if (baseScore > existing.bestBaseScore) {
          existing.bestBaseScore = baseScore;
          existing.snippetSourceBody = targetDoc.body;
        }
        if (redirectedSourceId !== null) {
          existing.redirectedFrom.add(redirectedSourceId);
        }
      } else {
        const redirectedFrom = new Set<string>();
        if (redirectedSourceId !== null) {
          redirectedFrom.add(redirectedSourceId);
        }
        aggregated.set(targetDoc.id, {
          doc: targetDoc,
          bestBaseScore: baseScore,
          snippetSourceBody: targetDoc.body,
          redirectedFrom,
        });
      }
    }

    const scored: SearchResultItem[] = [];
    for (const candidate of aggregated.values()) {
      const { doc } = candidate;
      const scopeWeight = computeScopeWeight(doc.scope, {
        currentRepoKey,
        linkedGroups,
        includeOtherProjects,
      });
      if (scopeWeight === null) continue;

      const docPaths = loadDocPathsForDoc(db, doc.id);
      const gitFresh = computeGitFresh(docPaths.map((p) => p.pathStatus));
      const daysSince = computeDaysSinceVerified(doc.verified_at, now);
      const timeDecay = computeTimeDecay(
        doc.decay_profile as DecayProfile,
        daysSince,
      );
      const hubPenalty = computeHubPenalty(loadInDegree(db, doc.id));
      const pathMatched =
        pathSet.size > 0 &&
        docPaths.some(
          (dp) =>
            pathSet.has(dp.repoPath) &&
            (currentRepoKey === null || dp.repoId === currentRepoKey),
        );
      const pathBoost = computePathBoost(pathMatched);

      const score = computeCompositeScore({
        baseScore: candidate.bestBaseScore,
        timeDecay,
        gitFresh,
        hubPenalty,
        pathBoost,
        scopeWeight,
      });

      const redirects = [...candidate.redirectedFrom].sort();
      scored.push({
        id: sanitizeLine(doc.id),
        title: sanitizeLine(doc.title),
        scope: sanitizeLine(doc.scope),
        category: doc.category as Category,
        status: doc.status as Status,
        score,
        relPath: sanitizeLine(doc.rel_path),
        tags: parseJsonStringArray(doc.tags_json),
        snippet: extractSnippet(candidate.snippetSourceBody, terms),
        ...(redirects.length > 0 ? { redirectedFrom: redirects } : {}),
      });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const items = scored.slice(0, limit);
    const lines = items.map(
      (item, idx) =>
        `${idx + 1}. [${item.id}] ${item.title} (${item.scope}, ${item.category}, score=${item.score.toFixed(4)})${
          item.redirectedFrom
            ? ` redirected_from=${item.redirectedFrom.join(",")}`
            : ""
        }\n   ${item.snippet}`,
    );
    const { nonce, framed } = frameUntrustedData(
      lines.length > 0 ? lines.join("\n") : "No matching knowledge notes.",
    );

    return {
      nonce,
      untrustedDataFramed: true,
      total: items.length,
      items,
      framedText: framed,
    };
  } finally {
    db.close();
  }
}

export async function forFilesKnowledge(
  input: ForFilesKnowledgeInput,
): Promise<ForFilesKnowledgeResult> {
  const paths = validatePathsList(input.paths, true) ?? [];
  const limit = validateLimit(input.limit, DEFAULT_SEARCH_LIMIT);

  if (input.repoKey !== undefined && !isValidRepoKey(input.repoKey)) {
    throw new KnowledgeError(
      1,
      "invalid-repo-key",
      `Invalid repo key: ${input.repoKey}`,
    );
  }

  await ensureIndexReady({
    vaultDir: input.vaultDir,
    cacheDir: input.cacheDir,
    ...(input.lockOptions !== undefined
      ? { lockOptions: input.lockOptions }
      : {}),
  });

  const effectiveRepoKey =
    input.repoKey !== undefined
      ? input.repoKey
      : (input.currentRepoKey ?? null);
  const linkedGroups = resolveLinkedGroups(input.reposConfig, effectiveRepoKey);
  const now = input.now ?? new Date();

  const { db } = openIndexReadOnly(input.cacheDir);
  try {
    const placeholders = paths.map(() => "?").join(", ");
    const params: SQLInputValue[] = [...paths];
    let repoClause = "";
    if (effectiveRepoKey !== null) {
      repoClause = "AND dp.repo_id = ?";
      params.push(effectiveRepoKey);
    }

    const sql = `
      SELECT d.id, d.rel_path, d.title, d.scope, d.category, d.status, d.decay_profile,
             d.created, d.updated, d.verified_at, d.tags_json, d.related_targets_json,
             d.superseded_by, d.retired_reason, d.content_hash, d.body,
             dp.repo_path AS matched_path
      FROM doc_paths dp
      INNER JOIN docs d ON d.id = dp.doc_id
      WHERE dp.repo_path IN (${placeholders})
        ${repoClause}
        AND d.status IN ('active', 'stale')
      ORDER BY d.id ASC, dp.repo_path ASC
    `;

    const rows = db.prepare(sql).all(...params) as Array<
      DocRow & { matched_path: string }
    >;

    const byId = new Map<string, { doc: DocRow; matched: Set<string> }>();
    for (const row of rows) {
      const existing = byId.get(row.id);
      if (existing) {
        existing.matched.add(sanitizeLine(row.matched_path));
      } else {
        byId.set(row.id, {
          doc: row,
          matched: new Set([sanitizeLine(row.matched_path)]),
        });
      }
    }

    const scored: ForFilesResultItem[] = [];
    for (const entry of byId.values()) {
      const { doc } = entry;
      const scopeWeight = computeScopeWeight(doc.scope, {
        currentRepoKey: effectiveRepoKey,
        linkedGroups,
        includeOtherProjects: false,
      });
      if (scopeWeight === null) continue;

      const docPaths = loadDocPathsForDoc(db, doc.id);
      const gitFresh = computeGitFresh(docPaths.map((p) => p.pathStatus));
      const daysSince = computeDaysSinceVerified(doc.verified_at, now);
      const timeDecay = computeTimeDecay(
        doc.decay_profile as DecayProfile,
        daysSince,
      );
      const hubPenalty = computeHubPenalty(loadInDegree(db, doc.id));
      const pathBoost = computePathBoost(true);

      const score = computeCompositeScore({
        baseScore: 1.0,
        timeDecay,
        gitFresh,
        hubPenalty,
        pathBoost,
        scopeWeight,
      });

      scored.push({
        id: sanitizeLine(doc.id),
        title: sanitizeLine(doc.title),
        scope: sanitizeLine(doc.scope),
        category: doc.category as Category,
        status: doc.status as Status,
        score,
        relPath: sanitizeLine(doc.rel_path),
        matchedPaths: [...entry.matched].sort(),
        tags: parseJsonStringArray(doc.tags_json),
      });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const items = scored.slice(0, limit);
    const lines = items.map(
      (item, idx) =>
        `${idx + 1}. [${item.id}] ${item.title} (${item.scope}, ${item.category}, score=${item.score.toFixed(4)}) paths=${item.matchedPaths.join(",")}`,
    );
    const { nonce, framed } = frameUntrustedData(
      lines.length > 0
        ? lines.join("\n")
        : "No matching knowledge notes for paths.",
    );

    return {
      nonce,
      untrustedDataFramed: true,
      total: items.length,
      items,
      framedText: framed,
    };
  } finally {
    db.close();
  }
}

export async function getKnowledgeNote(
  input: GetKnowledgeNoteInput,
): Promise<GetKnowledgeNoteResult> {
  if (!isValidNoteId(input.id)) {
    throw new KnowledgeError(1, "invalid-id", `Invalid note id: ${input.id}`);
  }

  await ensureIndexReady({
    vaultDir: input.vaultDir,
    cacheDir: input.cacheDir,
    ...(input.lockOptions !== undefined
      ? { lockOptions: input.lockOptions }
      : {}),
  });

  const { db } = openIndexReadOnly(input.cacheDir);
  try {
    const row = db
      .prepare(
        `SELECT id, rel_path, title, scope, category, status, decay_profile,
                created, updated, verified_at, tags_json, related_targets_json,
                superseded_by, retired_reason, content_hash, body
         FROM docs WHERE id = ?`,
      )
      .get(input.id) as DocRow | undefined;

    if (!row) {
      throw new KnowledgeError(
        1,
        "note-not-found",
        `Knowledge note not found: ${input.id}`,
      );
    }

    const outgoingLinks = (
      db
        .prepare(
          "SELECT to_doc_id FROM doc_links WHERE from_doc_id = ? ORDER BY to_doc_id ASC",
        )
        .all(row.id) as Array<{ to_doc_id: string }>
    ).map((r) => sanitizeLine(r.to_doc_id));

    const incomingLinks = (
      db
        .prepare(
          "SELECT from_doc_id FROM doc_links WHERE to_doc_id = ? ORDER BY from_doc_id ASC",
        )
        .all(row.id) as Array<{ from_doc_id: string }>
    ).map((r) => sanitizeLine(r.from_doc_id));

    let supersededRedirect:
      | (SupersededResolution & { terminalTitle?: string })
      | undefined;
    if (row.status === "superseded") {
      const lookupNode = createSupersededLookup(db);
      const resolution = resolveSupersededChain(row.id, lookupNode, 16);
      let terminalTitle: string | undefined;
      if (resolution.terminalId !== null) {
        const terminalNode = lookupNode(resolution.terminalId);
        if (terminalNode?.doc) {
          terminalTitle = sanitizeLine(terminalNode.doc.title);
        }
      }
      supersededRedirect = {
        ...resolution,
        ...(terminalTitle !== undefined ? { terminalTitle } : {}),
      };
    }

    const { nonce, framed: framedBody } = frameUntrustedData(row.body);
    const cleanTitle = sanitizeLine(row.title);
    const cleanScope = sanitizeLine(row.scope);
    const cleanRelPath = sanitizeLine(row.rel_path);
    const tags = parseJsonStringArray(row.tags_json);
    const relatedTargets = parseRelatedTargetsSanitized(
      row.related_targets_json,
    );
    const retiredReason =
      row.retired_reason !== null
        ? sanitizeLine(row.retired_reason)
        : undefined;
    const supersededBy =
      row.superseded_by !== null ? sanitizeLine(row.superseded_by) : undefined;

    const headerLines = [
      `id: ${sanitizeLine(row.id)}`,
      `title: ${cleanTitle}`,
      `scope: ${cleanScope}`,
      `category: ${sanitizeLine(row.category)}`,
      `status: ${sanitizeLine(row.status)}`,
      `verified_at: ${sanitizeLine(row.verified_at)}`,
      ...(supersededRedirect?.terminalId
        ? [`superseded_redirect: ${supersededRedirect.terminalId}`]
        : []),
      "",
      row.body,
    ];
    const { framed: framedText } = frameUntrustedData(
      headerLines.join("\n"),
      nonce,
    );

    return {
      nonce,
      untrustedDataFramed: true,
      id: sanitizeLine(row.id),
      title: cleanTitle,
      scope: cleanScope,
      category: row.category as Category,
      status: row.status as Status,
      decayProfile: row.decay_profile as DecayProfile,
      created: sanitizeLine(row.created),
      updated: sanitizeLine(row.updated),
      verifiedAt: sanitizeLine(row.verified_at),
      relPath: cleanRelPath,
      contentHash: sanitizeLine(row.content_hash),
      tags,
      relatedTargets,
      outgoingLinks,
      incomingLinks,
      ...(retiredReason !== undefined ? { retiredReason } : {}),
      ...(supersededBy !== undefined ? { supersededBy } : {}),
      ...(supersededRedirect !== undefined ? { supersededRedirect } : {}),
      framedBody,
      framedText,
    };
  } finally {
    db.close();
  }
}

export async function getStaleReport(
  input: GetStaleReportInput,
): Promise<GetStaleReportResult> {
  const limit = validateLimit(input.limit, DEFAULT_STALE_LIMIT);
  const now = input.now ?? new Date();

  await ensureIndexReady({
    vaultDir: input.vaultDir,
    cacheDir: input.cacheDir,
    ...(input.lockOptions !== undefined
      ? { lockOptions: input.lockOptions }
      : {}),
  });

  const { db } = openIndexReadOnly(input.cacheDir);
  try {
    const docs = db
      .prepare(
        `SELECT id, rel_path, title, scope, category, status, decay_profile,
                created, updated, verified_at, tags_json, related_targets_json,
                superseded_by, retired_reason, content_hash, body
         FROM docs
         WHERE status IN ('active', 'stale')
         ORDER BY id ASC`,
      )
      .all() as DocRow[];

    const staleCandidates: Array<{
      item: StaleReportItem;
      severity: number;
    }> = [];

    for (const doc of docs) {
      const paths = loadDocPathsForDoc(db, doc.id);
      const daysSinceVerified = computeDaysSinceVerified(doc.verified_at, now);
      const timeDecay = computeTimeDecay(
        doc.decay_profile as DecayProfile,
        daysSinceVerified,
      );
      const hasBadPath = paths.some(
        (p) =>
          p.pathStatus === "dirty" ||
          p.pathStatus === "missing" ||
          p.pathStatus === "unknown",
      );
      if (!hasBadPath && timeDecay >= 0.5) continue;

      const gitFresh = computeGitFresh(paths.map((p) => p.pathStatus));
      staleCandidates.push({
        item: {
          id: sanitizeLine(doc.id),
          title: sanitizeLine(doc.title),
          scope: sanitizeLine(doc.scope),
          category: doc.category as Category,
          status: doc.status as Status,
          verifiedAt: sanitizeLine(doc.verified_at),
          daysSinceVerified,
          timeDecay,
          paths,
        },
        severity: gitFresh * timeDecay,
      });
    }

    staleCandidates.sort((a, b) => {
      if (a.severity !== b.severity) return a.severity - b.severity;
      return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
    });

    const items = staleCandidates.slice(0, limit).map((c) => c.item);
    const lines = items.map((item) => {
      const pathSummary =
        item.paths.length > 0
          ? item.paths
              .map(
                (p) =>
                  `${p.repoId}:${p.repoPath}=${p.pathStatus}(commits=${p.dirtyCommits},lines=${p.dirtyLines},ref_last_commit_at=${p.refUpdatedAt ?? "unknown"})`,
              )
              .join("; ")
          : "no-paths";
      return `[${item.id}] ${item.title} days_since_verified=${item.daysSinceVerified} time_decay=${item.timeDecay.toFixed(3)} ${pathSummary}`;
    });

    const { nonce, framed } = frameUntrustedData(
      lines.length > 0 ? lines.join("\n") : "No stale knowledge notes.",
    );

    return {
      nonce,
      untrustedDataFramed: true,
      total: items.length,
      items,
      framedText: framed,
    };
  } finally {
    db.close();
  }
}
