import { parseScope } from "./paths.ts";
import type { DecayProfile, FreshnessPathStatus, Status } from "./types.ts";

export const HALF_LIFE_DAYS: Readonly<
  Record<Exclude<DecayProfile, "none">, number>
> = {
  slow: 365,
  medium: 90,
  fast: 30,
};

export const GIT_FRESH_WEIGHTS: Readonly<Record<FreshnessPathStatus, number>> =
  {
    clean: 1.0,
    unchecked: 0.85,
    dirty: 0.72,
    missing: 0.45,
    unknown: 0.45,
  };

const MS_PER_DAY = 86_400_000;

export function computeBaseScore(bm25: number): number {
  return Number.isFinite(bm25) ? 1 / (1 + Math.exp(bm25)) : 0;
}

export function computeDaysSinceVerified(
  verifiedAt: string,
  now: Date = new Date(),
): number {
  const verifiedMs = Date.parse(`${verifiedAt}T00:00:00.000Z`);
  if (!Number.isFinite(verifiedMs)) return 0;
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return 0;
  return Math.max(0, Math.floor((nowMs - verifiedMs) / MS_PER_DAY));
}

export function computeTimeDecay(
  decayProfile: DecayProfile,
  daysSinceVerified: number,
): number {
  if (decayProfile === "none") return 1.0;
  const days = Math.max(0, daysSinceVerified);
  return Math.exp((-Math.LN2 * days) / HALF_LIFE_DAYS[decayProfile]);
}

export function computeGitFresh(
  statuses: readonly FreshnessPathStatus[],
): number {
  if (statuses.length === 0) return 1.0;
  let worst = 1.0;
  for (const status of statuses) {
    const weight = GIT_FRESH_WEIGHTS[status];
    if (weight < worst) worst = weight;
  }
  return worst;
}

export function computeHubPenalty(inDegree: number): number {
  return 1 / (1 + 0.15 * Math.max(0, inDegree));
}

export function computePathBoost(matched: boolean): number {
  return matched ? 1.35 : 1.0;
}

export type ScopeWeightContext = {
  currentRepoKey: string | null;
  linkedGroups: ReadonlySet<string>;
  includeOtherProjects: boolean;
};

export function computeScopeWeight(
  scope: string,
  ctx: ScopeWeightContext,
): number | null {
  const parsed = parseScope(scope);
  if (parsed === null) return null;
  switch (parsed.kind) {
    case "global":
      return 0.8;
    case "project":
      if (
        ctx.currentRepoKey !== null &&
        parsed.repoKey === ctx.currentRepoKey
      ) {
        return 1.0;
      }
      return ctx.includeOtherProjects ? 0.4 : null;
    case "group":
      if (ctx.linkedGroups.has(parsed.name)) {
        return 0.9;
      }
      return ctx.includeOtherProjects ? 0.4 : null;
  }
}

export function computeCompositeScore(input: {
  baseScore: number;
  timeDecay: number;
  gitFresh: number;
  hubPenalty: number;
  pathBoost: number;
  scopeWeight: number;
}): number {
  return (
    input.baseScore *
    input.timeDecay *
    input.gitFresh *
    input.hubPenalty *
    input.pathBoost *
    input.scopeWeight
  );
}

export type SupersededNode = {
  id: string;
  status: Status;
  supersededBy?: string;
};

export type SupersededResolution = {
  terminalId: string | null;
  hops: number;
  chain: readonly string[];
  cycleDetected: boolean;
  truncated: boolean;
};

export function resolveSupersededChain(
  startId: string,
  lookup: (id: string) => SupersededNode | undefined,
  maxHops = 16,
): SupersededResolution {
  const visited = new Set<string>([startId]);
  const chain: string[] = [startId];
  let current = lookup(startId);
  if (!current) {
    return {
      terminalId: null,
      hops: 0,
      chain,
      cycleDetected: false,
      truncated: false,
    };
  }
  if (current.status === "active" || current.status === "stale") {
    return {
      terminalId: current.id,
      hops: 0,
      chain,
      cycleDetected: false,
      truncated: false,
    };
  }
  if (current.status !== "superseded") {
    return {
      terminalId: null,
      hops: 0,
      chain,
      cycleDetected: false,
      truncated: false,
    };
  }

  let hops = 0;
  while (current.status === "superseded") {
    const nextId = current.supersededBy;
    if (!nextId) {
      return {
        terminalId: null,
        hops,
        chain,
        cycleDetected: false,
        truncated: false,
      };
    }
    if (hops >= maxHops) {
      return {
        terminalId: null,
        hops,
        chain,
        cycleDetected: false,
        truncated: true,
      };
    }
    hops += 1;
    chain.push(nextId);
    if (visited.has(nextId)) {
      return {
        terminalId: null,
        hops,
        chain,
        cycleDetected: true,
        truncated: false,
      };
    }
    visited.add(nextId);
    const nextNode = lookup(nextId);
    if (!nextNode) {
      return {
        terminalId: null,
        hops,
        chain,
        cycleDetected: false,
        truncated: false,
      };
    }
    if (nextNode.status === "active" || nextNode.status === "stale") {
      return {
        terminalId: nextNode.id,
        hops,
        chain,
        cycleDetected: false,
        truncated: false,
      };
    }
    if (nextNode.status !== "superseded") {
      return {
        terminalId: null,
        hops,
        chain,
        cycleDetected: false,
        truncated: false,
      };
    }
    current = nextNode;
  }

  return {
    terminalId: null,
    hops,
    chain,
    cycleDetected: false,
    truncated: false,
  };
}
