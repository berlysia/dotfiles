// J7a: 共有の状態を「読むだけ」で組み立てる。
// status / route / 表示は machine ID を作らず、clone/fetch せず、cursor も動かさず、
// store の commit もしない。配送（sent）と採用（accepted）は別の欄として返し、
// 本文や token をまとめて出さない（ID と理由コードだけ）。
import { readdirSync } from "node:fs";
import { readStatus } from "./cache.ts";
import { readCachedGeneration } from "./effective-view.ts";
import { checkPathContainment, scanJournal } from "./journal.ts";
import { listPendingEventIds, outboxPaths } from "./outbox.ts";
import {
  UUID_PATTERN,
  type CollectionReceipt,
  type DestinationRef,
  type RouteDecision,
} from "./types.ts";

/** deferred は未到着の前件 ID を示す（status で解消の手掛かりにする）。 */
export type StatusDeferred = { eventId: string; missingEventId: string };
export type StatusConflict = { eventId: string; currentRevision: number };
export type StatusRejected = { eventId: string; reason: string };

export type StatusReceipts = {
  accepted: number;
  conflict: readonly StatusConflict[];
  rejected: readonly StatusRejected[];
  deferred: readonly StatusDeferred[];
};

export type DestinationStatusView = {
  destinationId: string;
  repo: string;
  /** 有効な cache 世代を読めたか。読めない理由も区別して返す。 */
  catalog: {
    state: "ok" | "missing" | "invalid" | "policy-mismatch" | "io";
    commit: string | null;
    receivedAt: string | null;
    entries: number;
  };
  /** 最後の受信の失敗（成功の記録は消さない）。 */
  lastReceiveFailure: { at: string; reason: string } | null;
  receipts: StatusReceipts;
  /** まだ送っていない event。 */
  pending: readonly string[];
  /** pending / sent / rejected を読めなかった理由（読めたら null）。 */
  pendingError: string | null;
  sentError: boolean;
  rejectedError: boolean;
  /** 送信済みの event 数（採用とは別）。 */
  sent: number;
  /** 送信時に拒否した event。 */
  rejectedRecords: readonly string[];
};

/** route が決まらない変更（旧設定からの保留）。 */
export type StatusHeldTransaction = {
  transactionId: string;
  repoKey: string;
  localId: string;
  reason:
    | "local-only"
    | "blocked"
    | "rekey-pending"
    | "policy-changed"
    | "route-changed";
};

export type CollectionStatusView = {
  route: RouteDecision;
  /** 学びの通信が設定で有効か（未設定は false。個人分類とは別）。 */
  learningsEnabled: boolean;
  sourceRepo: string | null;
  destination: DestinationStatusView | null;
  journal: {
    transactions: number;
    routed: number;
    held: readonly StatusHeldTransaction[];
    invalid: readonly string[];
  };
};

const EMPTY_RECEIPTS: StatusReceipts = {
  accepted: 0,
  conflict: [],
  rejected: [],
  deferred: [],
};

function receiptViews(receipts: readonly CollectionReceipt[]): StatusReceipts {
  const conflicts: StatusConflict[] = [];
  const rejected: StatusRejected[] = [];
  const deferred: StatusDeferred[] = [];
  let accepted = 0;
  for (const receipt of receipts) {
    switch (receipt.outcome) {
      case "accepted":
        accepted += 1;
        continue;
      case "conflict":
        conflicts.push({
          eventId: receipt.eventId,
          currentRevision: receipt.currentRevision,
        });
        continue;
      case "deferred":
        deferred.push({
          eventId: receipt.eventId,
          missingEventId: receipt.missingEventId,
        });
        continue;
      case "rejected":
        rejected.push(
          receipt.reason === "merged-id"
            ? { eventId: receipt.eventId, reason: "merged-id" }
            : { eventId: receipt.eventId, reason: receipt.reason },
        );
        continue;
    }
  }
  return { accepted, conflict: conflicts, rejected, deferred };
}

const RECORD_NAME =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;

/** outbox の記録ディレクトリを列挙する（無ければ空。home の外は読まない）。 */
function recordIds(
  home: string,
  dir: string,
): { ids: readonly string[]; error: boolean } {
  const contained = checkPathContainment(home, dir);
  if (!contained.ok) return { ids: [], error: contained.reason !== "missing" };
  let names: readonly string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return {
      ids: [],
      error: (error as NodeJS.ErrnoException).code !== "ENOENT",
    };
  }
  const ids: string[] = [];
  for (const name of [...names].sort()) {
    const id = RECORD_NAME.exec(name)?.[1];
    if (id !== undefined && UUID_PATTERN.test(id)) ids.push(id);
  }
  return { ids, error: false };
}

