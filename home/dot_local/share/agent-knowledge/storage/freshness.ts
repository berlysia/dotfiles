import { parseFrontmatter } from "../core/frontmatter.ts";
import {
  isArchiveRelPath,
  isValidCommitSha,
  isValidDefaultBranch,
  isValidRepoPath,
} from "../core/paths.ts";
import { isValidRepoKey } from "../core/repo-key.ts";
import {
  KnowledgeError,
  type FreshnessRecordInput,
  type FreshnessStorePort,
  type ReposConfig,
  type RunGit,
} from "../core/types.ts";
import { assertSafeLocalRepoDir } from "./fs-safe.ts";
import { scanVaultNotes } from "./vault-scan.ts";

export type CheckFreshnessInput = {
  vaultDir: string;
  reposConfig: ReposConfig;
  runGit: RunGit;
  freshnessStore?: FreshnessStorePort;
  checkLocalPathSafe?: (localPath: string) => boolean;
};

export type CheckFreshnessResult = {
  records: readonly FreshnessRecordInput[];
  storeUpdated: boolean;
  storeError?: string;
};

function parseShortstatLines(stdout: string): number {
  const ins = /(\d+)\s+insertions?\(\+\)/.exec(stdout);
  const del = /(\d+)\s+deletions?\(-\)/.exec(stdout);
  const insertions = ins ? Number.parseInt(ins[1] ?? "0", 10) : 0;
  const deletions = del ? Number.parseInt(del[1] ?? "0", 10) : 0;
  return insertions + deletions;
}

function readRefUpdatedAt(
  runGit: RunGit,
  localPath: string,
  defaultBranch: string,
): string | null {
  const res = runGit(
    [
      "-C",
      localPath,
      "log",
      "-1",
      "--format=%cI",
      "--end-of-options",
      defaultBranch,
    ],
    localPath,
  );
  if (!res.ok) return null;
  const trimmed = res.stdout.trim();
  return trimmed === "" ? null : trimmed;
}

