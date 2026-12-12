import {
  DEFAULT_SINCE_DAYS,
  EXPLORE_MIN_RECORDS,
  EXPLORE_WINDOW_DAYS,
  LAG_TIE_POINTS,
  RECORD_GAP_POINTS,
  WEEK_LOOKAHEAD_HOURS,
} from "./constants.ts";
import {
  enoughRecords,
  comparable,
  unknownVerdicts,
  formatLapse,
  formatRates,
  groupLabel,
  groupsForCell,
  lapseGroups,
  lapseTooHigh,
  mergeGroups,
  percent,
  rateLeadsBy,
  representative,
  successes,
  groupKey,
  type GroupStats,
} from "./aggregate.ts";
import {
  PROVIDERS,
  type AheadBy,
  type Lookahead,
  type PaceState,
  type ProviderName,
  type ProviderPace,
} from "./pace.ts";
import {
  DESTINATIONS,
  IMPLEMENTATION_KINDS,
  candidateOrder,
  candidateSpec,
  destinationDisplay,
  type Destination,
  type DestinationName,
} from "./destinations.ts";
import {
  eligibleCandidates,
  type Candidate,
  type SelectionRequest,
  type SelectionResult,
} from "./selection.ts";
import type { Folded, ReviewDue, SkipCounts } from "./store.ts";
import { reviewPromptLine } from "./store.ts";

export const ROUTE_HEADER = "delegation route v1";

type External = Exclude<ProviderName, "claude">;
export {
  DESTINATIONS,
  type Destination,
  type DestinationName,
} from "./destinations.ts";
const SONNET_DISPLAY = 'sonnet (Agent の model: "sonnet")';
export type CallerHarness = "claude" | "codex";

function baselineStats(
  groups: GroupStats[],
  harness: CallerHarness,
): GroupStats | null {
  return harness === "codex"
    ? destinationStats(DESTINATIONS["codex-luna-max"], groups)
    : representative(
        groups.filter(
          (g) => g.harness === "claude-code-agent" && g.model === "sonnet",
        ),
      );
}
/** Every destination is a codex row; route reads these fields from it. */
type Row = Pick<Destination, "match" | "variant" | "label"> & {
  name: DestinationName;
  provider?: External;
};

const inDestination = (d: Pick<Row, "match">, g: GroupStats) =>
  g.harness === d.match.harness &&
  (d.match.model === undefined || g.model === d.match.model) &&
  (d.match.effort === undefined || g.effort === d.match.effort);
const destinationStats = (
  d: Pick<Row, "match">,
  groups: readonly GroupStats[],
) => mergeGroups(groups.filter((g) => inDestination(d, g)));

export type RouteInput = {
  harness?: CallerHarness;
  kind: string;
  size: string;
  now: Date;
  folded: Folded;
  /** claude is already the pace after the lookahead was applied. */
  paces: Record<ProviderName, ProviderPace>;
  claudeAheadBy: AheadBy | null;
  lookahead: Lookahead | null;
  /** Provider names or destination names to remove from every route rule. */
  excluded: ReadonlySet<string>;
  pendingTotal: number;
  pendingSession: number | null;
  skipped: SkipCounts;
  ledgerLarge: boolean;
  due: ReviewDue | null;
  /** ai-usage's window-length constants could not be imported. */
  windowMinsMissing: boolean;
  /** ai-usage could not be run or its output could not be read. */
  usageMissing: boolean;
};

type Usable = (d: Row) => boolean;
const anyUsable: Usable = () => true;

const bothUnder = (p: ProviderPace) =>
  (p.fiveHour === "under" || p.fiveHour === "absent") && p.weekly === "under";
const label = (s: PaceState | "absent") => s;

function externalOrder(
  kind: string,
  usable: Usable = anyUsable,
): Destination[] {
  return candidateOrder(kind)
    .filter((name) => name !== "sonnet")
    .map((name) => DESTINATIONS[name])
    .filter((destination) => usable(destination));
}

type Chosen = {
  line: string;
  dest: External | "sonnet" | "wait" | null;
  destination: DestinationName | null;
  /** For a wait: when the blocking window resets (ISO), if known. */
  until?: string;
};

