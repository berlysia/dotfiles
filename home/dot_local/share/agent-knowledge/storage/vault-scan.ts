import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { isVaultNoteRelPath } from "../core/paths.ts";
import {
  KnowledgeError,
  type RunGit,
  type VaultNoteRecord,
} from "../core/types.ts";
import {
  assertSafeGitDir,
  openDirSegmentsNoFollow,
  readTextFileSafeUnderVault,
  resolveSafeVaultRoot,
  writeTextFileAtomicUnderVault,
} from "./fs-safe.ts";
import { VAULT_GIT_AUTHOR, readVaultHeadSha, vaultGitArgs } from "./git.ts";

const DEFAULT_VAULT_AGENTS_MD = `# Agent Knowledge Vault

This directory is a pure-Markdown knowledge vault managed by \`agent-knowledge\`.

- \`global/{domain,architecture,runbooks}/\`: Human-maintained global principles.
- \`groups/<name>/{domain,architecture,runbooks}/\`: Shared group knowledge.
- \`projects/<repo_slug>/{domain,architecture,runbooks}/\`: Project-scoped knowledge.
- \`95_thinking/\`: Unindexed \`draft\` notes only.
- \`99_archive/\`: Retired or superseded notes preserved by relative path.

Do not add \`00_inbox/\` or executable scripts inside this vault.
`;

const VAULT_BASE_DIRS: ReadonlyArray<readonly string[]> = [
  ["global", "domain"],
  ["global", "architecture"],
  ["global", "runbooks"],
  ["groups"],
  ["projects"],
  ["95_thinking"],
  ["99_archive"],
];

