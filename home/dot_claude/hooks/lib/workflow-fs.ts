import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { resolveWithMissingTail } from "./path-containment.ts";
import { SHARED_TMP_NAME, sharedTmpTarget } from "./shared-tmp.ts";

/**
 * Resolve `absPath` through symlinks and ensure the resolved path stays
 * under `wfDir` (workflow directory). Returns null when:
 *   - the path does not exist (realpathSync throws ENOENT)
 *   - the resolved path escapes wfDir (symlink redirection / traversal)
 *
 * Used by P9 / P10 / P12 hooks (plan-1) to defend against unintended file
 * reads via symlinks pointing outside the workflow directory. Spec K7 / Sec3.
 *
 * Accepts `wfDir` itself, and returns null for a path that does not exist yet.
 * `isStrictlyUnderProjectSubdir` below is the opposite on both counts: it
 * rejects its base, and it accepts a not-yet-created descendant. Do not merge
 * them.
 */
export function realpathInsideWorkflowDir(
  absPath: string,
  wfDir: string,
): string | null {
  let resolved: string;
  let realWfDir: string;
  try {
    resolved = realpathSync(absPath);
    // wfDir is lexical; through a shared `.tmp` its files resolve under the
    // main worktree, so the comparison is made against where wfDir lands.
    realWfDir = realpathSync(wfDir);
  } catch {
    return null;
  }
  if (resolved !== realWfDir && !resolved.startsWith(`${realWfDir}/`)) {
    return null;
  }
  return resolved;
}

/**
 * Decide whether `candidate` lies strictly inside `<projectRoot>/<subdir>`.
 *
 * Deliberately NOT shared with `realpathInsideWorkflowDir` above: that one
 * ACCEPTS the base itself (writing to the workflow dir is legitimate), this one
 * REJECTS it (accepting `.tmp/sessions` as a workflow dir would make every
 * session share one directory). They are opposite on absence too: that one
 * returns null for a path that does not exist yet, this one accepts a
 * not-yet-created descendant, because a pin may name a session dir before
 * anything has been written to it. Merging them would flip both cases and
 * silently reopen the hole spec K11 names.
 *
 * Three escapes are closed, in the order the checks appear:
 *
 * 1. The base must be the literal `<root>/<subdir>` after resolution. If that
 *    path is a symlink, the containment basis has moved and the answer is
 *    meaningless -- whether it moved outside the project or merely to another
 *    directory inside it. Checking only "the base is still under the root"
 *    passes `.tmp/sessions -> docs/`. The one redirect accepted is a linked
 *    worktree's `.tmp` linking to its main worktree's `.tmp` (shared-tmp.ts),
 *    so session memos outlive the worktree; the rest of the subdir must still
 *    be literal under the main worktree's `.tmp`.
 * 2. Both sides resolve against the same realpathed root, so a project reached
 *    through a symlink does not reject its own legitimate children, while a
 *    child that redirects out of the project does get rejected.
 * 3. The candidate must be a strict descendant: equal to the base is rejected,
 *    and the trailing separator stops `.tmp/sessions-evil` from matching.
 *
 * `ENOENT` is the only resolution failure that falls back to lexical
 * comparison, and it does so because a path that does not exist cannot host
 * anything. `ELOOP` and `EACCES` do not mean "absent" -- they mean the
 * verification did not run -- so they yield not-contained. Treating every
 * error as absent would report a symlink loop under the subdir as contained.
 *
 * Check-then-use is per invocation. A symlink swapped in afterwards redirects
 * later writes; that is accepted under the anti-drift threat model in spec.
 */
export function isStrictlyUnderProjectSubdir(
  projectRoot: string,
  subdir: string,
  candidate: string,
): boolean {
  const root = resolveWithMissingTail(resolve(projectRoot));
  if (root === null) {
    return false;
  }
  const lexicalBase = resolve(root, subdir);
  const base = resolveWithMissingTail(lexicalBase);
  if (base === null || base !== sharedTmpAwareBase(root, subdir, lexicalBase)) {
    return false;
  }
  const resolved = resolveWithMissingTail(resolve(root, candidate));
  if (resolved === null) {
    return false;
  }
  return resolved !== base && resolved.startsWith(`${base}/`);
}

export { resolveWithMissingTail };

/**
 * Where `<root>/<subdir>` must resolve for the containment basis to count as
 * unmoved: the literal path, or for a subdir under `.tmp` of a linked
 * worktree with the shared link, the same subdir under the main worktree's
 * `.tmp`.
 */
function sharedTmpAwareBase(
  root: string,
  subdir: string,
  lexicalBase: string,
): string {
  const prefix = `${SHARED_TMP_NAME}/`;
  if (!subdir.startsWith(prefix)) return lexicalBase;
  const shared = sharedTmpTarget(root);
  if (shared === null) return lexicalBase;
  return resolve(shared, subdir.slice(prefix.length));
}