export type RecordPick = {
  dest: Destination;
  /** The destination's merged group. */
  rep: GroupStats;
  /** The sonnet group with the most records. */
  claude: GroupStats;
};

/**
 * Rule 1 without the pace check, so it can be re-run on the ledger as it stood
 * on an earlier day. `allowed` lets route drop destinations before the best
 * one is chosen; a pace check applied afterwards would change the winner.
 */
function pickByRecords(
  groups: GroupStats[],
  kind: string,
  allowed: (dest: Destination) => boolean,
  harness: CallerHarness = "claude",
): RecordPick | null {
  const claude = baselineStats(groups, harness);
  if (claude === null || !comparable(claude)) return null;
  let best: { dest: Destination; rep: GroupStats } | null = null;
  for (const dest of externalOrder(kind)) {
    const rep = destinationStats(dest, groups);
    if (rep === null || !comparable(rep)) continue;
    if (!allowed(dest)) continue;
    if (!rateLeadsBy(rep, claude, RECORD_GAP_POINTS)) continue;
    if (
      best === null ||
      successes(rep) * best.rep.n > successes(best.rep) * rep.n
    ) {
      best = { dest, rep };
    }
  }
  if (best === null) return null;
  return { ...best, claude };
}

export const recordRuleOne = (
  groups: GroupStats[],
  kind: string,
): RecordPick | null => pickByRecords(groups, kind, () => true);

function ruleOne(
  groups: GroupStats[],
  paces: Record<ProviderName, ProviderPace>,
  kind: string,
  size: string,
  usable: Usable,
  harness: CallerHarness,
): Chosen | null {
  const best = pickByRecords(
    groups,
    kind,
    (d) => usable(d) && bothUnder(paces[d.provider]),
    harness,
  );
  if (best === null) return null;
  const { claude } = best;
  return {
    dest: best.dest.provider,
    destination: best.dest.name,
    line: `推奨: ${destinationDisplay(best.dest, kind)} [ルール 1: 記録] ${kind}×${size} の利用率 ${percent(successes(best.rep), best.rep.n)}% (${best.rep.n} 件) が ${harness === "codex" ? "codex Luna max" : "sonnet"} の ${percent(successes(claude), claude.n)}% (${claude.n} 件) より ${RECORD_GAP_POINTS}pt 以上高い`,
  };
}

type LagCandidate = {
  destination: DestinationName | "sonnet";
  weeklyLag: number;
};

type RuleTwoResult = {
  chosen: Chosen | null;
  candidates: LagCandidate[];
  reasons: string[];
};

function paceExclusionReason(pace: ProviderPace): string | null {
  if (pace.fiveHour !== "under" && pace.fiveHour !== "absent")
    return `5h ${pace.fiveHour}`;
  if (pace.weekly === "exhausted") return "週 exhausted";
  if (pace.weeklyLag === null) return "週 unknown";
  return null;
}

function lagCandidate(
  destination: DestinationName | "sonnet",
  paces: Record<ProviderName, ProviderPace>,
): LagCandidate | null {
  const provider =
    destination === "sonnet" ? "claude" : DESTINATIONS[destination].provider;
  const pace = paces[provider];
  if (
    (pace.fiveHour !== "under" && pace.fiveHour !== "absent") ||
    pace.weekly === "exhausted" ||
    pace.weeklyLag === null
  ) {
    return null;
  }
  return { destination, weeklyLag: pace.weeklyLag };
}

function rankLagCandidates(
  candidates: readonly LagCandidate[],
  order: readonly Destination[],
): LagCandidate[] {
  if (candidates.length === 0) return [];
  const orderIndex = new Map(order.map((dest, i) => [dest.name, i]));
  const indexOf = (candidate: LagCandidate) =>
    candidate.destination === "sonnet"
      ? Number.POSITIVE_INFINITY
      : (orderIndex.get(candidate.destination) ?? Number.POSITIVE_INFINITY);
  const max = Math.max(...candidates.map((candidate) => candidate.weeklyLag));
  const tied = candidates.filter(
    (candidate) => candidate.weeklyLag >= max - LAG_TIE_POINTS,
  );
  const outside = candidates.filter(
    (candidate) => candidate.weeklyLag < max - LAG_TIE_POINTS,
  );
  tied.sort((a, b) => indexOf(a) - indexOf(b));
  outside.sort((a, b) => b.weeklyLag - a.weeklyLag || indexOf(a) - indexOf(b));
  return [...tied, ...outside];
}