export type InitVaultResult = {
  vaultDir: string;
  initialized: boolean;
  committed: boolean;
  commitSha?: string;
};

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export function initVault(vaultPath: string, runGit: RunGit): InitVaultResult {
  if (!vaultPath || vaultPath.trim() === "") {
    throw new KnowledgeError(2, "invalid-vault-root", "Vault path is empty");
  }

  let existsAsDir = false;
  try {
    const st = lstatSync(vaultPath);
    if (st.isSymbolicLink()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Vault root cannot be a symlink: ${vaultPath}`,
      );
    }
    if (!st.isDirectory()) {
      throw new KnowledgeError(
        2,
        "invalid-vault-root",
        `Vault root is not a directory: ${vaultPath}`,
      );
    }
    existsAsDir = true;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }

  if (!existsAsDir) {
    mkdirSync(vaultPath, { recursive: true, mode: 0o700 });
  }

  const vaultRootReal = resolveSafeVaultRoot(vaultPath, {
    requireGitDir: false,
  });

  let createdRepo = false;
  try {
    assertSafeGitDir(vaultRootReal);
  } catch (error) {
    if (
      error instanceof KnowledgeError &&
      error.code === "vault-not-initialized"
    ) {
      const initRes = runGit(["init", "-q"], vaultRootReal);
      if (!initRes.ok) {
        throw new KnowledgeError(
          2,
          "git-init-failed",
          `git init failed (status ${String(initRes.status)})`,
        );
      }
      assertSafeGitDir(vaultRootReal);
      createdRepo = true;
    } else {
      throw error;
    }
  }

  for (const segs of VAULT_BASE_DIRS) {
    openDirSegmentsNoFollow(vaultRootReal, segs, { createMissing: true });
  }

  let wroteAgentsMd = false;
  const agentsPath = join(vaultRootReal, "AGENTS.md");
  try {
    const agentsStat = lstatSync(agentsPath);
    if (agentsStat.isSymbolicLink() || !agentsStat.isFile()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `AGENTS.md cannot be a symlink or non-regular file: ${agentsPath}`,
      );
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    writeTextFileAtomicUnderVault(
      vaultRootReal,
      "AGENTS.md",
      DEFAULT_VAULT_AGENTS_MD,
    );
    wroteAgentsMd = true;
  }

  const headCheck = runGit(
    vaultGitArgs(vaultRootReal, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      "HEAD",
    ]),
    vaultRootReal,
  );
  const statusRes = runGit(
    vaultGitArgs(vaultRootReal, ["status", "--porcelain", "--", "AGENTS.md"]),
    vaultRootReal,
  );
  if (!statusRes.ok) {
    throw new KnowledgeError(
      2,
      "git-failed",
      `git status failed during init (status ${String(statusRes.status)})`,
    );
  }

  if (!headCheck.ok || wroteAgentsMd || statusRes.stdout.trim() !== "") {
    const addRes = runGit(
      vaultGitArgs(vaultRootReal, ["add", "--", "AGENTS.md"]),
      vaultRootReal,
    );
    if (!addRes.ok) {
      throw new KnowledgeError(
        2,
        "git-failed",
        `git add failed during init (status ${String(addRes.status)})`,
      );
    }
    const postStatus = runGit(
      vaultGitArgs(vaultRootReal, ["status", "--porcelain", "--", "AGENTS.md"]),
      vaultRootReal,
    );
    if (postStatus.ok && postStatus.stdout.trim() !== "") {
      const commitRes = runGit(
        vaultGitArgs(vaultRootReal, [
          ...VAULT_GIT_AUTHOR,
          "commit",
          "-q",
          "-m",
          "chore: initialize agent-knowledge vault",
        ]),
        vaultRootReal,
      );
      if (!commitRes.ok) {
        throw new KnowledgeError(
          2,
          "git-failed",
          `git commit failed during init (status ${String(commitRes.status)})`,
        );
      }
      const commitSha = readVaultHeadSha(runGit, vaultRootReal);
      return {
        vaultDir: vaultRootReal,
        initialized: createdRepo || wroteAgentsMd,
        committed: true,
        commitSha,
      };
    }
  }

  return {
    vaultDir: vaultRootReal,
    initialized: createdRepo || wroteAgentsMd,
    committed: false,
  };
}

const O_DIR_NOFOLLOW =
  constants.O_RDONLY |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

function walkVaultDir(
  vaultRootReal: string,
  relSegments: readonly string[],
  out: VaultNoteRecord[],
): void {
  const dirPath = openDirSegmentsNoFollow(vaultRootReal, relSegments, {
    createMissing: false,
  });

  // Verify the opened directory once more via O_NOFOLLOW before readdir
  const fd = openSync(dirPath, O_DIR_NOFOLLOW);
  try {
    if (!fstatSync(fd).isDirectory()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Expected directory at ${dirPath}`,
      );
    }
  } finally {
    closeSync(fd);
  }

  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  for (const entry of entries) {
    if (relSegments.length === 0 && entry.name === ".git") continue;
    const childRelSegs = [...relSegments, entry.name];
    const relPath = childRelSegs.join("/");

    if (entry.isSymbolicLink()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Symlink is forbidden inside vault: ${relPath}`,
      );
    }
    if (entry.isDirectory()) {
      walkVaultDir(vaultRootReal, childRelSegs, out);
      continue;
    }
    if (!entry.isFile()) {
      throw new KnowledgeError(
        2,
        "unsafe-vault-entry",
        `Unsupported special file inside vault: ${relPath}`,
      );
    }
    if (isVaultNoteRelPath(relPath)) {
      const raw = readTextFileSafeUnderVault(vaultRootReal, relPath);
      out.push({ relPath, raw });
    }
  }
}

export function scanVaultNotes(vaultPath: string): {
  vaultDir: string;
  notes: VaultNoteRecord[];
} {
  const vaultRootReal = resolveSafeVaultRoot(vaultPath, {
    requireGitDir: true,
  });
  const notes: VaultNoteRecord[] = [];
  walkVaultDir(vaultRootReal, [], notes);
  notes.sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );
  return { vaultDir: vaultRootReal, notes };
}