/**
 * 1 宛先の状態。cache を読めない場合は catalog の欄だけを落とし、pending・sent・
 * rejected は独立して数える（採用の失敗が送信の記録を隠さない）。
 */
export async function readDestinationStatus(input: {
  home: string;
  destination: DestinationRef;
}): Promise<DestinationStatusView> {
  const { destination } = input;
  const paths = outboxPaths(input.home, destination.id);
  const cached = readCachedGeneration({
    home: input.home,
    destinationId: destination.id,
    policyHash: destination.policyHash,
  });
  const status = await readStatus({ home: input.home }, destination.id);
  const pending = paths.ok
    ? listPendingEventIds(paths.paths)
    : { ok: false as const, reason: "unreadable" as const };
  const sent = paths.ok
    ? recordIds(input.home, paths.paths.sent)
    : { ids: [], error: true };
  const rejected = paths.ok
    ? recordIds(input.home, paths.paths.rejected)
    : { ids: [], error: true };
  return {
    destinationId: destination.id,
    repo: destination.repo,
    catalog: cached.ok
      ? {
          state: "ok",
          commit: cached.generation.catalog.tip,
          receivedAt: cached.generation.receivedAt,
          entries: cached.generation.catalog.entries.length,
        }
      : {
          state:
            cached.reason === "policy-mismatch"
              ? "policy-mismatch"
              : cached.reason,
          commit: status.lastSuccess?.catalogCommit ?? null,
          receivedAt: status.lastSuccess?.receivedAt ?? null,
          entries: 0,
        },
    lastReceiveFailure: status.lastFailure,
    receipts: cached.ok
      ? receiptViews(cached.generation.catalog.receipts)
      : EMPTY_RECEIPTS,
    pending: pending.ok ? pending.ids : [],
    pendingError: pending.ok ? null : pending.reason,
    sent: sent.ids.length,
    sentError: sent.error,
    rejectedRecords: rejected.ids,
    rejectedError: rejected.error,
  };
}

/**
 * routed source・宛先・pending・sent・receipt・保留をまとめる。
 * routed でないときも journal の保留は出す（旧設定のまま止まっている変更を見落とさない）。
 */
export async function buildCollectionStatus(input: {
  home: string;
  store: string;
  route: RouteDecision;
  /** 設定を読めたときだけ渡す（読めない場合は false として出す）。 */
  learningsEnabled?: boolean;
  /**
   * 現在の設定での分類（routed の宛先と policyHash、決まらなければ null）。
   * routed の journal でも、宛先や policy・no-sync が変わったものを保留として出す。
   */
  classifyRepo?: (repoKey: string) => {
    destinationId: string | null;
    policyHash: string | null;
  };
}): Promise<CollectionStatusView> {
  const journal = scanJournal(input.store);
  const held: StatusHeldTransaction[] = [];
  let routed = 0;
  let transactions = 0;
  if (journal.ok) {
    transactions = journal.entries.length;
    for (const entry of journal.entries) {
      if (entry.route.kind === "routed") {
        routed += 1;
        const fresh = input.classifyRepo?.(entry.repoKey);
        if (fresh !== undefined) {
          if (fresh.destinationId !== entry.route.destinationId)
            held.push({
              transactionId: entry.transactionId,
              repoKey: entry.repoKey,
              localId: entry.localId,
              reason: "route-changed",
            });
          else if (fresh.policyHash !== entry.route.policyHash)
            held.push({
              transactionId: entry.transactionId,
              repoKey: entry.repoKey,
              localId: entry.localId,
              reason: "policy-changed",
            });
        }
        continue;
      }
      held.push({
        transactionId: entry.transactionId,
        repoKey: entry.repoKey,
        localId: entry.localId,
        reason: entry.route.reason,
      });
    }
  }
  return {
    route: input.route,
    learningsEnabled: input.learningsEnabled === true,
    sourceRepo: input.route.kind === "routed" ? input.route.sourceRepo : null,
    destination:
      input.route.kind === "routed"
        ? await readDestinationStatus({
            home: input.home,
            destination: input.route.destination,
          })
        : null,
    journal: {
      transactions,
      routed,
      held,
      invalid: journal.ok ? journal.invalid : [],
    },
  };
}

/**
 * ghtkn から token を取れなかった種類にだけ添える次の一手。値は列挙の code だけを
 * 受け取り、文は固定（記録に残った本文や token を行に混ぜない）。
 * notice（SessionStart）と share の CLI が同じ文を使う。1 か所で持つ。
 */