const formatLag = (value: number) => {
  const rounded = Math.round(value);
  const sign = rounded > 0 ? "+" : rounded < 0 ? "−" : "";
  return `${sign}${Math.abs(rounded)}pt`;
};

function lagSummary(
  paces: Record<ProviderName, ProviderPace>,
  providers: ReadonlySet<ProviderName>,
): string {
  return PROVIDERS.flatMap((provider) => {
    if (!providers.has(provider)) return [];
    const lag = paces[provider].weeklyLag;
    return lag === null ? [] : [`${provider} ${formatLag(lag)}`];
  }).join("、");
}

function ruleTwo(
  groups: GroupStats[],
  paces: Record<ProviderName, ProviderPace>,
  kind: string,
  usable: Usable,
  harness: CallerHarness,
  sonnetUsable = true,
): RuleTwoResult {
  const claude = baselineStats(groups, harness);
  const ordered = externalOrder(kind, usable);
  const reasons: string[] = [];
  const reasonedProviders = new Set<ProviderName>();
  const providerNames = [
    ...(harness === "claude" ? ["claude" as const] : []),
    ...new Set(ordered.map((dest) => dest.provider)),
  ] as ProviderName[];
  for (const provider of providerNames) {
    const reason = paceExclusionReason(paces[provider]);
    if (reason !== null) {
      reasons.push(`${provider}: ${reason}`);
      reasonedProviders.add(provider);
    }
  }

  const candidates: LagCandidate[] = [];
  const sonnet = lagCandidate("sonnet", paces);
  if (harness === "claude" && sonnetUsable && sonnet !== null)
    candidates.push(sonnet);
  for (const dest of ordered) {
    const candidate = lagCandidate(dest.name, paces);
    if (candidate === null) {
      if (!reasonedProviders.has(dest.provider)) {
        const reason = paceExclusionReason(paces[dest.provider]);
        if (reason !== null) {
          reasons.push(`${dest.provider}: ${reason}`);
          reasonedProviders.add(dest.provider);
        }
      }
      continue;
    }
    const rep = destinationStats(dest, groups);
    if (
      claude !== null &&
      comparable(claude) &&
      rep !== null &&
      comparable(rep) &&
      rateLeadsBy(claude, rep, RECORD_GAP_POINTS)
    ) {
      reasons.push(`${dest.label}: 記録で劣る`);
      continue;
    }
    candidates.push(candidate);
  }

  const ranked = rankLagCandidates(candidates, ordered);
  const first = ranked[0];
  if (first === undefined) return { chosen: null, candidates: ranked, reasons };

  const comparedProviders = new Set<ProviderName>([
    ...(harness === "claude" ? ["claude" as const] : []),
    ...ordered.map((dest) => dest.provider),
  ]);
  const lagReason = lagSummary(paces, comparedProviders);
  const chosen: Chosen =
    first.destination === "sonnet"
      ? {
          dest: "sonnet",
          destination: null,
          line: `推奨: ${SONNET_DISPLAY} [ルール 2: 週枠の遅れ]${lagReason === "" ? "" : ` ${lagReason}`}`,
        }
      : {
          dest: DESTINATIONS[first.destination].provider,
          destination: first.destination,
          line: `推奨: ${destinationDisplay(DESTINATIONS[first.destination], kind)} [ルール 2: 週枠の遅れ]${lagReason === "" ? "" : ` ${lagReason}`}`,
        };
  return { chosen, candidates: ranked, reasons };
}

