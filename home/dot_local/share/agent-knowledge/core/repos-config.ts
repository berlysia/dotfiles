import { isValidDefaultBranch, isValidGroupName } from "./paths.ts";
import { isValidRepoKey } from "./repo-key.ts";
import {
  KnowledgeError,
  type ReposConfig,
  type ReposConfigEntry,
} from "./types.ts";

export const EMPTY_REPOS_CONFIG: ReposConfig = {
  version: 1,
  repos: {},
};

const ALLOWED_TOP_KEYS = new Set(["version", "repos"]);
const ALLOWED_ENTRY_KEYS = new Set(["groups", "local_path", "default_branch"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeLocalPathString(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!value.startsWith("/")) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export function parseReposConfig(rawText: string): ReposConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new KnowledgeError(
      1,
      "invalid-repos-config",
      `Invalid repos.json syntax: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isPlainRecord(parsed)) {
    throw new KnowledgeError(
      1,
      "invalid-repos-config",
      "repos.json must be a JSON object",
    );
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new KnowledgeError(
        1,
        "invalid-repos-config",
        `Unknown key in repos.json: ${key}`,
      );
    }
  }

  if (parsed.version !== 1) {
    throw new KnowledgeError(
      1,
      "unsupported-repos-config-version",
      `Unsupported repos.json version: ${String(parsed.version)}`,
    );
  }

  const rawRepos = parsed.repos;
  if (!isPlainRecord(rawRepos)) {
    throw new KnowledgeError(
      1,
      "invalid-repos-config",
      "repos.json repos field must be an object",
    );
  }

  const repos: Record<string, ReposConfigEntry> = {};
  for (const [repoKey, rawEntry] of Object.entries(rawRepos)) {
    if (!isValidRepoKey(repoKey)) {
      throw new KnowledgeError(
        1,
        "invalid-repo-key",
        `Invalid repo_key in repos.json: ${repoKey}`,
      );
    }
    if (!isPlainRecord(rawEntry)) {
      throw new KnowledgeError(
        1,
        "invalid-repos-config",
        `Entry for ${repoKey} must be an object`,
      );
    }
    for (const entryKey of Object.keys(rawEntry)) {
      if (!ALLOWED_ENTRY_KEYS.has(entryKey)) {
        throw new KnowledgeError(
          1,
          "invalid-repos-config",
          `Disallowed field ${entryKey} in repos.json entry ${repoKey}`,
        );
      }
    }

    let groups: readonly string[] = [];
    if (rawEntry.groups !== undefined) {
      if (!Array.isArray(rawEntry.groups)) {
        throw new KnowledgeError(
          1,
          "invalid-repos-config",
          `groups for ${repoKey} must be an array`,
        );
      }
      const seen = new Set<string>();
      const validGroups: string[] = [];
      for (const g of rawEntry.groups) {
        if (typeof g !== "string" || !isValidGroupName(g)) {
          throw new KnowledgeError(
            1,
            "invalid-group-name",
            `Invalid group name in ${repoKey}: ${String(g)}`,
          );
        }
        if (!seen.has(g)) {
          seen.add(g);
          validGroups.push(g);
        }
      }
      groups = validGroups;
    }

    let defaultBranch = "origin/main";
    if (rawEntry.default_branch !== undefined) {
      if (
        typeof rawEntry.default_branch !== "string" ||
        !isValidDefaultBranch(rawEntry.default_branch)
      ) {
        throw new KnowledgeError(
          1,
          "invalid-default-branch",
          `Invalid default_branch in ${repoKey}: ${String(rawEntry.default_branch)}`,
        );
      }
      defaultBranch = rawEntry.default_branch;
    }

    let localPath: string | undefined;
    if (rawEntry.local_path !== undefined) {
      if (!isSafeLocalPathString(rawEntry.local_path)) {
        throw new KnowledgeError(
          1,
          "invalid-local-path",
          `Invalid local_path in ${repoKey}`,
        );
      }
      localPath = rawEntry.local_path;
    }

    repos[repoKey] = {
      groups,
      default_branch: defaultBranch,
      ...(localPath !== undefined ? { local_path: localPath } : {}),
    };
  }

  return { version: 1, repos };
}
