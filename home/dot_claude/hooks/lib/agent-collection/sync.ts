// `agent-learnings share sync` の状態・起動の間隔・止まったときの知らせ。
// sync はセッションの開始と終了に detached で走り、collect → send → process → receive を回す。
// 状態は宛先ごとに <data>/<destinationId>/sync-state.json に置き、SessionStart はそれだけを読む
// （通信しない）。
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { collectionDataRoot, destinationPaths } from "./paths.ts";

export const SYNC_STAGES = ["collect", "send", "process", "receive"] as const;
export type SyncStage = (typeof SYNC_STAGES)[number];

export type StageResult = {
  stage: SyncStage;
  exitCode: number;
  /** 1 行の要約（出力の最初の行）。 */
  summary: string;
};

export type SyncState = {
  v: 1;
  lastStart: string | null;
  lastEnd: string | null;
  lastSuccess: string | null;
  /** 失敗が続いている起点。成功で消す。 */
  failingSince: string | null;
  lastExit: number | null;
  stages: StageResult[];
};

const EMPTY: SyncState = {
  v: 1,
  lastStart: null,
  lastEnd: null,
  lastSuccess: null,
  failingSince: null,
  lastExit: null,
  stages: [],
};

/** SessionStart から起動する最短の間隔。SessionEnd は間隔を見ない。 */
export const SESSION_START_INTERVAL_MS = 30 * 60 * 1000;
/** 失敗がこれだけ続いたら SessionStart の文脈に出す。 */
export const NOTICE_AFTER_MS = 24 * 60 * 60 * 1000;
/** 起動の判定の lock を、これより古ければ残骸として扱う。 */
const GATE_STALE_MS = 2 * 60 * 1000;

function statePath(home: string, destinationId: string): string | null {
  const paths = destinationPaths(home, destinationId);
  return paths.ok ? join(paths.paths.root, "sync-state.json") : null;
}

export function readSyncState(home: string, destinationId: string): SyncState {
  const path = statePath(home, destinationId);
  if (path === null) return { ...EMPTY };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SyncState>;
    if (raw?.v !== 1) return { ...EMPTY };
    return {
      ...EMPTY,
      ...raw,
      stages: Array.isArray(raw.stages) ? raw.stages : [],
    };
  } catch {
    return { ...EMPTY };
  }
}

function writeSyncState(
  home: string,
  destinationId: string,
  state: SyncState,
): void {
  const path = statePath(home, destinationId);
  if (path === null) return;
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** 終了コードの重さ: 3（永続化の失敗）＞ 2（未完了）＞ 1（拒否）＞ 0。 */
export function heaviestExit(codes: readonly number[]): number {
  for (const code of [3, 2, 1]) if (codes.includes(code)) return code;
  return codes.find((code) => code !== 0) ?? 0;
}

export function markSyncStart(
  home: string,
  destinationId: string,
  now: Date,
): void {
  const state = readSyncState(home, destinationId);
  writeSyncState(home, destinationId, {
    ...state,
    lastStart: now.toISOString(),
  });
}

export function markSyncEnd(
  home: string,
  destinationId: string,
  now: Date,
  stages: readonly StageResult[],
): SyncState {
  const state = readSyncState(home, destinationId);
  const exit = heaviestExit(stages.map((s) => s.exitCode));
  const at = now.toISOString();
  const next: SyncState = {
    ...state,
    lastEnd: at,
    lastExit: exit,
    stages: [...stages],
    lastSuccess: exit === 0 ? at : state.lastSuccess,
    failingSince: exit === 0 ? null : (state.failingSince ?? at),
  };
  writeSyncState(home, destinationId, next);
  return next;
}

/**
 * SessionStart が sync を起動してよいか。mkdir の lock で同時に来たセッションを 1 つに絞り、
 * 最後の起動から interval 以内なら起動しない。起動するときは時刻を記録してから true を返す。
 */
export function claimSessionStartSync(
  home: string,
  now: Date,
  intervalMs = SESSION_START_INTERVAL_MS,
): boolean {
  const root = collectionDataRoot(home);
  const gate = join(root, "sync-spawn.lock");
  const stamp = join(root, "sync-spawn.json");
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  try {
    mkdirSync(gate);
  } catch {
    try {
      if (now.getTime() - statSync(gate).mtimeMs < GATE_STALE_MS) return false;
      rmdirSync(gate);
      mkdirSync(gate);
    } catch {
      return false;
    }
  }
  try {
    let last = 0;
    try {
      const raw = JSON.parse(readFileSync(stamp, "utf8")) as { at?: unknown };
      if (typeof raw.at === "string") last = Date.parse(raw.at) || 0;
    } catch {
      // 初回
    }
    if (now.getTime() - last < intervalMs) return false;
    writeFileSync(stamp, `${JSON.stringify({ at: now.toISOString() })}\n`, {
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmdirSync(gate);
    } catch {
      // 次の起動が残骸として扱う
    }
  }
}

/** 失敗が NOTICE_AFTER_MS 以上続いた宛先ごとに 1 行。 */
export function syncNoticeLines(
  home: string,
  destinationIds: readonly string[],
  now: Date,
): string[] {
  const lines: string[] = [];
  for (const id of destinationIds) {
    const state = readSyncState(home, id);
    if (state.failingSince === null) continue;
    const since = Date.parse(state.failingSince);
    if (!Number.isFinite(since) || now.getTime() - since < NOTICE_AFTER_MS)
      continue;
    const failed = state.stages.find((s) => s.exitCode !== 0);
    const summary = failed
      ? `${failed.stage}: ${failed.summary}`
      : `終了コード ${state.lastExit ?? "?"}`;
    lines.push(
      `[agent-learnings] ${id} の共有が ${state.failingSince} から止まっている: ${summary.slice(0, 200)}。agent-learnings share status で確かめる`,
    );
  }
  return lines;
}

export type RunStage = (
  stage: SyncStage,
  destinationId: string,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const firstLine = (text: string): string =>
  text.split("\n").find((line) => line.trim() !== "") ?? "";

/**
 * 1 つの宛先の sync。段が失敗しても後の段を続ける。process が成功したときは、process に
 * 含まれる受信で receive を兼ねる（receive を 2 度走らせない）。
 */
export async function syncDestination(
  home: string,
  destinationId: string,
  runStage: RunStage,
  now: () => Date,
): Promise<StageResult[]> {
  markSyncStart(home, destinationId, now());
  const results: StageResult[] = [];
  for (const stage of SYNC_STAGES) {
    if (
      stage === "receive" &&
      results.some((r) => r.stage === "process" && r.exitCode === 0)
    )
      continue;
    let result: StageResult;
    try {
      const out = await runStage(stage, destinationId);
      result = {
        stage,
        exitCode: out.exitCode,
        summary:
          firstLine(out.exitCode === 0 ? out.stdout : out.stderr) ||
          firstLine(out.stdout),
      };
    } catch (error) {
      result = {
        stage,
        exitCode: 2,
        summary: error instanceof Error ? error.message : String(error),
      };
    }
    results.push(result);
  }
  markSyncEnd(home, destinationId, now(), results);
  return results;
}
