import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { EMPTY_REPOS_CONFIG, parseReposConfig } from "../core/repos-config.ts";
import { KnowledgeError, type ReposConfig } from "../core/types.ts";

/**
 * Symlink and TOCTOU defense boundary:
 * Node 24 standard `node:fs` does not expose `openat(2)` or `renameat(2)`.
 * Every directory segment and leaf file under the vault is traversed with
 * `O_NOFOLLOW` + `fstatSync` checks, and all legitimate vault mutations are
 * serialized under `.git/knowledge.lock`. A concurrent same-UID attacker
 * swapping an ancestor directory between `openDirSegmentsNoFollow` and
 * `renameSync` / `git` subprocess execution remains an explicit same-UID
 * kernel boundary (`plan-1.md` T3).
 */

const O_DIR_NOFOLLOW =
  constants.O_RDONLY |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);
const O_FILE_RDONLY = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const O_FILE_EXCL_CREATE =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function assertExpectedUid(uid: number, label: string): void {
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && uid !== currentUid) {
    throw new KnowledgeError(
      2,
      "untrusted-owner",
      `Unexpected owner UID (${uid}) on ${label}`,
    );
  }
}

export function assertSafeGitDir(vaultRootReal: string): string {
  const gitPath = join(vaultRootReal, ".git");
  let st;
  try {
    st = lstatSync(gitPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new KnowledgeError(
        2,
        "vault-not-initialized",
        `Vault is not initialized (missing .git): ${vaultRootReal}`,
      );
    }
    throw new KnowledgeError(
      2,
      "invalid-vault-git",
      `Cannot inspect vault .git directory: ${gitPath}`,
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new KnowledgeError(
      2,
      "invalid-vault-git",
      `Vault .git must be a real directory (symlinks and gitdir files are rejected): ${gitPath}`,
    );
  }
  let fd: number;
  try {
    fd = openSync(gitPath, O_DIR_NOFOLLOW);
  } catch (error) {
    throw new KnowledgeError(
      2,
      "invalid-vault-git",
      `Cannot open vault .git safely (${errorCode(error) ?? "error"}): ${gitPath}`,
    );
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isDirectory()) {
      throw new KnowledgeError(
        2,
        "invalid-vault-git",
        `Vault .git is not a directory: ${gitPath}`,
      );
    }
    assertExpectedUid(fdStat.uid, gitPath);
  } finally {
    closeSync(fd);
  }
  return gitPath;
}

export function resolveSafeVaultRoot(
  vaultPath: string,
  options: { requireGitDir?: boolean } = {},
): string {
  const requireGitDir = options.requireGitDir ?? true;
  if (!vaultPath || vaultPath.trim() === "") {
    throw new KnowledgeError(2, "invalid-vault-root", "Vault path is empty");
  }

  let st;
  try {
    st = lstatSync(vaultPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new KnowledgeError(
        2,
        "vault-not-initialized",
        `Vault directory does not exist: ${vaultPath}`,
      );
    }
    throw new KnowledgeError(
      2,
      "invalid-vault-root",
      `Cannot inspect vault path: ${vaultPath}`,
    );
  }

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

  const vaultRootReal = realpathSync(vaultPath);
  let rootFd: number;
  try {
    rootFd = openSync(vaultRootReal, O_DIR_NOFOLLOW);
  } catch (error) {
    throw new KnowledgeError(
      2,
      "invalid-vault-root",
      `Cannot open vault root safely (${errorCode(error) ?? "error"}): ${vaultRootReal}`,
    );
  }
  try {
    const fdStat = fstatSync(rootFd);
    if (!fdStat.isDirectory()) {
      throw new KnowledgeError(
        2,
        "invalid-vault-root",
        `Vault root is not a directory: ${vaultRootReal}`,
      );
    }
    assertExpectedUid(fdStat.uid, vaultRootReal);
  } finally {
    closeSync(rootFd);
  }

  if (requireGitDir) {
    assertSafeGitDir(vaultRootReal);
  } else {
    // Even before init, reject a pre-existing .git file or symlink
    try {
      assertSafeGitDir(vaultRootReal);
    } catch (error) {
      if (
        error instanceof KnowledgeError &&
        error.code === "vault-not-initialized"
      ) {
        // .git absent before git init — allowed when requireGitDir is false
      } else {
        throw error;
      }
    }
  }

  return vaultRootReal;
}

