import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";

/** The directory name a linked worktree shares with its main worktree. */
export const SHARED_TMP_NAME = ".tmp";

export type LinkedWorktree =
  | { kind: "same-repo"; root: string }
  | { kind: "not-linked" | "different-repo" | "unverifiable" };

function commonDirectory(root: string): string | null {
  try {
    const dotGit = join(root, ".git");
    if (lstatSync(dotGit).isDirectory()) return realpathSync(dotGit);
    const gitdir = readGitdirFile(root);
    if (gitdir === null) return null;
    const common = readFileSync(join(gitdir, "commondir"), "utf8").trim();
    return common ? realpathSync(resolve(gitdir, common)) : null;
  } catch {
    return null;
  }
}

/** Find the nearest repository boundary without invoking git, including missing targets. */
export function findLinkedWorktree(
  target: string,
  root: string,
): LinkedWorktree {
  let dir = resolve(target);
  for (;;) {
    let stat;
    try {
      stat = lstatSync(join(dir, ".git"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR")
        return { kind: "unverifiable" };
    }
    if (stat) {
      if (!stat.isFile()) return { kind: "not-linked" };
      const common = commonDirectory(dir);
      const rootCommon = commonDirectory(root);
      if (common === null || rootCommon === null)
        return { kind: "unverifiable" };
      return common === rootCommon
        ? { kind: "same-repo", root: dir }
        : { kind: "different-repo" };
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: "not-linked" };
    dir = parent;
  }
}

/** Re-spell a linked worktree's shared .tmp through the workflow's fixed root. */
export function spellWorktreeTmp(target: string, root: string): string {
  const normalized = resolve(target);
  const worktree = findLinkedWorktree(normalized, root);
  if (worktree.kind !== "same-repo") return target;
  const tmp = join(worktree.root, SHARED_TMP_NAME);
  if (normalized !== tmp && !normalized.startsWith(`${tmp}/`)) return target;
  try {
    const rootTmp = join(root, SHARED_TMP_NAME);
    if (realpathSync(tmp) === realpathSync(rootTmp)) {
      return join(rootTmp, relative(tmp, normalized));
    }
  } catch {
    // An absent or unreadable .tmp cannot establish an alias.
  }
  return target;
}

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
  beforeMainLink?: () => void,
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
    const paths = sharedTmpPaths(mainRoot);
    if (!paths) throw new Error("cannot determine shared store");
    const result = migrateSharedTmp(paths, beforeMainLink);
    symlinkSync(result.ok ? paths.store : mainTmp, link);
    // A `.tmp/` pattern matches directories only: the link itself would show
    // as untracked, and the worktree would never look clean to the cleanup.
    if (!isIgnored(".tmp")) {
      mkdirSync(dirname(excludeFile), { recursive: true });
      appendFileSync(excludeFile, "/.tmp\n");
    }
    return result.ok
      ? { kind: "linked" }
      : { kind: "warning", message: result.message };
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

export function sharedTmpPaths(
  root: string,
): { mainRoot: string; store: string } | null {
  try {
    const dotGit = join(root, ".git");
    const gitdir = readGitdirFile(root);
    let commonDir: string;
    if (gitdir !== null) {
      const raw = readFileSync(join(gitdir, "commondir"), "utf8").trim();
      if (!raw) return null;
      commonDir = realpathSync(resolve(gitdir, raw));
    } else {
      if (!lstatSync(dotGit).isDirectory()) return null;
      commonDir = realpathSync(dotGit);
    }
    if (basename(commonDir) !== ".git") return null;
    const mainRoot = dirname(commonDir);
    const state = process.env.XDG_STATE_HOME;
    const stateRoot =
      state && isAbsolute(state)
        ? state
        : join(process.env.HOME || homedir(), ".local", "state");
    const hash = createHash("sha256")
      .update(commonDir)
      .digest("hex")
      .slice(0, 12);
    return {
      mainRoot,
      store: join(stateRoot, "shared-tmp", `${basename(mainRoot)}-${hash}`),
    };
  } catch {
    return null;
  }
}

function isPrivateDir(path: string): boolean {
  const stat = lstatSync(path);
  return (
    stat.isDirectory() &&
    !stat.isSymbolicLink() &&
    stat.uid === process.getuid?.() &&
    (stat.mode & 0o7777) === 0o700
  );
}

export function migrateSharedTmp(
  paths: {
    mainRoot: string;
    store: string;
  },
  beforeMainLink?: () => void,
): { ok: true } | { ok: false; message: string } {
  const parent = dirname(paths.store);
  const lock = `${paths.store}.lock`;
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!isPrivateDir(parent))
      throw new Error("shared store parent is not private");
    let locked = false;
    for (let i = 0; i < 200; i++) {
      try {
        mkdirSync(lock, { mode: 0o700 });
        locked = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    if (!locked)
      throw new Error(
        `migration lock is busy: ${lock}; if no worktree creation is running, remove that directory and retry`,
      );
    try {
      return migrateSharedTmpLocked(paths, beforeMainLink);
    } finally {
      rmdirSync(lock);
    }
  } catch (error) {
    return {
      ok: false,
      message: `migration stopped (${String(error)}); ${join(paths.mainRoot, ".tmp")}; ${paths.store}; isolated sessions cannot write wfDir. Check both locations and retry.`,
    };
  }
}

function migrateSharedTmpLocked(
  paths: {
    mainRoot: string;
    store: string;
  },
  beforeMainLink?: () => void,
): { ok: true } | { ok: false; message: string } {
  const mainTmp = join(paths.mainRoot, SHARED_TMP_NAME);
  const warning = (detail: string) => ({
    ok: false as const,
    message: `${detail}; ${mainTmp}; ${paths.store}; isolated sessions cannot write wfDir. Compare the two locations and reconcile them before retrying.`,
  });
  let moved = false;
  try {
    mkdirSync(dirname(paths.store), { recursive: true, mode: 0o700 });
    if (!isPrivateDir(dirname(paths.store)))
      return warning("shared store parent is not private");
    let mainStat;
    try {
      mainStat = lstatSync(mainTmp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (mainStat?.isSymbolicLink()) {
      if (
        isPrivateDir(paths.store) &&
        realpathSync(mainTmp) === realpathSync(paths.store)
      )
        return { ok: true };
      return warning("main .tmp points elsewhere");
    }
    if (mainStat && !mainStat.isDirectory())
      return warning("main .tmp is not a directory");
    if (mainStat) {
      try {
        lstatSync(paths.store);
        return warning("shared store already exists");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        renameSync(mainTmp, paths.store);
        moved = true;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" &&
          sharedTmpTarget(paths.mainRoot) === realpathSync(paths.store)
        )
          return { ok: true };
        throw error;
      }
      chmodSync(paths.store, 0o700);
    } else {
      try {
        mkdirSync(paths.store, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!isPrivateDir(paths.store))
        return warning("shared store is not private");
    }
    beforeMainLink?.();
    try {
      symlinkSync(paths.store, mainTmp);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "EEXIST" &&
        sharedTmpTarget(paths.mainRoot) === realpathSync(paths.store)
      )
        return { ok: true };
      throw error;
    }
    return { ok: true };
  } catch (error) {
    return warning(
      `migration stopped (${String(error)})${moved ? "; the original contents were moved to the store" : ""}`,
    );
  }
}

/**
 * The realpath of the shared `.tmp` when `<worktreeRoot>/.tmp` is one of the
 * two shapes the shared link takes, otherwise null.
 *
 * Read from the files git leaves (`.git` file or directory and `commondir`)
 * rather than by running git, because every hook call that resolves the
 * workflow dir goes through here.
 *
 * Only two shapes are accepted, so the containment checks that call it keep
 * rejecting every other redirect: the link resolves to the computed store
 * outside the checkout, and the store and its parent are real, private
 * (0700, owned by this user) directories; or, before migration, a linked
 * worktree's link resolves to the main worktree's real `.tmp`. A store that
 * is itself a symlink would let the guards treat its target as repo content.
 */
export function sharedTmpTarget(worktreeRoot: string): string | null {
  const link = join(worktreeRoot, SHARED_TMP_NAME);
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    const paths = sharedTmpPaths(worktreeRoot);
    if (!paths) return null;
    try {
      if (
        isPrivateDir(dirname(paths.store)) &&
        isPrivateDir(paths.store) &&
        realpathSync(link) === realpathSync(paths.store)
      )
        return realpathSync(paths.store);
    } catch {
      /* A missing store may still be a legacy link. */
    }
    if (realpathSync(worktreeRoot) === paths.mainRoot) return null;
    const mainTmp = join(paths.mainRoot, SHARED_TMP_NAME);
    const mainTmpStat = lstatSync(mainTmp);
    if (mainTmpStat.isSymbolicLink() || !mainTmpStat.isDirectory()) return null;
    if (realpathSync(mainTmp) !== mainTmp) return null;
    return realpathSync(link) === mainTmp ? mainTmp : null;
  } catch {
    return null;
  }
}
