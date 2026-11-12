// 宛先別の保存場所。同じ設定名で repo を変えた場合も、この ID だけを鍵にする
// （旧状態を保留し、新旧を暗黙に共用しない）。
// inbox branch は端末ごとに分ける（同じ宛先を複数端末が使っても branch は別）。
import { join, posix } from "node:path";
import {
  DESTINATION_ID_PATTERN,
  LEARNINGS_CATALOG_BRANCH,
  LEARNINGS_INBOX_BRANCH_PREFIX,
  SHARED_ID_PATTERN,
  UUID_PATTERN,
} from "./types.ts";

export const COLLECTION_CONFIG_RELATIVE = join(
  ".config",
  "agent-collection",
  "config.json",
);

export function collectionConfigPath(home: string): string {
  return join(home, COLLECTION_CONFIG_RELATIVE);
}

export function collectionDataRoot(home: string): string {
  return join(home, ".local", "share", "agent-collection");
}

export type DestinationPaths = {
  root: string;
  pending: string;
  sent: string;
  rejected: string;
  cache: string;
  lock: string;
  git: string;
  catalogBranch: string;
};

export type DestinationPathsResult =
  | { ok: true; paths: DestinationPaths }
  | { ok: false; reason: "invalid-destination-id" };

export function destinationPaths(
  home: string,
  destinationId: string,
): DestinationPathsResult {
  if (!DESTINATION_ID_PATTERN.test(destinationId))
    return { ok: false, reason: "invalid-destination-id" };
  const root = join(collectionDataRoot(home), destinationId);
  return {
    ok: true,
    paths: {
      root,
      pending: join(root, "pending"),
      sent: join(root, "sent"),
      rejected: join(root, "rejected"),
      cache: join(root, "cache"),
      lock: join(root, "lock"),
      git: join(root, "git"),
      catalogBranch: LEARNINGS_CATALOG_BRANCH,
    },
  };
}

export type TreePathResult =
  | { ok: true; path: string }
  | {
      ok: false;
      reason: "invalid-machine-id" | "invalid-event-id" | "invalid-shared-id";
    };

export type BranchResult =
  | { ok: true; branch: string }
  | { ok: false; reason: "invalid-machine-id" };

/**
 * inbox branch は 1 端末 1 branch。machineId は hostname ではなく
 * 初期化時に保存した UUID を使う。同じ宛先を共有する 2 端末は別 branch になる。
 */
export function learningsInboxBranch(machineId: string): BranchResult {
  if (!UUID_PATTERN.test(machineId))
    return { ok: false, reason: "invalid-machine-id" };
  return { ok: true, branch: `${LEARNINGS_INBOX_BRANCH_PREFIX}${machineId}` };
}

/** inbox branch の tree: learnings/events/<machineId>/<eventId>.json */
export function learningsInboxEventPath(
  machineId: string,
  eventId: string,
): TreePathResult {
  if (!UUID_PATTERN.test(machineId))
    return { ok: false, reason: "invalid-machine-id" };
  if (!UUID_PATTERN.test(eventId))
    return { ok: false, reason: "invalid-event-id" };
  return {
    ok: true,
    path: posix.join("learnings", "events", machineId, `${eventId}.json`),
  };
}

/** catalog branch の tree: learnings/entries/<sharedId>.md */
export function learningsCatalogEntryPath(sharedId: string): TreePathResult {
  if (!SHARED_ID_PATTERN.test(sharedId))
    return { ok: false, reason: "invalid-shared-id" };
  return {
    ok: true,
    path: posix.join("learnings", "entries", `${sharedId}.md`),
  };
}

export function learningsCatalogReceiptPath(eventId: string): TreePathResult {
  if (!UUID_PATTERN.test(eventId))
    return { ok: false, reason: "invalid-event-id" };
  return {
    ok: true,
    path: posix.join("learnings", "receipts", `${eventId}.json`),
  };
}

export const LEARNINGS_CATALOG_STATE_PATH = posix.join(
  "learnings",
  "state.json",
);