export async function checkFreshness(
  input: CheckFreshnessInput,
): Promise<CheckFreshnessResult> {
  const { notes } = scanVaultNotes(input.vaultDir);
  const isLocalSafe = input.checkLocalPathSafe ?? assertSafeLocalRepoDir;
  const records: FreshnessRecordInput[] = [];

  for (const note of notes) {
    if (isArchiveRelPath(note.relPath)) continue;
    const parsed = parseFrontmatter(note.raw);
    const fm = parsed.frontmatter;
    if (fm.status !== "active" && fm.status !== "stale") continue;

    for (const target of fm.related_targets) {
      if (!isValidRepoKey(target.repo)) {
        throw new KnowledgeError(
          1,
          "invalid-target-repo",
          `Invalid repo key in ${note.relPath}: ${target.repo}`,
        );
      }
      if (!isValidCommitSha(target.verified_commit)) {
        throw new KnowledgeError(
          1,
          "invalid-verified-commit",
          `Invalid verified_commit in ${note.relPath}: ${target.verified_commit}`,
        );
      }
      for (const repoPath of target.paths) {
        if (!isValidRepoPath(repoPath)) {
          throw new KnowledgeError(
            1,
            "invalid-target-path",
            `Invalid repo_path in ${note.relPath}: ${repoPath}`,
          );
        }
      }

      const repoEntry = input.reposConfig.repos[target.repo];
      const localPath = repoEntry?.local_path;
      const defaultBranch = repoEntry?.default_branch ?? "origin/main";

      if (!isValidDefaultBranch(defaultBranch)) {
        throw new KnowledgeError(
          1,
          "invalid-default-branch",
          `Invalid default_branch for ${target.repo}: ${defaultBranch}`,
        );
      }

      if (
        repoEntry === undefined ||
        localPath === undefined ||
        !isLocalSafe(localPath)
      ) {
        for (const repoPath of target.paths) {
          records.push({
            docId: fm.id,
            repoId: target.repo,
            repoPath,
            verifiedCommit: target.verified_commit,
            pathStatus: "unchecked",
            dirtyCommits: 0,
            dirtyLines: 0,
            refUpdatedAt: null,
          });
        }
        continue;
      }

      const branchRes = input.runGit(
        [
          "-C",
          localPath,
          "rev-parse",
          "--verify",
          "--end-of-options",
          defaultBranch,
        ],
        localPath,
      );
      if (!branchRes.ok) {
        for (const repoPath of target.paths) {
          records.push({
            docId: fm.id,
            repoId: target.repo,
            repoPath,
            verifiedCommit: target.verified_commit,
            pathStatus: "unknown",
            dirtyCommits: 0,
            dirtyLines: 0,
            refUpdatedAt: null,
          });
        }
        continue;
      }

      const refUpdatedAt = readRefUpdatedAt(
        input.runGit,
        localPath,
        defaultBranch,
      );

      for (const repoPath of target.paths) {
        const existsRes = input.runGit(
          ["-C", localPath, "cat-file", "-e", `${defaultBranch}:${repoPath}`],
          localPath,
        );
        if (!existsRes.ok) {
          records.push({
            docId: fm.id,
            repoId: target.repo,
            repoPath,
            verifiedCommit: target.verified_commit,
            pathStatus: "missing",
            dirtyCommits: 0,
            dirtyLines: 0,
            refUpdatedAt,
          });
          continue;
        }

        const commitTypeRes = input.runGit(
          [
            "-C",
            localPath,
            "cat-file",
            "-t",
            "--end-of-options",
            target.verified_commit,
          ],
          localPath,
        );
        if (!commitTypeRes.ok || commitTypeRes.stdout.trim() !== "commit") {
          records.push({
            docId: fm.id,
            repoId: target.repo,
            repoPath,
            verifiedCommit: target.verified_commit,
            pathStatus: "unknown",
            dirtyCommits: 0,
            dirtyLines: 0,
            refUpdatedAt,
          });
          continue;
        }

        const countRes = input.runGit(
          [
            "-C",
            localPath,
            "rev-list",
            "--count",
            `${target.verified_commit}..${defaultBranch}`,
            "--",
            repoPath,
          ],
          localPath,
        );
        if (!countRes.ok || !/^\d+$/.test(countRes.stdout.trim())) {
          records.push({
            docId: fm.id,
            repoId: target.repo,
            repoPath,
            verifiedCommit: target.verified_commit,
            pathStatus: "unknown",
            dirtyCommits: 0,
            dirtyLines: 0,
            refUpdatedAt,
          });
          continue;
        }

        const dirtyCommits = Number.parseInt(countRes.stdout.trim(), 10);
        if (dirtyCommits === 0) {
          records.push({
            docId: fm.id,
            repoId: target.repo,
            repoPath,
            verifiedCommit: target.verified_commit,
            pathStatus: "clean",
            dirtyCommits: 0,
            dirtyLines: 0,
            refUpdatedAt,
          });
          continue;
        }

        const diffRes = input.runGit(
          [
            "-C",
            localPath,
            "diff",
            "--shortstat",
            target.verified_commit,
            defaultBranch,
            "--",
            repoPath,
          ],
          localPath,
        );
        const dirtyLines = diffRes.ok ? parseShortstatLines(diffRes.stdout) : 0;
        records.push({
          docId: fm.id,
          repoId: target.repo,
          repoPath,
          verifiedCommit: target.verified_commit,
          pathStatus: "dirty",
          dirtyCommits,
          dirtyLines,
          refUpdatedAt,
        });
      }
    }
  }

  if (!input.freshnessStore) {
    return { records, storeUpdated: false };
  }

  try {
    const res = await input.freshnessStore(records);
    if (!res.ok) {
      return {
        records,
        storeUpdated: false,
        storeError: res.error,
      };
    }
    return { records, storeUpdated: true };
  } catch (error) {
    return {
      records,
      storeUpdated: false,
      storeError: error instanceof Error ? error.message : String(error),
    };
  }
}
