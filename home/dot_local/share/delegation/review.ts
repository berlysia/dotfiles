import {
  AUTO_REWRITE_REVISIT_RECORDS,
  AUTO_REWRITE_STABLE_DAYS,
  DEFAULT_SINCE_DAYS,
  EXPLORE_MIN_RECORDS,
  EXPLORE_WINDOW_DAYS,
  FIVE_HOUR_AHEAD_PERCENT,
  FORECAST_MAX_AGE_MINUTES,
  FORECAST_RESETS_TOLERANCE_HOURS,
  LAPSE_RATIO_MAX_PERCENT,
  LOOKAHEAD_MIN_OBSERVED_HOURS,
  MIN_RECORDS,
  PENDING_LIMIT,
  RECORD_GAP_POINTS,
  REVIEW_AFTER_DAYS,
  REVIEW_AFTER_RECORDS,
  STALE_PENDING_DAYS,
  SURPLUS_MIN_POINTS,
  WEEK_LINE_EXTRA_DAYS,
  WEEK_LOOKAHEAD_HOURS,
} from "./constants.ts";
import {
  allCells,
  durationSummary,
  enoughRecords,
  foldedAsOf,
  formatLapse,
  formatRates,
  groupKey,
  groupLabel,
  groupsForCell,
  lapseReasonCounts,
  roleGroups,
  withinDays,
  type GroupStats,
} from "./aggregate.ts";
import { DESTINATIONS } from "./destinations.ts";
import { recordRuleOne } from "./route.ts";
import { displayModel, formatNote, type DelegationRow } from "./schema.ts";
import type { Folded, SkipCounts } from "./store.ts";

export const REVIEW_HEADER = "delegation review v1";

export type ReviewInput = {
  now: Date;
  sinceDays: number;
  folded: Folded;
  skipped: SkipCounts;
  ledgerLarge: boolean;
};

const NOTES_PER_GROUP = 3;

function constantsLine(): string {
  return [
    `週の目安=経過日数+${WEEK_LINE_EXTRA_DAYS}`,
    `5h ahead=${FIVE_HOUR_AHEAD_PERCENT}%`,
    `先読み=${WEEK_LOOKAHEAD_HOURS}h`,
    `先読みの観測下限=${LOOKAHEAD_MIN_OBSERVED_HOURS}h`,
    `予想ファイルの鮮度=${FORECAST_MAX_AGE_MINUTES}分`,
    `リセット時刻の許容差=${FORECAST_RESETS_TOLERANCE_HOURS}h`,
    `週枠の余り=${SURPLUS_MIN_POINTS}pt`,
    `規則 1 の差=${RECORD_GAP_POINTS}pt`,
    `率を出す最少件数=${MIN_RECORDS}`,
    `lapse 上限=${LAPSE_RATIO_MAX_PERCENT}%`,
    `探索=${EXPLORE_WINDOW_DAYS} 日 ${EXPLORE_MIN_RECORDS} 件`,
    `振り返り=${REVIEW_AFTER_RECORDS} 件 / ${REVIEW_AFTER_DAYS} 日`,
    `古い pending=${STALE_PENDING_DAYS} 日`,
    `pending 上限=${PENDING_LIMIT}`,
    `自動書き換えの再検討=${AUTO_REWRITE_REVISIT_RECORDS} 件超 / ${AUTO_REWRITE_STABLE_DAYS} 日`,
  ].join(" / ");
}

function durationLine(rows: readonly DelegationRow[]): string {
  const { median, valid, missing, estimated } = durationSummary(rows);
  return `所要時間 中央値 ${median === null ? "-" : `${median}ms`} (有効 ${valid} / 欠測 ${missing}${estimated === 0 ? "" : ` / 推定 ${estimated} 件`})`;
}

function groupDetail(
  folded: Folded,
  g: GroupStats,
  kind: string,
  size: string,
  now: Date,
  days: number,
): string[] {
  const rows = folded.delegations.filter(
    (d) =>
      d.kind === kind &&
      d.size === size &&
      groupKey(d) === groupKey(g) &&
      withinDays(d.at, now, days),
  );
  const defects = ["delegate", "main", "unknown"].map(
    (a) =>
      rows.filter((d) =>
        d.defectAttributions.includes(a as "delegate" | "main" | "unknown"),
      ).length,
  );
  const corrected = rows.filter((d) => d.verdictCorrections.length > 0).length;
  const knownReworks = rows.filter((d) => d.reworks !== undefined);
  const reworks = knownReworks.reduce((sum, d) => sum + (d.reworks ?? 0), 0);
  const out = [
    `  ${groupLabel(g)}: ${formatRates(g)} ${formatLapse(g)} 訂正 ${corrected} 件 欠陥報告対象 delegate ${defects[0]} / main ${defects[1]} / unknown ${defects[2]} 手直し ${reworks} 回 (既知 ${knownReworks.length} / 欠測 ${rows.length - knownReworks.length}) ${durationLine(rows)}`,
  ];
  if (kind === "review") {
    for (const { role, stats, rows: roleRows } of roleGroups(rows)) {
      out.push(`    ${role} ${formatRates(stats)} ${durationLine(roleRows)}`);
    }
  }
  const newest = [...rows]
    .filter((d) => d.note !== undefined && d.note !== "")
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, NOTES_PER_GROUP);
  for (const d of newest) out.push(`    ${formatNote(d.note ?? "")}`);
  if (!enoughRecords(g)) out.push("    定数の見直しには件数が足りない");
  if (displayModel(g.model).startsWith("m-")) {
    out.push("    既知の一覧に足す候補 (constants.ts の KNOWN_MODELS)");
  }
  return out;
}

