import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CallerFacts } from "../home/dot_local/share/agent-knowledge/core/caller.ts";
import { parseFrontmatter } from "../home/dot_local/share/agent-knowledge/core/frontmatter.ts";
import { keyToRepoSlug } from "../home/dot_local/share/agent-knowledge/core/repo-key.ts";
import {
  KnowledgeError,
  type ReposConfig,
  type RunGit,
} from "../home/dot_local/share/agent-knowledge/core/types.ts";
import { checkFreshness } from "../home/dot_local/share/agent-knowledge/storage/freshness.ts";
import {
  verifyNote,
  writeNote,
} from "../home/dot_local/share/agent-knowledge/storage/vault-mutations.ts";
import { initVault } from "../home/dot_local/share/agent-knowledge/storage/vault-scan.ts";

const HUMAN_CLI: CallerFacts = {
  channel: "cli",
  stdinIsTty: true,
  stdoutIsTty: true,
  envNames: ["HOME", "PATH"],
  processChain: {
    ok: true,
    entries: [
      { pid: 300, comm: "node", ppid: 50 },
      { pid: 50, comm: "zsh", ppid: 1 },
      { pid: 1, comm: "systemd", ppid: 0 },
    ],
    pid1Comm: "systemd",
  },
  platform: "linux",
};

const MCP_CALLER: CallerFacts = {
  channel: "mcp",
  stdinIsTty: false,
  stdoutIsTty: false,
  envNames: [],
  processChain: { ok: false, reason: "n/a" },
  platform: "linux",
};

const REPO_CLEAN = "github.com/my-org/clean-repo";
const REPO_DIRTY = "github.com/my-org/dirty-repo";
const REPO_MISSING_PATH = "github.com/my-org/missing-repo";
const REPO_UNKNOWN = "github.com/my-org/unknown-repo";
const REPO_UNCHECKED = "github.com/my-org/unchecked-repo";
const OLD_SHA = "1111111";
const NEW_HEAD_SHA = "9999999";

