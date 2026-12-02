import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as hooksRepoKey from "../home/dot_claude/hooks/lib/repo-key.ts";
import {
  isValidCommitSha,
  isValidDefaultBranch,
  isValidIsoDate,
  isValidRepoPath,
  parseScope,
  resolveNoteRelPath,
} from "../home/dot_local/share/agent-knowledge/core/paths.ts";
import {
  deriveRepoKeyFromGitOutputs,
  isValidRepoKey,
  keyToFileName,
  keyToRepoSlug,
  localRepoKey,
  normalizeOriginUrl,
} from "../home/dot_local/share/agent-knowledge/core/repo-key.ts";
import {
  EMPTY_REPOS_CONFIG,
  parseReposConfig,
} from "../home/dot_local/share/agent-knowledge/core/repos-config.ts";
import { KnowledgeError } from "../home/dot_local/share/agent-knowledge/core/types.ts";

test("contract AK-2: repo key matches dotfiles repo-key.ts across worktrees and unregistered repos", () => {
  const originSamples = [
    "git@github.com:My-Org/Service-API.git",
    "ssh://git@github.com/My-Org/Service-API/",
    "https://github.com/My-Org/Service-API.git",
    "https://user:pass@github.com:443/My-Org/Service-API",
    "https://github.com/invalid..name",
    "",
  ];
  for (const sample of originSamples) {
    assert.equal(
      normalizeOriginUrl(sample),
      hooksRepoKey.normalizeOriginUrl(sample),
      `normalizeOriginUrl mismatch for ${sample}`,
    );
  }
  assert.equal(
    normalizeOriginUrl("git@github.com:My-Org/Service-API.git"),
    "github.com/my-org/service-api",
  );

  const commonDirs = [
    "/home/berlysia/workspace/my-repo/.git",
    "/home/berlysia/workspace/My_Repo.work/.git",
    "/home/berlysia/workspace/weird dir name/.git",
  ];
  for (const commonDir of commonDirs) {
    const actualLocal = localRepoKey(commonDir);
    assert.equal(actualLocal, hooksRepoKey.localRepoKey(commonDir));
    assert.equal(
      isValidRepoKey(actualLocal),
      hooksRepoKey.isValidRepoKey(actualLocal),
    );
    assert.equal(
      keyToFileName(actualLocal),
      hooksRepoKey.keyToFileName(actualLocal),
    );
  }

  // Worktree transparency: same commonDirRealpath produces identical repo_key and repo_slug
  const mainKey = deriveRepoKeyFromGitOutputs(
    "/home/berlysia/workspace/service-api/.git",
    "git@github.com:My-Org/Service-API.git",
  );
  const worktreeKey = deriveRepoKeyFromGitOutputs(
    "/home/berlysia/workspace/service-api/.git",
    "https://github.com/My-Org/Service-API/",
  );
  assert.equal(mainKey, "github.com/my-org/service-api");
  assert.equal(worktreeKey, mainKey);
  assert.equal(
    keyToRepoSlug(mainKey),
    keyToFileName(mainKey).replace(/\.md$/, ""),
  );

  // Local repo fallback without origin across main & worktree
  const localMain = deriveRepoKeyFromGitOutputs(
    "/home/berlysia/workspace/unregistered/.git",
    null,
  );
  const localWorktree = deriveRepoKeyFromGitOutputs(
    "/home/berlysia/workspace/unregistered/.git",
    "",
  );
  assert.equal(localMain, localWorktree);
  assert.ok(localMain?.startsWith("local/unregistered-"));

  // Unregistered repo still resolves into project:<repo_key> placement
  const unregisteredRel = resolveNoteRelPath({
    scope: `project:${localMain}`,
    category: "architecture",
    status: "active",
    id: "service-overview",
  });
  assert.equal(
    unregisteredRel,
    `projects/${keyToRepoSlug(localMain)}/architecture/service-overview.md`,
  );
});

