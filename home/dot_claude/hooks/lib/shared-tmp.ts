import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** The directory name a linked worktree shares with its main worktree. */
export const SHARED_TMP_NAME = ".tmp";

/**
 * Link `<worktreeRoot>/.tmp` to `<mainRoot>/.tmp` (absolute), creating the
 * main one when missing. An existing `.tmp` of any other shape is left alone
 * and reported, so nothing written there is hidden behind the link.
 */
export function linkSharedTmp(
  worktreeRoot: string,
  mainRoot: string,
  isIgnored: (path: ".tmp/" | ".tmp") => boolean,
  excludeFile: string,
):
  | { kind: "linked" | "unchanged" | "not-ignored" }
  | { kind: "warning"; message: string } {
  try {
    const mainTmp = join(mainRoot, SHARED_TMP_NAME);
    const link = join(worktreeRoot, SHARED_TMP_NAME);
    try {
      const stat = lstatSync(link);
      if (stat.isSymbolicLink() && realpathSync(link) === realpathSync(mainTmp))
        return { kind: "unchanged" };
      return { kind: "warning", message: `${link} already exists` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A dangling link exists even though realpath cannot resolve it.
      try {
        lstatSync(link);
        return { kind: "warning", message: `${link} already exists` };
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing;
      }
    }
    // A repository that does not ignore .tmp has chosen not to use it as
    // scratch space; linking would show the link as an untracked change.
    if (!isIgnored(".tmp/")) return { kind: "not-ignored" };
    mkdirSync(mainTmp, { recursive: true });
    symlinkSync(mainTmp, link);
    // A `.tmp/` pattern matches directories only: the link itself would show
    // as untracked, and the worktree would never look clean to the cleanup.
    if (!isIgnored(".tmp")) {
      mkdirSync(dirname(excludeFile), { recursive: true });
      appendFileSync(excludeFile, "/.tmp\n");
    }
    return { kind: "linked" };
  } catch (error) {
    return {
      kind: "warning",
      message: `cannot link shared .tmp: ${String(error)}`,
    };
  }
}

function readGitdirFile(worktreeRoot: string): string | null {
  const dotGit = join(worktreeRoot, ".git");
  try {
    if (!lstatSync(dotGit).isFile()) return null;
    const match = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (!match) return null;
    const gitdir = (match[1] as string).trim();
    return isAbsolute(gitdir) ? gitdir : resolve(worktreeRoot, gitdir);
  } catch {
    return null;
  }
}

/**
 * The realpath of the main worktree's `.tmp` when `<worktreeRoot>/.tmp` is
 * the shared link `git-worktree-create` and the WorktreeCreate hook make,
 * otherwise null.
 *
 * Read from the files `git worktree add` leaves (`.git` file and
 * `commondir`) rather than by running git, because every hook call that
 * resolves the workflow dir goes through here.
 *
 * Only this one shape is accepted, so the containment checks that call it
 * keep rejecting every other redirect: `<worktreeRoot>/.tmp` itself is a
 * symlink, the checkout is a linked worktree of a non-bare repository, the
 * main worktree's `.tmp` is a real directory, and the link resolves to it.
 */
export function sharedTmpTarget(worktreeRoot: string): string | null {
  const link = join(worktreeRoot, SHARED_TMP_NAME);
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    const gitdir = readGitdirFile(worktreeRoot);
    if (gitdir === null) return null;
    const commondirRaw = readFileSync(join(gitdir, "commondir"), "utf8").trim();
    if (commondirRaw === "") return null;
    const commonDir = realpathSync(resolve(gitdir, commondirRaw));
    if (basename(commonDir) !== ".git") return null;
    const mainTmp = join(dirname(commonDir), SHARED_TMP_NAME);
    const mainTmpStat = lstatSync(mainTmp);
    if (mainTmpStat.isSymbolicLink() || !mainTmpStat.isDirectory()) return null;
    if (realpathSync(mainTmp) !== mainTmp) return null;
    return realpathSync(link) === mainTmp ? mainTmp : null;
  } catch {
    return null;
  }
}