function explore(
  folded: Folded,
  paces: Record<ProviderName, ProviderPace>,
  kind: string,
  size: string,
  now: Date,
  usable: Usable,
  recommended: string | null,
): { name: External; destination: DestinationName; line: string } | null {
  const implementation = IMPLEMENTATION_KINDS.has(kind);
  if (size !== "S" && !implementation) return null;
  const groups = groupsForCell(folded, kind, size, now, EXPLORE_WINDOW_DAYS);
  // Least-recorded first; strict < keeps the default order on equal counts.
  let least: { dest: Destination; count: number } | null = null;
  for (const dest of externalOrder(kind, usable)) {
    if (implementation && dest.name === recommended) continue;
    if (
      size !== "S" &&
      dest.name !== "codex-terra" &&
      dest.name !== "codex-sol"
    )
      continue;
    if (!bothUnder(paces[dest.provider])) continue;
    const count = destinationStats(dest, groups)?.n ?? 0;
    if (
      count < EXPLORE_MIN_RECORDS &&
      (least === null || count < least.count)
    ) {
      least = { dest, count };
    }
  }
  if (least === null) return null;
  return {
    name: least.dest.provider,
    destination: least.dest.name,
    line: `試す候補: ${destinationDisplay(least.dest, kind)} ${kind}×${size} の直近 ${EXPLORE_WINDOW_DAYS} 日の記録 ${least.count}/${EXPLORE_MIN_RECORDS} 件。比較に件数が足りない`,
  };
}

function effortTrialLine(
  folded: Folded,
  destination: Destination | null,
  kind: string,
  size: string,
  now: Date,
): string | null {
  if (
    destination === null ||
    destination.effortTrials === undefined ||
    (kind !== "review" && size !== "S")
  ) {
    return null;
  }

  const groups = groupsForCell(folded, kind, size, now, EXPLORE_WINDOW_DAYS);
  let least: {
    effort: (typeof destination.effortTrials)[number];
    count: number;
  } | null = null;
  for (const effort of destination.effortTrials) {
    const count =
      groups.find(
        (group) =>
          group.harness === destination.match.harness &&
          (destination.match.model === undefined ||
            group.model === destination.match.model) &&
          group.effort === effort,
      )?.n ?? 0;
    if (
      count < EXPLORE_MIN_RECORDS &&
      (least === null || count < least.count)
    ) {
      least = { effort, count };
    }
  }
  if (least === null) return null;
  return `試す effort: ${destinationDisplay(destination, kind, least.effort)} ${kind}×${size} の直近 ${EXPLORE_WINDOW_DAYS} 日の記録 ${least.count}/${EXPLORE_MIN_RECORDS} 件`;
}

const oneDecimal = (x: number) => Math.max(0, x).toFixed(1);

function lookaheadLine(l: Lookahead): string {
  if (!l.read.ok) return `  先読み: 使えない (${l.read.reason})`;
  const toLine =
    l.hoursToLine === "over"
      ? "目安を超えている"
      : l.hoursToLine === null
        ? "今週は目安を超えない"
        : `目安を超えるまで ${oneDecimal(l.hoursToLine)}h`;
  const close = l.tooCloseToReset
    ? ` (リセットまで ${WEEK_LOOKAHEAD_HOURS}h 未満: 使わない)`
    : "";
  return `  先読み: claude 週 速さ ${oneDecimal(l.read.ratePerHour)}pt/h (観測 ${oneDecimal(l.read.observedHours)}h) ${toLine}${close}`;
}

function localResetTime(at: number, weekly: boolean): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return weekly
    ? `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${time}`
    : time;
}

