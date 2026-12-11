import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** 無効にする環境変数。"1" のときだけ案内を出さない。 */
export const REPO_HANDOFF_NOTICE_DISABLE_ENV =
  "CLAUDE_HOOKS_DISABLE_REPO_HANDOFF_NOTICE";

export const REPO_HANDOFF_NOTICE =
  "[repo-handoff] このセッションは repository の外で始まった。利用者が repository での作業を頼んだら、ここで進めずに repo-handoff スキルで repository と委譲先を選び、引き継ぐ。";

/** cwd かその祖先に `.git`（ディレクトリでも worktree のファイルでも）があるか。 */
export function insideRepository(
  cwd: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  let dir = cwd;
  for (;;) {
    if (exists(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * repository の外で始まったセッションに、repo-handoff で引き継ぐよう 1 行で伝える。
 * repo-handoff が配置されていない端末と、無効にした場合は何も出さない。
 */
export function buildRepoHandoffNotice(
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (env[REPO_HANDOFF_NOTICE_DISABLE_ENV] === "1") return null;
  if (!exists(join(home, ".local/share/repo-handoff/main.ts"))) return null;
  if (insideRepository(cwd, exists)) return null;
  return REPO_HANDOFF_NOTICE;
}