test("contract AK-6: check-freshness classifies clean/dirty/missing/unknown/unchecked offline and verify updates verified_commit", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-fresh-")));
  try {
    const vault = join(root, "knowledge");
    const cleanRepoDir = join(root, "clean-repo");
    const dirtyRepoDir = join(root, "dirty-repo");
    const missingRepoDir = join(root, "missing-repo");
    const unknownRepoDir = join(root, "unknown-repo");
    for (const d of [
      cleanRepoDir,
      dirtyRepoDir,
      missingRepoDir,
      unknownRepoDir,
    ]) {
      mkdirSync(join(d, ".git"), { recursive: true });
    }

    let seq = 0;
    const commits: string[] = [];
    const observedRepoCommands: string[][] = [];

    const runGit: RunGit = (args) => {
      if (args[0] === "init") {
        mkdirSync(join(vault, ".git"), { recursive: true });
        return { ok: true, stdout: "" };
      }
      if (args.includes("fetch")) {
        throw new Error("git fetch must never be invoked offline");
      }
      if (args[0] === "-C") {
        observedRepoCommands.push([...args]);
        const repoDir = args[1] ?? "";
        const sub = args.slice(2);
        if (sub[0] === "rev-parse") {
          if (
            repoDir === unknownRepoDir &&
            sub[sub.length - 1] === "origin/missing-branch"
          ) {
            return { ok: false, status: 128 };
          }
          return { ok: true, stdout: NEW_HEAD_SHA };
        }
        if (sub[0] === "log") {
          return { ok: true, stdout: "2026-12-01T12:00:00+09:00" };
        }
        if (sub[0] === "cat-file" && sub[1] === "-e") {
          if (repoDir === missingRepoDir) return { ok: false, status: 128 };
          return { ok: true, stdout: "" };
        }
        if (sub[0] === "cat-file" && sub[1] === "-t") {
          if (sub[sub.length - 1] === "deadbeef")
            return { ok: false, status: 128 };
          return { ok: true, stdout: "commit" };
        }
        if (sub[0] === "rev-list" && sub[1] === "--count") {
          if (repoDir === dirtyRepoDir) return { ok: true, stdout: "3" };
          return { ok: true, stdout: "0" };
        }
        if (sub[0] === "diff" && sub[1] === "--shortstat") {
          return {
            ok: true,
            stdout: " 1 file changed, 12 insertions(+), 4 deletions(-)",
          };
        }
        return { ok: false, status: 1 };
      }

      const wt = args.indexOf("--work-tree");
      const sub = wt !== -1 ? args.slice(wt + 2) : args;
      if (sub[0] === "rev-parse") {
        return commits.length > 0
          ? { ok: true, stdout: commits[commits.length - 1] ?? "" }
          : { ok: false, status: 128 };
      }
      if (sub[0] === "status") {
        return { ok: true, stdout: commits.length === 0 ? "?? AGENTS.md" : "" };
      }
      if (sub[0] === "add") return { ok: true, stdout: "" };
      if (sub.includes("commit")) {
        const sha = (++seq).toString(16).padStart(40, "c");
        commits.push(sha);
        return { ok: true, stdout: "" };
      }
      return { ok: false, status: 1 };
    };

    initVault(vault, runGit);

    const reposConfig: ReposConfig = {
      version: 1,
      repos: {
        [REPO_CLEAN]: {
          groups: [],
          local_path: cleanRepoDir,
          default_branch: "origin/main",
        },
        [REPO_DIRTY]: {
          groups: [],
          local_path: dirtyRepoDir,
          default_branch: "origin/main",
        },
        [REPO_MISSING_PATH]: {
          groups: [],
          local_path: missingRepoDir,
          default_branch: "origin/main",
        },
        [REPO_UNKNOWN]: {
          groups: [],
          local_path: unknownRepoDir,
          default_branch: "origin/missing-branch",
        },
        // REPO_UNCHECKED intentionally omitted (missing local_path / repo entry)
      },
    };

    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "service-links",
      title: "Service Links",
      scope: `project:${REPO_DIRTY}`,
      category: "architecture",
      relatedTargets: [
        { repo: REPO_CLEAN, verified_commit: OLD_SHA, paths: ["src/ok.ts"] },
        {
          repo: REPO_DIRTY,
          verified_commit: OLD_SHA,
          paths: ["src/changed.ts", "src/unreachable.ts"],
        },
        {
          repo: REPO_MISSING_PATH,
          verified_commit: OLD_SHA,
          paths: ["src/deleted.ts"],
        },
        {
          repo: REPO_UNKNOWN,
          verified_commit: OLD_SHA,
          paths: ["src/unknown-branch.ts"],
        },
        {
          repo: REPO_UNCHECKED,
          verified_commit: OLD_SHA,
          paths: ["src/remote-only.ts"],
        },
      ],
      body: "Links across repos.\n",
      extraScalars: [["verified_owner", "api-team"]],
      caller: MCP_CALLER,
      now: new Date("2026-12-01T00:00:00Z"),
      runGit,
    });

    // Separate note testing unreachable SHA (`deadbeef`) classification -> unknown
    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "unreachable-sha-doc",
      title: "Unreachable SHA",
      scope: `project:${REPO_CLEAN}`,
      category: "domain",
      relatedTargets: [
        {
          repo: REPO_CLEAN,
          verified_commit: "deadbeef",
          paths: ["src/unreachable-sha.ts"],
        },
      ],
      body: "Unreachable commit test.\n",
      caller: MCP_CALLER,
      now: new Date("2026-12-01T00:00:00Z"),
      runGit,
    });

    const noteRel = `projects/${keyToRepoSlug(REPO_DIRTY)}/architecture/service-links.md`;
    const beforeNoteRaw = readFileSync(join(vault, noteRel), "utf8");

    const storedBatches: number[] = [];
    const fresh = await checkFreshness({
      vaultDir: vault,
      reposConfig,
      runGit,
      freshnessStore: async (recs) => {
        storedBatches.push(recs.length);
        return { ok: true };
      },
    });
    assert.equal(fresh.storeUpdated, true);
    assert.deepEqual(storedBatches, [7]);
    assert.equal(
      observedRepoCommands.some((c) => c.includes("fetch")),
      false,
    );

    const byPath = new Map(fresh.records.map((r) => [r.repoPath, r]));
    assert.equal(byPath.get("src/ok.ts")?.pathStatus, "clean");
    assert.equal(byPath.get("src/changed.ts")?.pathStatus, "dirty");
    assert.equal(byPath.get("src/changed.ts")?.dirtyCommits, 3);
    assert.equal(byPath.get("src/changed.ts")?.dirtyLines, 16);
    assert.equal(byPath.get("src/deleted.ts")?.pathStatus, "missing");
    assert.equal(byPath.get("src/unknown-branch.ts")?.pathStatus, "unknown");
    assert.equal(byPath.get("src/unreachable-sha.ts")?.pathStatus, "unknown");
    assert.equal(byPath.get("src/remote-only.ts")?.pathStatus, "unchecked");
    // Markdown unchanged
    assert.equal(readFileSync(join(vault, noteRel), "utf8"), beforeNoteRaw);

    // FreshnessStorePort failure surfaced without swallowing and Markdown untouched
    const failStore = await checkFreshness({
      vaultDir: vault,
      reposConfig,
      runGit,
      freshnessStore: async () => ({ ok: false, error: "db readonly" }),
    });
    assert.equal(failStore.storeUpdated, false);
    assert.equal(failStore.storeError, "db readonly");

    // Bad pathspec magic and non-hex verified_commit rejected BEFORE hitting Git
    const evilRel = `projects/${keyToRepoSlug(REPO_CLEAN)}/domain/evil-note.md`;
    mkdirSync(join(vault, `projects/${keyToRepoSlug(REPO_CLEAN)}/domain`), {
      recursive: true,
    });
    writeFileSync(
      join(vault, evilRel),
      [
        "---",
        "schema_version: 1",
        "id: evil-note",
        "title: Evil",
        `scope: project:${REPO_CLEAN}`,
        "category: domain",
        "status: active",
        "decay_profile: none",
        "created: 2026-12-01",
        "updated: 2026-12-01",
        "verified_at: 2026-12-01",
        "tags: []",
        "related_targets:",
        `  - repo: ${REPO_CLEAN}`,
        "    verified_commit: HEAD~1",
        "    paths:",
        '      - ":(glob)src/**"',
        "---",
        "Bad target.\n",
      ].join("\n"),
    );
    observedRepoCommands.length = 0;
    await assert.rejects(
      () => checkFreshness({ vaultDir: vault, reposConfig, runGit }),
      (err) => err instanceof KnowledgeError && err.exitCode === 1,
    );
    assert.equal(observedRepoCommands.length, 0);
    rmSync(join(vault, evilRel));

    // global note cannot be verified via MCP
    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "global-doc",
      title: "Global Doc",
      scope: "global",
      category: "domain",
      body: "Global.\n",
      caller: HUMAN_CLI,
      runGit,
    });
    await assert.rejects(
      () =>
        verifyNote({
          vaultDir: vault,
          id: "global-doc",
          reason: "Verified from agent",
          reposConfig,
          caller: MCP_CALLER,
          runGit,
        }),
      (err) => err instanceof KnowledgeError && err.code === "mcp-forbidden",
    );

    // verifyNote fails closed if a repo branch cannot resolve and no explicit commit was given
    await assert.rejects(
      () =>
        verifyNote({
          vaultDir: vault,
          id: "service-links",
          reason: "Missing branch",
          repoCommits: { [REPO_UNCHECKED]: "abcdef1" },
          reposConfig,
          caller: MCP_CALLER,
          runGit,
        }),
      (err) => err instanceof KnowledgeError && err.code === "git-failed",
    );

    // verifyNote on project note succeeds over MCP, keeps extraScalars, and reports IndexSyncPort failure
    const verifyRes = await verifyNote({
      vaultDir: vault,
      id: "service-links",
      reason: "Confirmed against new HEAD",
      repoCommits: {
        [REPO_UNCHECKED]: "abcdef1",
        [REPO_UNKNOWN]: "2222222",
      },
      reposConfig,
      caller: MCP_CALLER,
      now: new Date("2026-12-02T00:00:00Z"),
      runGit,
      indexSync: async () => ({ ok: false, error: "index busy" }),
    });
    assert.equal(verifyRes.committed, true);
    assert.equal(verifyRes.indexUpdated, false);
    assert.equal(verifyRes.indexError, "index busy");
    assert.equal(existsSync(join(vault, ".git", "knowledge.lock")), false);

    const verifiedParsed = parseFrontmatter(
      readFileSync(join(vault, noteRel), "utf8"),
    );
    assert.equal(verifiedParsed.frontmatter.verified_at, "2026-12-02");
    assert.deepEqual(verifiedParsed.frontmatter.extraScalars, [
      ["verified_owner", "api-team"],
    ]);
    assert.equal(
      verifiedParsed.frontmatter.related_targets.find(
        (t) => t.repo === REPO_CLEAN,
      )?.verified_commit,
      NEW_HEAD_SHA,
    );
    assert.equal(
      verifiedParsed.frontmatter.related_targets.find(
        (t) => t.repo === REPO_UNCHECKED,
      )?.verified_commit,
      "abcdef1",
    );

    // Idempotent second verify on same day with unchanged targets commits nothing new
    const commitCountBefore = commits.length;
    const secondVerify = await verifyNote({
      vaultDir: vault,
      id: "service-links",
      reason: "Re-verify no-op",
      repoCommits: {
        [REPO_UNCHECKED]: "abcdef1",
        [REPO_UNKNOWN]: "2222222",
      },
      reposConfig,
      caller: MCP_CALLER,
      now: new Date("2026-12-02T00:00:00Z"),
      runGit,
    });
    assert.equal(secondVerify.committed, true);
    assert.equal(commits.length, commitCountBefore);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