function ruleThree(
  now: Date,
  paces: Record<ProviderName, ProviderPace>,
  kind: string,
  harness: CallerHarness = "claude",
  usable: Usable = () => true,
): Chosen {
  if (harness === "codex") {
    const dest = externalOrder(kind, usable).find(
      (d) => d.provider === "codex",
    );
    if (dest !== undefined && bothUnder(paces.codex)) {
      return {
        dest: "codex",
        destination: dest.name,
        line: `推奨: ${destinationDisplay(dest, kind)} [ルール 3: 既定]`,
      };
    }
    return {
      dest: "wait",
      destination: null,
      line: "推奨: 待機 [ルール 3: 使える委譲先がない] codex の枠または除外指定を確認",
    };
  }
  const claude = paces.claude;
  const blocks: { at: string | null; weekly: boolean }[] = [];
  if (claude.fiveHour === "ahead" || claude.fiveHour === "exhausted") {
    blocks.push({ at: claude.fiveHourResetsAt, weekly: false });
  }
  if (claude.weekly === "exhausted") {
    blocks.push({ at: claude.weeklyResetsAt, weekly: true });
  }
  if (blocks.length === 0) {
    return {
      dest: "sonnet",
      destination: null,
      line: `推奨: ${SONNET_DISPLAY} [ルール 3: 既定]`,
    };
  }

  const resets = blocks.map(({ at, weekly }) => ({
    at: at === null ? Number.NaN : Date.parse(at),
    weekly,
  }));
  const usableResets = resets.filter(
    (reset) => Number.isFinite(reset.at) && reset.at > now.getTime(),
  );
  if (usableResets.length !== resets.length) {
    return {
      dest: "wait",
      destination: null,
      line: `推奨: 待機 [ルール 3: 使える委譲先がない] claude のリセット 時刻不明`,
    };
  }
  const latest = usableResets.reduce((a, b) => (a.at > b.at ? a : b));
  const window = latest.weekly ? "週" : "5h";
  return {
    dest: "wait",
    destination: null,
    until: new Date(latest.at).toISOString(),
    line: `推奨: 待機 [ルール 3: 使える委譲先がない] claude ${window} のリセット ${localResetTime(latest.at, latest.weekly)}`,
  };
}

function hasHistory(
  destination: DestinationName,
  groups: GroupStats[],
): boolean {
  const rep = destinationStats(DESTINATIONS[destination], groups);
  return rep !== null && comparable(rep);
}

function needsFailureLine(pick: Chosen, groups: GroupStats[]): boolean {
  if (
    pick.dest === "sonnet" ||
    pick.dest === "wait" ||
    pick.destination === null
  ) {
    return false;
  }
  return !hasHistory(pick.destination, groups);
}

function failureLine(
  pick: Chosen,
  ruleTwo: RuleTwoResult,
  groups: GroupStats[],
  kind: string,
  size: string,
  now: Date,
  paces: Record<ProviderName, ProviderPace>,
  harness: CallerHarness,
  usable: Usable,
): string {
  const remaining = ruleTwo.candidates.filter(
    (candidate) => candidate.destination !== pick.destination,
  );
  const order = externalOrder(kind);
  const ranked = rankLagCandidates(remaining, order);
  const next = ranked.find(
    (candidate) =>
      candidate.destination !== "sonnet" &&
      hasHistory(candidate.destination, groups),
  );
  if (next !== undefined && next.destination !== "sonnet") {
    return `失敗時: ${destinationDisplay(DESTINATIONS[next.destination], kind)}`;
  }
  if (remaining.some((candidate) => candidate.destination === "sonnet")) {
    return `失敗時: ${SONNET_DISPLAY}`;
  }
  return ruleThree(
    now,
    paces,
    kind,
    harness,
    (d) => usable(d) && d.name !== pick.destination,
  ).line.replace(/^推奨:/, "失敗時:");
}

function decide(input: RouteInput) {
  const { kind, size, now, folded, paces } = input;
  const harness = input.harness ?? "claude";
  const groups = groupsForCell(folded, kind, size, now, DEFAULT_SINCE_DAYS);
  const excluded = input.excluded;
  const usable: Usable = (d) =>
    !excluded.has(d.name) &&
    !(d.provider !== undefined && excluded.has(d.provider));
  const recordPick = ruleOne(groups, paces, kind, size, usable, harness);
  const ruleTwoResult =
    recordPick === null ? ruleTwo(groups, paces, kind, usable, harness) : null;
  const pick =
    recordPick ??
    ruleTwoResult?.chosen ??
    ruleThree(now, paces, kind, harness, usable);
  return { harness, groups, usable, recordPick, ruleTwoResult, pick };
}

/** The recommendation as values, for callers that are programs (casm's router). */
export type RouteChoice =
  | { wait: true; until: string | null }
  | { wait: false; dest: "sonnet" | External; destination: Destination | null };
export function chooseRoute(input: RouteInput): RouteChoice {
  const { pick } = decide(input);
  if (pick.dest === "wait" || pick.dest === null)
    return { wait: true, until: pick.until ?? null };
  return {
    wait: false,
    dest: pick.dest,
    destination:
      pick.destination === null ? null : DESTINATIONS[pick.destination],
  };
}