const CREDENTIALS_NEXT: Readonly<Record<string, string>> = {
  "credentials-locked":
    "next: keys gh unlock mine（AI は待つなら keys gh wait mine を background で）",
  "credentials-agent-down":
    "next: ghtkn agent を起動してから keys gh unlock mine",
  "credentials-unavailable": "next: 対話端末で keys gh unlock mine",
};

/** 資格情報の失敗に添える固定の 1 行。それ以外の理由には null。 */
export function credentialsNextLine(reason: string): string | null {
  return Object.hasOwn(CREDENTIALS_NEXT, reason)
    ? (CREDENTIALS_NEXT[reason] ?? null)
    : null;
}

const catalogStateText = (
  catalog: DestinationStatusView["catalog"],
): string => {
  switch (catalog.state) {
    case "ok":
      return catalog.commit === null
        ? "cache あり（commit 不明）"
        : `cache あり commit ${catalog.commit}`;
    case "missing":
      return "未受信（catalog の cache がない）";
    case "policy-mismatch":
      return "cache は policy が違う（使わない）";
    case "invalid":
      return "cache が不正（使わない）";
    case "io":
      return "cache を読めない";
  }
};

function routeText(route: RouteDecision): readonly string[] {
  switch (route.kind) {
    case "routed":
      return [
        `route: routed（source ${route.sourceRepo} → destination ${route.destination.id} / ${route.destination.repo}）`,
      ];
    case "local-only":
      return [`route: local-only（${route.reason}）`];
    case "blocked":
      return [`route: blocked（${route.reason}）`];
  }
}

/**
 * 端末向けの text。ID・件数・理由だけを出し、本文や資格情報は出さない。
 * 0 件を失敗として表示しない（正常な空）。
 */
export function renderCollectionStatus(view: CollectionStatusView): string {
  const lines: string[] = [
    ...routeText(view.route),
    `学びの通信: ${view.learningsEnabled ? "有効" : "無効（未設定は無効。個人分類とは別）"}`,
  ];
  const destination = view.destination;
  if (destination === null) {
    lines.push("宛先は決まっていない（ローカルの機能はそのまま使える）");
  } else {
    lines.push(
      `共有 ${destination.destinationId}: ${destination.repo}`,
      `  ${catalogStateText(destination.catalog)}${
        destination.catalog.state === "ok"
          ? ` / 共有 entry ${destination.catalog.entries} 件`
          : ""
      }`,
    );
    if (destination.catalog.receivedAt !== null)
      lines.push(`  最後の受信: ${destination.catalog.receivedAt}`);
    if (destination.lastReceiveFailure !== null) {
      const { at, reason } = destination.lastReceiveFailure;
      lines.push(`  最後の受信失敗: ${at} ${reason}`);
      // 資格情報で止まっているなら、refresh の繰り返しではなく unlock を指す。
      const next = credentialsNextLine(reason);
      if (next !== null) lines.push(`  ${next}`);
    }
    lines.push(
      `  pending: ${destination.pending.length} 件${
        destination.pendingError === null
          ? ""
          : `（読めない: ${destination.pendingError}）`
      } / sent: ${destination.sentError ? "読めない" : `${destination.sent} 件`} / 送信拒否: ${
        destination.rejectedError
          ? "読めない"
          : `${destination.rejectedRecords.length} 件`
      }`,
    );
    lines.push(
      `  採用 accepted: ${destination.receipts.accepted} / conflict: ${destination.receipts.conflict.length} / rejected: ${destination.receipts.rejected.length} / deferred: ${destination.receipts.deferred.length}`,
    );
    for (const conflict of destination.receipts.conflict)
      lines.push(
        `    conflict ${conflict.eventId}: 現在 revision ${conflict.currentRevision}`,
      );
    for (const rejected of destination.receipts.rejected)
      lines.push(`    rejected ${rejected.eventId}: ${rejected.reason}`);
    for (const deferredReceipt of destination.receipts.deferred)
      lines.push(
        `    deferred ${deferredReceipt.eventId}: 未到着 ${deferredReceipt.missingEventId}`,
      );
  }
  lines.push(
    `journal: ${view.journal.transactions} 件（routed ${view.journal.routed}）`,
  );
  for (const held of view.journal.held)
    lines.push(
      `  保留 ${held.transactionId}: ${held.repoKey} ${held.localId}（${held.reason}）`,
    );
  for (const invalid of view.journal.invalid)
    lines.push(`  journal 不正: ${invalid}`);
  return `${lines.join("\n")}\n`;
}