test("scope x category x dir mapping and archive preservation", () => {
  assert.equal(
    resolveNoteRelPath({
      scope: "global",
      category: "domain",
      status: "active",
      id: "terminology-guide",
    }),
    "global/domain/terminology-guide.md",
  );
  assert.equal(
    resolveNoteRelPath({
      scope: "group:product-a",
      category: "runbook",
      status: "active",
      id: "deploy-flow",
    }),
    "groups/product-a/runbooks/deploy-flow.md",
  );
  assert.equal(
    resolveNoteRelPath({
      scope: "project:github.com/my-org/service-api",
      category: "architecture",
      status: "stale",
      id: "event-bus",
    }),
    `projects/${keyToRepoSlug("github.com/my-org/service-api")}/architecture/event-bus.md`,
  );
  assert.equal(
    resolveNoteRelPath({
      scope: "group:product-a",
      category: "thinking",
      status: "draft",
      id: "cache-ideas",
    }),
    "95_thinking/cache-ideas.md",
  );
  assert.equal(
    resolveNoteRelPath({
      scope: "group:product-a",
      category: "runbook",
      status: "retired",
      id: "deploy-flow",
    }),
    "99_archive/groups/product-a/runbooks/deploy-flow.md",
  );
  assert.throws(
    () =>
      resolveNoteRelPath({
        scope: "global",
        category: "domain",
        status: "draft",
        id: "bad-draft",
      }),
    KnowledgeError,
  );
  assert.throws(
    () =>
      resolveNoteRelPath({
        scope: "global",
        category: "thinking",
        status: "active",
        id: "bad-thinking",
      }),
    KnowledgeError,
  );
  assert.equal(parseScope("group:Bad_Group"), null);
  assert.equal(parseScope("project:no-slash"), null);
});

test("git argument allowlists and ISO date validators reject injection shapes", () => {
  assert.equal(isValidDefaultBranch("origin/main"), true);
  assert.equal(isValidDefaultBranch("refs/heads/release-2026.1"), true);
  assert.equal(isValidDefaultBranch("-c"), false);
  assert.equal(isValidDefaultBranch("main..other"), false);
  assert.equal(isValidDefaultBranch("main@{0}"), false);
  assert.equal(isValidDefaultBranch("main~1"), false);
  assert.equal(isValidDefaultBranch("origin/main.lock"), false);

  assert.equal(isValidCommitSha("1234abc"), true);
  assert.equal(isValidCommitSha("a".repeat(40)), true);
  assert.equal(isValidCommitSha("HEAD~1"), false);
  assert.equal(isValidCommitSha("123456"), false);
  assert.equal(isValidCommitSha("ABCDEF1"), false);

  assert.equal(isValidRepoPath("src/index.ts"), true);
  assert.equal(isValidRepoPath("/abs/path.ts"), false);
  assert.equal(isValidRepoPath("../escape"), false);
  assert.equal(isValidRepoPath("./rel.ts"), false);
  assert.equal(isValidRepoPath(":(glob)src/**"), false);
  assert.equal(isValidRepoPath("(top)src/a.ts"), false);
  assert.equal(isValidRepoPath("src/a\0b.ts"), false);

  assert.equal(isValidIsoDate("2026-02-28"), true);
  assert.equal(isValidIsoDate("2026-02-30"), false);
});

test("parseReposConfig validates schema strictly and rejects unknown keys", () => {
  assert.deepEqual(EMPTY_REPOS_CONFIG, { version: 1, repos: {} });
  const ok = parseReposConfig(
    JSON.stringify({
      version: 1,
      repos: {
        "github.com/my-org/service-api": {
          groups: ["product-a"],
          local_path: "/home/user/workspace/service-api",
        },
      },
    }),
  );
  assert.equal(
    ok.repos["github.com/my-org/service-api"]?.default_branch,
    "origin/main",
  );
  assert.throws(
    () => parseReposConfig(JSON.stringify({ version: 2, repos: {} })),
    KnowledgeError,
  );
  assert.throws(
    () =>
      parseReposConfig(
        JSON.stringify({
          version: 1,
          repos: { "../escape": { groups: [] } },
        }),
      ),
    KnowledgeError,
  );
  assert.throws(
    () =>
      parseReposConfig(
        JSON.stringify({
          version: 1,
          repos: {
            "github.com/my-org/service-api": {
              remote_pattern: ".*",
            },
          },
        }),
      ),
    KnowledgeError,
  );
  assert.throws(
    () =>
      parseReposConfig(
        JSON.stringify({
          version: 1,
          repos: {
            "github.com/my-org/service-api": {
              default_branch: "-c",
            },
          },
        }),
      ),
    KnowledgeError,
  );
});

test("core/ layer boundary keeps zero fs, child_process, os, path, env, or outer layer imports", () => {
  const coreDir = new URL(
    "../home/dot_local/share/agent-knowledge/core/",
    import.meta.url,
  );
  const files = readdirSync(coreDir).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length >= 4);
  for (const file of files) {
    const src = readFileSync(join(coreDir.pathname, file), "utf8");
    const imports = [
      ...src.matchAll(/^\s*import\s+[\s\S]*?from\s+["']([^"']+)["']/gm),
    ].map((m) => m[1]);
    for (const spec of imports) {
      const allowed =
        spec === "node:crypto" || /^\.\/[a-z0-9-]+\.ts$/.test(spec);
      assert.equal(allowed, true, `Forbidden import '${spec}' in core/${file}`);
    }
    assert.doesNotMatch(
      src,
      /\bprocess\.env\b/,
      `process.env forbidden in core/${file}`,
    );
  }
});