/** Costs can break ties only within this already eligible, equally ranked set. */
function selectConstrainedCandidate(candidates: Candidate[]): SelectionResult {
  const missingCost = candidates.some(
    (candidate) => candidate.costMicros === null,
  );
  const costCompared = candidates.length > 1 && !missingCost;
  const ranked = costCompared
    ? [...candidates].sort((a, b) =>
        a.costMicros === null || b.costMicros === null
          ? 0
          : a.costMicros - b.costMicros,
      )
    : candidates;
  const selected = ranked[0];
  if (selected === undefined) return { v: 1, status: "no-candidate" };
  return {
    v: 1,
    status: "selected",
    id: selected.id,
    via: selected.via,
    ...candidateSpec(selected.id),
    costKnown: selected.costMicros !== null,
    costCompared,
    missingCost,
  };
}

/** Constraint selection suggests a destination; it never authorizes a launch. */
export function chooseConstrainedRoute(
  input: RouteInput,
  request: SelectionRequest,
): SelectionResult {
  const harness = input.harness ?? "claude";
  const order = candidateOrder(input.kind);
  const candidates = eligibleCandidates(
    request,
    harness,
    input.kind,
    input.excluded,
  ).sort(
    (a, b) =>
      order.indexOf(a.id) - order.indexOf(b.id) ||
      Number(a.via === "casm") - Number(b.via === "casm"),
  );
  if (candidates.length === 0) return { v: 1, status: "no-candidate" };
  const paceFor = (candidate: Candidate) =>
    input.paces[candidateSpec(candidate.id).provider];
  const availability = (
    candidate: Candidate,
  ): "usable" | "unknown" | "quota" => {
    const pace = paceFor(candidate);
    if (
      pace.fiveHour === "ahead" ||
      pace.fiveHour === "exhausted" ||
      pace.weekly === "exhausted"
    )
      return "quota";
    if (
      pace.fiveHour === "unknown" ||
      pace.weekly === "unknown" ||
      pace.weeklyLag === null
    )
      return "unknown";
    return "usable";
  };
  const usableCandidates = candidates.filter(
    (candidate) => availability(candidate) === "usable",
  );
  if (usableCandidates.length === 0)
    return {
      v: 1,
      status: "wait",
      reason: candidates.some(
        (candidate) => availability(candidate) === "unknown",
      )
        ? "unknown"
        : "quota",
    };
  const ids = new Set(usableCandidates.map((candidate) => candidate.id));
  const usable: Usable = (destination) => ids.has(destination.name);
  const { kind, size, now, folded, paces } = input;
  const groups = groupsForCell(folded, kind, size, now, DEFAULT_SINCE_DAYS);
  const recordPick = pickByRecords(
    groups,
    kind,
    (destination) =>
      usable(destination) && bothUnder(paces[destination.provider]),
    harness,
  );
  if (recordPick !== null)
    return selectConstrainedCandidate(
      usableCandidates.filter(
        (candidate) => candidate.id === recordPick.dest.name,
      ),
    );
  const weekly = ruleTwo(
    groups,
    paces,
    kind,
    usable,
    harness,
    ids.has("sonnet"),
  );
  const first = weekly.candidates[0];
  if (first !== undefined) {
    const maximum = Math.max(
      ...weekly.candidates.map((candidate) => candidate.weeklyLag),
    );
    const tied = new Set(
      weekly.candidates
        .filter((candidate) => candidate.weeklyLag >= maximum - LAG_TIE_POINTS)
        .map((candidate) => candidate.destination),
    );
    return selectConstrainedCandidate(
      usableCandidates.filter((candidate) => tied.has(candidate.id)),
    );
  }
  // Keep the existing default, but only if that candidate passed every gate.
  const fallback =
    harness === "claude"
      ? usableCandidates.find((candidate) => candidate.id === "sonnet")
      : usableCandidates.find((candidate) => bothUnder(paceFor(candidate)));
  return fallback === undefined
    ? { v: 1, status: "no-candidate" }
    : selectConstrainedCandidate(
        usableCandidates.filter((candidate) => candidate.id === fallback.id),
      );
}

