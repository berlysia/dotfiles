import {
  CATEGORIES,
  DECAY_PROFILES,
  type Category,
  type DecayProfile,
  type RelatedTarget,
} from "../core/types.ts";
import { JsonRpcProtocolError } from "./protocol.ts";

export type McpToolName =
  | "knowledge_search"
  | "knowledge_for_files"
  | "knowledge_get"
  | "knowledge_write"
  | "knowledge_verify"
  | "knowledge_stale_report";

export type McpToolDefinition = {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "knowledge_search",
    description:
      "Search indexed knowledge notes using Japanese FTS5 segmentation and composite ranking.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 512 },
        paths: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 512 },
          maxItems: 64,
        },
        scope: { type: "string" },
        category: { type: "string" },
        include_other_projects: { type: "boolean" },
        include_superseded: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: "knowledge_for_files",
    description:
      "Find knowledge notes linked to one or more repository-relative file paths.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paths"],
      properties: {
        paths: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 512 },
          minItems: 1,
          maxItems: 64,
        },
        repo_key: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: "knowledge_get",
    description:
      "Retrieve metadata, related targets, links, superseded redirect info, and nonce-framed body for a note ID.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "knowledge_write",
    description:
      "Create, update, or supersede a project/group/thinking knowledge note (global scope is statically denied on MCP).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id", "title", "scope", "category", "body"],
      properties: {
        mode: { type: "string", enum: ["create", "update", "supersedes"] },
        id: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        scope: { type: "string", minLength: 1 },
        category: { type: "string", minLength: 1 },
        body: { type: "string" },
        decay_profile: { type: "string", enum: [...DECAY_PROFILES] },
        tags: {
          type: "array",
          items: { type: "string" },
          maxItems: 16,
        },
        related_targets: {
          type: "array",
          maxItems: 16,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["repo", "verified_commit", "paths"],
            properties: {
              repo: { type: "string" },
              verified_commit: { type: "string" },
              paths: {
                type: "array",
                maxItems: 64,
                items: { type: "string" },
              },
            },
          },
        },
        expected_hash: { type: "string" },
        supersedes: { type: "string" },
        reason: { type: "string" },
      },
    },
  },
  {
    name: "knowledge_verify",
    description:
      "Refresh verified_commit and verified_at on an existing non-global note with an explicit verification reason.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id", "reason"],
      properties: {
        id: { type: "string", minLength: 1 },
        reason: { type: "string", minLength: 1 },
        commits: {
          type: "object",
          additionalProperties: { type: "string" },
        },
      },
    },
  },
  {
    name: "knowledge_stale_report",
    description:
      "List active or stale notes whose target paths are dirty/missing/unknown or whose time decay fell below 0.5.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  },
];

export type ValidatedSearchArgs = {
  query: string;
  paths?: readonly string[];
  scope?: string;
  category?: string;
  includeOtherProjects?: boolean;
  includeSuperseded?: boolean;
  limit?: number;
};

export type ValidatedForFilesArgs = {
  paths: readonly string[];
  repoKey?: string;
  limit?: number;
};

export type ValidatedGetArgs = {
  id: string;
};

export type ValidatedWriteArgs = {
  mode: "create" | "update" | "supersedes";
  id: string;
  title: string;
  scope: string;
  category: Category;
  body: string;
  decayProfile?: DecayProfile;
  tags?: readonly string[];
  relatedTargets?: readonly RelatedTarget[];
  expectedHash?: string;
  supersedesId?: string;
  reason?: string;
};

export type ValidatedVerifyArgs = {
  id: string;
  reason: string;
  repoCommits?: Readonly<Record<string, string>>;
};

export type ValidatedStaleReportArgs = {
  limit?: number;
};

function assertPlainObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new JsonRpcProtocolError(-32602, `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new JsonRpcProtocolError(
        -32602,
        `Unknown argument '${key}' for ${toolName}`,
      );
    }
  }
}

function requireString(
  obj: Record<string, unknown>,
  key: string,
  minLength = 1,
): string {
  const val = obj[key];
  if (typeof val !== "string" || val.length < minLength) {
    throw new JsonRpcProtocolError(
      -32602,
      `Argument '${key}' must be a string with length >= ${minLength}`,
    );
  }
  return val;
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (typeof val !== "string") {
    throw new JsonRpcProtocolError(
      -32602,
      `Argument '${key}' must be a string`,
    );
  }
  return val;
}

function optionalBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (typeof val !== "boolean") {
    throw new JsonRpcProtocolError(
      -32602,
      `Argument '${key}' must be a boolean`,
    );
  }
  return val;
}

function optionalLimit(
  obj: Record<string, unknown>,
  key = "limit",
): number | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (
    typeof val !== "number" ||
    !Number.isSafeInteger(val) ||
    val < 1 ||
    val > 50
  ) {
    throw new JsonRpcProtocolError(
      -32602,
      `Argument '${key}' must be an integer 1..50`,
    );
  }
  return val;
}

function validateStringArray(
  val: unknown,
  key: string,
  minItems: number,
  maxItems: number,
): readonly string[] {
  if (!Array.isArray(val)) {
    throw new JsonRpcProtocolError(
      -32602,
      `Argument '${key}' must be an array`,
    );
  }
  if (val.length < minItems || val.length > maxItems) {
    throw new JsonRpcProtocolError(
      -32602,
      `Argument '${key}' must have ${minItems}..${maxItems} items`,
    );
  }
  for (const item of val) {
    if (typeof item !== "string" || item.length === 0) {
      throw new JsonRpcProtocolError(
        -32602,
        `Argument '${key}' items must be non-empty strings`,
      );
    }
  }
  return val as readonly string[];
}

export function parseSearchToolArgs(raw: unknown): ValidatedSearchArgs {
  const obj = assertPlainObject(raw, "arguments");
  assertAllowedKeys(
    obj,
    new Set([
      "query",
      "paths",
      "scope",
      "category",
      "include_other_projects",
      "include_superseded",
      "limit",
    ]),
    "knowledge_search",
  );
  const query = requireString(obj, "query", 1);
  if (query.length > 512) {
    throw new JsonRpcProtocolError(
      -32602,
      "Argument 'query' exceeds maximum length of 512",
    );
  }
  const paths =
    "paths" in obj && obj.paths !== undefined
      ? validateStringArray(obj.paths, "paths", 0, 64)
      : undefined;
  const scope = optionalString(obj, "scope");
  const category = optionalString(obj, "category");
  const includeOtherProjects = optionalBoolean(obj, "include_other_projects");
  const includeSuperseded = optionalBoolean(obj, "include_superseded");
  const limit = optionalLimit(obj);

  return {
    query,
    ...(paths !== undefined ? { paths } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(includeOtherProjects !== undefined ? { includeOtherProjects } : {}),
    ...(includeSuperseded !== undefined ? { includeSuperseded } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function parseForFilesToolArgs(raw: unknown): ValidatedForFilesArgs {
  const obj = assertPlainObject(raw, "arguments");
  assertAllowedKeys(
    obj,
    new Set(["paths", "repo_key", "limit"]),
    "knowledge_for_files",
  );
  const paths = validateStringArray(obj.paths, "paths", 1, 64);
  const repoKey = optionalString(obj, "repo_key");
  const limit = optionalLimit(obj);
  return {
    paths,
    ...(repoKey !== undefined ? { repoKey } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function parseGetToolArgs(raw: unknown): ValidatedGetArgs {
  const obj = assertPlainObject(raw, "arguments");
  assertAllowedKeys(obj, new Set(["id"]), "knowledge_get");
  return { id: requireString(obj, "id", 1) };
}

export function parseWriteToolArgs(raw: unknown): ValidatedWriteArgs {
  const obj = assertPlainObject(raw, "arguments");
  assertAllowedKeys(
    obj,
    new Set([
      "mode",
      "id",
      "title",
      "scope",
      "category",
      "body",
      "decay_profile",
      "tags",
      "related_targets",
      "expected_hash",
      "supersedes",
      "reason",
    ]),
    "knowledge_write",
  );
  const modeRaw = optionalString(obj, "mode") ?? "create";
  if (
    modeRaw !== "create" &&
    modeRaw !== "update" &&
    modeRaw !== "supersedes"
  ) {
    throw new JsonRpcProtocolError(
      -32602,
      `Invalid mode '${modeRaw}' (expected create, update, or supersedes)`,
    );
  }
  const id = requireString(obj, "id", 1);
  const title = requireString(obj, "title", 1);
  const scope = requireString(obj, "scope", 1);
  const categoryRaw = requireString(obj, "category", 1);
  if (!(CATEGORIES as readonly string[]).includes(categoryRaw)) {
    throw new JsonRpcProtocolError(-32602, `Invalid category '${categoryRaw}'`);
  }
  const body = requireString(obj, "body", 0);

  const decayRaw = optionalString(obj, "decay_profile");
  if (
    decayRaw !== undefined &&
    !(DECAY_PROFILES as readonly string[]).includes(decayRaw)
  ) {
    throw new JsonRpcProtocolError(
      -32602,
      `Invalid decay_profile '${decayRaw}'`,
    );
  }

  let tags: readonly string[] | undefined;
  if ("tags" in obj && obj.tags !== undefined) {
    if (!Array.isArray(obj.tags) || obj.tags.length > 16) {
      throw new JsonRpcProtocolError(
        -32602,
        "Argument 'tags' must be an array of at most 16 strings",
      );
    }
    for (const tag of obj.tags) {
      if (typeof tag !== "string") {
        throw new JsonRpcProtocolError(-32602, "Each tag must be a string");
      }
    }
    tags = obj.tags as readonly string[];
  }

  let relatedTargets: RelatedTarget[] | undefined;
  if ("related_targets" in obj && obj.related_targets !== undefined) {
    if (
      !Array.isArray(obj.related_targets) ||
      obj.related_targets.length > 16
    ) {
      throw new JsonRpcProtocolError(
        -32602,
        "Argument 'related_targets' must be an array of at most 16 items",
      );
    }
    relatedTargets = obj.related_targets.map((entry) => {
      const target = assertPlainObject(entry, "related_targets[]");
      assertAllowedKeys(
        target,
        new Set(["repo", "verified_commit", "paths"]),
        "knowledge_write.related_targets[]",
      );
      return {
        repo: requireString(target, "repo", 1),
        verified_commit: requireString(target, "verified_commit", 1),
        paths: validateStringArray(target.paths, "paths", 0, 64),
      };
    });
  }

  const expectedHash = optionalString(obj, "expected_hash");
  const supersedesId = optionalString(obj, "supersedes");
  const reason = optionalString(obj, "reason");

  return {
    mode: modeRaw,
    id,
    title,
    scope,
    category: categoryRaw as Category,
    body,
    ...(decayRaw !== undefined
      ? { decayProfile: decayRaw as DecayProfile }
      : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(relatedTargets !== undefined ? { relatedTargets } : {}),
    ...(expectedHash !== undefined ? { expectedHash } : {}),
    ...(supersedesId !== undefined ? { supersedesId } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function parseVerifyToolArgs(raw: unknown): ValidatedVerifyArgs {
  const obj = assertPlainObject(raw, "arguments");
  assertAllowedKeys(
    obj,
    new Set(["id", "reason", "commits"]),
    "knowledge_verify",
  );
  const id = requireString(obj, "id", 1);
  const reason = requireString(obj, "reason", 1);
  let repoCommits: Record<string, string> | undefined;
  if ("commits" in obj && obj.commits !== undefined) {
    const commitsObj = assertPlainObject(obj.commits, "commits");
    repoCommits = {};
    for (const [k, v] of Object.entries(commitsObj)) {
      if (typeof v !== "string") {
        throw new JsonRpcProtocolError(
          -32602,
          `commits['${k}'] must be a string`,
        );
      }
      repoCommits[k] = v;
    }
  }
  return {
    id,
    reason,
    ...(repoCommits !== undefined ? { repoCommits } : {}),
  };
}

export function parseStaleReportToolArgs(
  raw: unknown,
): ValidatedStaleReportArgs {
  if (raw === undefined) return {};
  const obj = assertPlainObject(raw, "arguments");
  assertAllowedKeys(obj, new Set(["limit"]), "knowledge_stale_report");
  const limit = optionalLimit(obj);
  return limit !== undefined ? { limit } : {};
}
