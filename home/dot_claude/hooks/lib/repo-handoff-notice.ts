import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** 無効にする環境変数。"1" のときだけ案内を出さない。 */
export const REPO_HANDOFF_NOTICE_DISABLE_ENV =
  "CLAUDE_HOOKS_DISABLE_REPO_HANDOFF_NOTICE";

export const REPO_HANDOFF_NOTICE =
  "[repo-handoff] このセッションは repository の外で始まった。1 つの repository で済む作業を頼まれたら、repo-handoff スキルで repository と任せる相手を選び、利用者に確かめてから引き継ぐ。複数の repository にまたがる作業と、ここで進めるよう言われた作業は、このセッションで取りまとめる（repository ごとの変更は repo-handoff で並べて任せられる）。";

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
