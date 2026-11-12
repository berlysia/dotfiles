// 宛先判定（純粋関数）。source と destination は別物として扱う。
//   source は「どのリポジトリの学びか」、destination は「どこへ共有するか」。
//   保存先の owner を設定しただけでは、その owner の source を許可しない。
// 優先順位: no-sync > sourceRepo 完全一致 > sourceOwner 一致 > 既定 personal。
import type { LoadCollectionConfigResult } from "./config.ts";
import type { SourceOrigin } from "./origin.ts";
import {
  DEFAULT_PERSONAL_OWNER,
  PERSONAL_DESTINATION_ID,
  type Channel,
  type DestinationRef,
  type RouteDecision,
} from "./types.ts";

/** no-sync マーカーの解析結果。解析失敗は送信停止として扱う。 */
export type NoSyncState = "absent" | "enabled" | "invalid";

export type RouteInput = {
  channel: Channel;
  origin: SourceOrigin;
  config: LoadCollectionConfigResult;
  noSync: NoSyncState;
};

const localOnly = (
  reason: "unmatched" | "no-sync" | "disabled",
): RouteDecision => ({ kind: "local-only", reason });

const blocked = (
  reason: "invalid-config" | "ambiguous-origin" | "unknown-origin",
): RouteDecision => ({ kind: "blocked", reason });

function destinationRef(
  config: Extract<LoadCollectionConfigResult, { ok: true }>["config"],
  destinationId: string,
  channel: Channel,
): DestinationRef | null {
  const destination = config.destinations.find(
    (entry) => entry.id === destinationId,
  );
  if (destination === undefined) return null;
  const repo =
    channel === "feedback"
      ? destination.feedbackRepo
      : destination.learningsRepo;
  if (repo === null) return null;
  return {
    id: destination.id,
    repo,
    authProfile: destination.authProfile,
    policyHash: destination.policyHash,
  };
}

export function resolveDestination(input: RouteInput): RouteDecision {
  if (input.noSync === "invalid") return blocked("invalid-config");
  if (!input.config.ok) return blocked("invalid-config");
  if (input.noSync === "enabled") return localOnly("no-sync");

  const origin = input.origin;
  if (!origin.ok) {
    if (origin.reason === "ambiguous-origin")
      return blocked("ambiguous-origin");
    if (origin.reason === "no-origin") return localOnly("unmatched");
    return blocked("unknown-origin");
  }
  // 個人分類（origin の owner）とは別に、学びの通信は learningsEnabled で有効にする。
  if (input.channel === "learnings" && !input.config.config.learningsEnabled)
    return localOnly("disabled");

  const config = input.config.config;
  const source = origin.value;
  const sourceOwner = `${source.host}/${source.owner}`;

  const exactRoutes = config.routes.filter(
    (route) =>
      route.kind === "sourceRepo" && route.sourceRepo === source.canonical,
  );
  if (exactRoutes.length > 1) return blocked("invalid-config");
  const exactRoute = exactRoutes[0];
  if (exactRoute !== undefined) {
    const exact = destinationRef(
      config,
      exactRoute.destinationId,
      input.channel,
    );
    return exact === null
      ? localOnly("unmatched")
      : { kind: "routed", sourceRepo: source.canonical, destination: exact };
  }

  const ownerRoutes = config.routes.filter(
    (route) =>
      route.kind === "sourceOwner" && route.sourceOwner === sourceOwner,
  );
  if (ownerRoutes.length > 1) return blocked("invalid-config");
  const ownerRoute = ownerRoutes[0];
  if (ownerRoute !== undefined) {
    const byOwner = destinationRef(
      config,
      ownerRoute.destinationId,
      input.channel,
    );
    return byOwner === null
      ? localOnly("unmatched")
      : { kind: "routed", sourceRepo: source.canonical, destination: byOwner };
  }

  // berlysia の既定は個人判定。新しい学びの通信は learningsEnabled で有効にする。
  if (sourceOwner === DEFAULT_PERSONAL_OWNER) {
    const personal = destinationRef(
      config,
      PERSONAL_DESTINATION_ID,
      input.channel,
    );
    if (personal !== null)
      return {
        kind: "routed",
        sourceRepo: source.canonical,
        destination: personal,
      };
    // 組み込み personal は feedback だけを持つ。学びは明示設定が要る。
    return localOnly("unmatched");
  }

  return localOnly("unmatched");
}