const DAY_MS = 86_400_000;

/**
 * ADR-0055's revisit condition for one cell: rule 1 on records alone named the
 * same destination on each of the last 31 days, and today both that destination
 * and sonnet have more than the threshold. The window is fixed at the route
 * window so `--since` only decides which cells are looked at.
 */
function revisitLine(folded: Folded, kind: string, size: string, now: Date) {
  let first: ReturnType<typeof recordRuleOne> = null;
  for (let k = 0; k <= AUTO_REWRITE_STABLE_DAYS; k++) {
    const t = now.getTime() - k * DAY_MS;
    const groups = groupsForCell(
      foldedAsOf(folded, t),
      kind,
      size,
      new Date(t),
      DEFAULT_SINCE_DAYS,
    );
    const pick = recordRuleOne(groups, kind, size);
    if (pick === null) return null;
    if (k === 0) first = pick;
    else if (first === null || pick.dest.name !== first.dest.name) return null;
  }
  if (first === null) return null;
  const { dest, rep, claude } = first;
  if (
    rep.n <= AUTO_REWRITE_REVISIT_RECORDS ||
    claude.n <= AUTO_REWRITE_REVISIT_RECORDS
  ) {
    return null;
  }
  return `  自動書き換えの再検討の条件に当たる (ADR-0055): 記録だけの規則 1 の推奨 ${dest.label} が ${AUTO_REWRITE_STABLE_DAYS} 日変わらず、直近 ${DEFAULT_SINCE_DAYS} 日の ${dest.label} ${rep.n} 件と sonnet ${claude.n} 件がどちらも ${AUTO_REWRITE_REVISIT_RECORDS} 件を超えた`;
}

function effortReviewLines(groups: readonly GroupStats[]): string[] {
  const out: string[] = [];
  for (const destination of Object.values(DESTINATIONS)) {
    if (
      destination.effortTrials === undefined ||
      destination.match.effort === undefined
    ) {
      continue;
    }
    const matches = (effort: string) =>
      groups.find(
        (group) =>
          group.harness === destination.match.harness &&
          (destination.match.model === undefined ||
            group.model === destination.match.model) &&
          group.effort === effort,
      );
    const current = matches(destination.match.effort);
    if (current === undefined || current.n < EXPLORE_MIN_RECORDS) continue;
    for (const trialEffort of destination.effortTrials) {
      const trial = matches(trialEffort);
      if (trial === undefined || trial.n < EXPLORE_MIN_RECORDS) continue;
      out.push(
        `  effort の見直しの条件に当たる: ${destination.label} の ${trialEffort} ${trial.n} 件と ${destination.match.effort} ${current.n} 件がどちらも ${EXPLORE_MIN_RECORDS} 件以上。数値は上の組の行を見る`,
      );
    }
  }
  return out;
}

export function buildReview(input: ReviewInput): string[] {
  const { now, sinceDays } = input;
  const folded = foldedAsOf(input.folded, now.getTime());
  const out: string[] = [];
  if (input.ledgerLarge) out.push("台帳が大きい。分割を検討");
  out.push(`${REVIEW_HEADER} (直近 ${sinceDays} 日)`);
  if (folded.exclusions.length > 0) {
    out.push(`集計から外した: ${folded.exclusions.length} 件`);
    for (const { id, reason } of folded.exclusions) {
      out.push(`  ${id}: ${reason}`);
    }
  }
  out.push(`定数: ${constantsLine()}`);
  const cells = allCells(folded, now, sinceDays);
  if (cells.length === 0) out.push("(この範囲に記録なし)");
  for (const cell of cells) {
    out.push(`${cell.kind}×${cell.size}:`);
    for (const g of cell.groups) {
      out.push(...groupDetail(folded, g, cell.kind, cell.size, now, sinceDays));
    }
    const revisit = revisitLine(folded, cell.kind, cell.size, now);
    if (revisit !== null) out.push(revisit);
    out.push(...effortReviewLines(cell.groups));
  }
  const reasons = lapseReasonCounts(folded, now, sinceDays);
  out.push(
    `lapse 理由: stale ${reasons.stale} / capacity ${reasons.capacity} / manual ${reasons.manual} / 理由不明 ${reasons.unknown}`,
  );
  const { version, type, broken } = input.skipped;
  if (version + type + broken > 0) {
    out.push(
      `読み飛ばし: v違い ${version} / 知らない type ${type} / 壊れた行 ${broken}`,
    );
  }
  if (folded.ignoredAmends > 0) {
    out.push(`対応する記録のない amend: ${folded.ignoredAmends}`);
  }
  if (folded.badAmends > 0) {
    out.push(`読めない amend: ${folded.badAmends} 件`);
  }
  return out;
}