function assertSafeSegment(seg: string): void {
  if (
    seg.length === 0 ||
    seg === "." ||
    seg === ".." ||
    seg.includes("/") ||
    seg.includes("\\") ||
    seg.includes("\0")
  ) {
    throw new KnowledgeError(
      2,
      "invalid-vault-path",
      `Unsafe vault path segment: ${seg}`,
    );
  }
}

export function splitRelPathSegments(relPath: string): string[] {
  if (
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.endsWith("/")
  ) {
    throw new KnowledgeError(
      2,
      "invalid-vault-path",
      `Invalid vault relative path: ${relPath}`,
    );
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    assertSafeSegment(seg);
  }
  return segments;
}

export function openDirSegmentsNoFollow(
  vaultRootReal: string,
  relSegments: readonly string[],
  options: { createMissing?: boolean } = {},
): string {
  const createMissing = options.createMissing === true;
  let rootFd: number;
  try {
    rootFd = openSync(vaultRootReal, O_DIR_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Vault root failed O_NOFOLLOW check: ${vaultRootReal}`,
      );
    }
    throw new KnowledgeError(
      2,
      "invalid-vault-root",
      `Cannot open vault root (${code ?? "error"}): ${vaultRootReal}`,
    );
  }
  try {
    const st = fstatSync(rootFd);
    if (!st.isDirectory()) {
      throw new KnowledgeError(
        2,
        "invalid-vault-root",
        `Vault root is not a directory: ${vaultRootReal}`,
      );
    }
    assertExpectedUid(st.uid, vaultRootReal);
  } finally {
    closeSync(rootFd);
  }

  let curPath = vaultRootReal;
  for (const seg of relSegments) {
    assertSafeSegment(seg);
    curPath = join(curPath, seg);
    let existingStat;
    try {
      existingStat = lstatSync(curPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT" && createMissing) {
        mkdirSync(curPath, { mode: 0o700 });
        existingStat = lstatSync(curPath);
      } else {
        throw error;
      }
    }
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Symlink or non-directory segment rejected under vault: ${curPath}`,
      );
    }
    let segFd: number;
    try {
      segFd = openSync(curPath, O_DIR_NOFOLLOW);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ELOOP" || code === "ENOTDIR") {
        throw new KnowledgeError(
          2,
          "symlink-rejected",
          `Directory segment failed O_NOFOLLOW check: ${curPath}`,
        );
      }
      throw error;
    }
    try {
      const fdStat = fstatSync(segFd);
      if (!fdStat.isDirectory()) {
        throw new KnowledgeError(
          2,
          "symlink-rejected",
          `Path segment is not a directory: ${curPath}`,
        );
      }
      assertExpectedUid(fdStat.uid, curPath);
    } finally {
      closeSync(segFd);
    }
  }

  const resolvedCur = realpathSync(curPath);
  const expected = join(vaultRootReal, ...relSegments);
  if (resolvedCur !== expected) {
    throw new KnowledgeError(
      2,
      "symlink-rejected",
      `Resolved directory escaped vault root: ${curPath}`,
    );
  }
  return curPath;
}