/** Everything printed is an enum, a number, or a display name: never stored free text. */
export function buildRoute(input: RouteInput): string[] {
  const { kind, size, now, folded, paces } = input;
  const out: string[] = [ROUTE_HEADER];
  if (input.ledgerLarge) out.push("台帳が大きい。分割を検討");
  if (folded.exclusions.length > 0) {
    out.push(`集計から外した: ${folded.exclusions.length} 件`);
  }
  const { harness, groups, usable, recordPick, ruleTwoResult, pick } =
    decide(input);
  out.push(pick.line);
  if (
    ruleTwoResult !== null &&
    needsFailureLine(pick, groups) &&
    pick === ruleTwoResult.chosen
  ) {
    out.push(
      failureLine(
        pick,
        ruleTwoResult,
        groups,
        kind,
        size,
        now,
        paces,
        harness,
        usable,
      ),
    );
  }
  if (
    recordPick === null &&
    ruleTwoResult !== null &&
    ruleTwoResult.reasons.length > 0
  ) {
    out.push(`  除外: ${ruleTwoResult.reasons.join("、")}`);
  }
  const candidate =
    pick.dest === "wait"
      ? null
      : explore(folded, paces, kind, size, now, usable, pick.destination);
  const candidateLines: string[] = [];
  if (candidate !== null && candidate.destination !== pick.destination) {
    candidateLines.push(candidate.line);
  }
  out.push(...candidateLines);
  const trialDestination =
    pick.destination !== null ? DESTINATIONS[pick.destination] : null;
  const trialLine = effortTrialLine(folded, trialDestination, kind, size, now);
  if (trialLine !== null) out.push(trialLine);

  const windows = PROVIDERS.map(
    (n) => `${n} 5h=${label(paces[n].fiveHour)} week=${label(paces[n].weekly)}`,
  ).join(" | ");
  out.push(`窓: ${windows}`);
  if (input.lookahead !== null) out.push(lookaheadLine(input.lookahead));
  // Every window reads unknown in both cases; without a cause nobody can tell
  // a stale deployment from a provider outage.
  if (input.usageMissing) {
    out.push(
      "  窓の注意: ai-usage を起動できない、または結果を読めない。ai-usage claude codex --summary を手動で確認する",
    );
  }
  if (input.windowMinsMissing) {
    out.push(
      "  窓の注意: ai-usage の窓の長さを読めない。~/.local/share/ai-usage/summary.ts が古い。引数なしの chezmoi apply で直る",
    );
  }

  out.push(`${kind}×${size} の記録 (直近 ${DEFAULT_SINCE_DAYS} 日):`);
  if (groups.length === 0) out.push("  (記録なし)");
  for (const g of groups) {
    out.push(`  ${groupLabel(g)}: ${formatRates(g)} ${formatLapse(g)}`);
    if (!comparable(g))
      out.push(
        `    比較不可: ${!enoughRecords(g) ? `件数不足 ${g.n} 件 ` : ""}${lapseTooHigh(g) ? `記録漏れ過多 ${g.lapses}/${g.groupTotal} 件 ` : ""}${unknownVerdicts(g) ? `未知採否 ${unknownVerdicts(g)} 件` : ""}`,
      );
  }
  const inCell = new Set(groups.map(groupKey));
  for (const g of lapseGroups(folded, now, DEFAULT_SINCE_DAYS)) {
    if (!inCell.has(groupKey(g)) && lapseTooHigh(g)) {
      out.push(`  ${groupLabel(g)}: ${formatLapse(g)}`);
    }
  }

  out.push(
    input.pendingSession === null
      ? `記録待ち: 全体 ${input.pendingTotal}`
      : `記録待ち: このセッション ${input.pendingSession} / 全体 ${input.pendingTotal}`,
  );
  const { version, type, broken } = input.skipped;
  if (version + type + broken > 0) {
    out.push(
      `読み飛ばし: v違い ${version} / 知らない type ${type} / 壊れた行 ${broken}`,
    );
  }
  const prompt = reviewPromptLine(input.due);
  if (prompt !== null) out.push(prompt);
  return out;
}
