// SessionEnd から `session-recall index` を detached で起動し、この端末の抽出（corpus）を新しく保つ。
// 他の端末は pull でこの抽出を写すので、ここで更新しないと相手から見えない。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isWorkerSession } from "./agent-learnings/claude/worker-guard.ts";
import { spawnDetached } from "./dotfiles-feedback/spawn.ts";

export const SESSION_RECALL_DISABLE_ENV = "CLAUDE_HOOKS_DISABLE_SESSION_RECALL";

export type SessionRecallHookDeps = {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  spawn?: (argv: readonly string[]) => Promise<boolean>;
};

export function sessionRecallIndexArgv(home: string): string[] {
  return [
    process.execPath,
    join(home, ".local", "share", "session-recall", "main.ts"),
    "index",
  ];
}

/** 起動したら true。配置されていない・無効・worker のセッションでは起動しない。 */
export async function kickSessionRecallIndex(
  deps: SessionRecallHookDeps,
): Promise<boolean> {
  try {
    if (deps.env[SESSION_RECALL_DISABLE_ENV] === "1") return false;
    if (isWorkerSession(deps.env)) return false;
    const argv = sessionRecallIndexArgv(deps.home);
    if (!existsSync(argv[1] as string)) return false;
    return await (deps.spawn ?? spawnDetached)(argv);
  } catch {
    return false;
  }
}
