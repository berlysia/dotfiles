// SessionStart・SessionEnd の hook から `agent-learnings share sync` を detached で起動し、
// SessionStart では止まっている宛先を 1 行ずつ知らせる。どちらも通信せず、失敗しても投げない。
import { fileURLToPath } from "node:url";
import { loadCollectionConfig } from "../../agent-collection/config.ts";
import { nodeConfigIo } from "../../agent-collection/journal.ts";
import {
  claimSessionStartSync,
  syncNoticeLines,
} from "../../agent-collection/sync.ts";
import { spawnDetached } from "../../dotfiles-feedback/spawn.ts";
import { isWorkerSession } from "./worker-guard.ts";

export type ShareSyncHookDeps = {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  now: Date;
  spawn?: (argv: readonly string[]) => Promise<boolean>;
};

export const SHARE_SYNC_DISABLE_ENV = "CLAUDE_HOOKS_DISABLE_SHARE_SYNC";

/** 学びの通信が有効な宛先の ID。設定が無い・読めない・無効なら空。 */
function learningsDestinations(home: string): string[] {
  const loaded = loadCollectionConfig({ home, io: nodeConfigIo() });
  if (!loaded.ok || !loaded.config.learningsEnabled) return [];
  return loaded.config.destinations
    .filter((d) => d.learningsRepo !== null)
    .map((d) => d.id);
}

export function shareSyncArgv(): string[] {
  return [
    process.execPath,
    fileURLToPath(new URL("../../../cli/learnings.ts", import.meta.url)),
    "share",
    "sync",
  ];
}

/**
 * sync を起動する。SessionStart は 30 分の間隔と同時起動の絞り込みを通ったときだけ、
 * SessionEnd は毎回起動する（各段は宛先の lock で重ならない）。起動したら true。
 */
export async function kickShareSync(
  event: "start" | "end",
  deps: ShareSyncHookDeps,
): Promise<boolean> {
  try {
    if (deps.env[SHARE_SYNC_DISABLE_ENV] === "1") return false;
    if (isWorkerSession(deps.env)) return false;
    if (learningsDestinations(deps.home).length === 0) return false;
    if (event === "start" && !claimSessionStartSync(deps.home, deps.now))
      return false;
    return await (deps.spawn ?? spawnDetached)(shareSyncArgv());
  } catch {
    return false;
  }
}

/** SessionStart の文脈に出す行（失敗が 24 時間以上続いた宛先ごとに 1 行）。 */
export function shareSyncNotice(deps: ShareSyncHookDeps): string[] {
  try {
    if (deps.env[SHARE_SYNC_DISABLE_ENV] === "1" || isWorkerSession(deps.env))
      return [];
    return syncNoticeLines(
      deps.home,
      learningsDestinations(deps.home),
      deps.now,
    );
  } catch {
    return [];
  }
}