export function readTextFileSafeUnderVault(
  vaultRootReal: string,
  relPath: string,
): string {
  const segments = splitRelPathSegments(relPath);
  const fileName = segments[segments.length - 1] ?? "";
  const parentSegs = segments.slice(0, -1);
  const parentDir = openDirSegmentsNoFollow(vaultRootReal, parentSegs, {
    createMissing: false,
  });
  const absPath = join(parentDir, fileName);

  const st = lstatSync(absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new KnowledgeError(
      2,
      "symlink-rejected",
      `Symlink or non-regular file rejected: ${relPath}`,
    );
  }

  let fd: number;
  try {
    fd = openSync(absPath, O_FILE_RDONLY);
  } catch (error) {
    if (errorCode(error) === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Symlink rejected on open(O_NOFOLLOW): ${relPath}`,
      );
    }
    throw error;
  }

  let text: string;
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Target is not a regular file: ${relPath}`,
      );
    }
    assertExpectedUid(fdStat.uid, relPath);
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  const resolved = realpathSync(absPath);
  const expected = join(vaultRootReal, ...segments);
  if (resolved !== expected) {
    throw new KnowledgeError(
      2,
      "symlink-rejected",
      `Resolved file path escaped vault: ${relPath}`,
    );
  }
  return text;
}

export function writeTextFileAtomicUnderVault(
  vaultRootReal: string,
  relPath: string,
  content: string,
): string {
  const segments = splitRelPathSegments(relPath);
  const fileName = segments[segments.length - 1] ?? "";
  const parentSegs = segments.slice(0, -1);
  const parentDir = openDirSegmentsNoFollow(vaultRootReal, parentSegs, {
    createMissing: true,
  });
  const targetPath = join(parentDir, fileName);

  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Cannot overwrite symlink or non-regular file: ${relPath}`,
      );
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  const tmpName = `.tmp.${fileName}.${process.pid}.${randomBytes(4).toString("hex")}`;
  const tmpPath = join(parentDir, tmpName);
  const fd = openSync(tmpPath, O_FILE_EXCL_CREATE, 0o600);
  try {
    const bytes = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  renameSync(tmpPath, targetPath);

  const postStat = lstatSync(targetPath);
  if (postStat.isSymbolicLink() || !postStat.isFile()) {
    throw new KnowledgeError(
      2,
      "symlink-rejected",
      `Post-write verification failed for ${relPath}`,
    );
  }
  const postReal = realpathSync(targetPath);
  const expected = join(vaultRootReal, ...segments);
  if (postReal !== expected) {
    throw new KnowledgeError(
      2,
      "symlink-rejected",
      `Post-write path escaped vault root: ${relPath}`,
    );
  }
  return targetPath;
}

export function assertSafeLocalRepoDir(localPath: string): boolean {
  if (!localPath || !isAbsolute(localPath)) return false;
  for (let i = 0; i < localPath.length; i++) {
    const code = localPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  try {
    const dirStat = lstatSync(localPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;

    const fd = openSync(localPath, O_DIR_NOFOLLOW);
    try {
      if (!fstatSync(fd).isDirectory()) return false;
    } finally {
      closeSync(fd);
    }

    if (realpathSync(localPath) !== resolve(localPath)) return false;

    const gitPath = join(localPath, ".git");
    const gitStat = lstatSync(gitPath);
    if (gitStat.isSymbolicLink()) return false;
    if (!gitStat.isDirectory() && !gitStat.isFile()) return false;
    return true;
  } catch {
    return false;
  }
}

export function loadReposConfigFile(configDir: string): ReposConfig {
  try {
    const dirStat = lstatSync(configDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `Config directory cannot be a symlink or non-directory: ${configDir}`,
      );
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return EMPTY_REPOS_CONFIG;
    }
    throw error;
  }

  const reposJsonPath = join(configDir, "repos.json");
  let fd: number;
  try {
    fd = openSync(reposJsonPath, O_FILE_RDONLY);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return EMPTY_REPOS_CONFIG;
    if (code === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `repos.json cannot be a symlink: ${reposJsonPath}`,
      );
    }
    throw new KnowledgeError(
      2,
      "config-read-error",
      `Failed to open repos.json (${code ?? "error"}): ${reposJsonPath}`,
    );
  }

  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new KnowledgeError(
        2,
        "config-read-error",
        `repos.json is not a regular file: ${reposJsonPath}`,
      );
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  return parseReposConfig(raw);
}
