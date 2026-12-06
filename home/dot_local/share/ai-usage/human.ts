/** Plain-text view of the usage for a person at a terminal (the default output). */

import { isRecord } from "./lib.ts";
import { elapsedPercent, percentText, renderBar } from "./bar.ts";
import {
  FIVE_HOUR_MINS,
  WEEK_MINS,
  isGeminiGroup,
  summarizeAntigravity,
  type ProviderSummary,
  type UsageWindow,
} from "./summary.ts";

const NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  muse: "Muse",
};

export type HumanRow =
  | {
      provider: string;
      ok: true;
      data: Record<string, unknown>;
      summary: ProviderSummary;
      /** Appended verbatim, e.g. the last stored values of a stale provider. */
      note?: string;
    }
  | { provider: string; ok: false; error: string };

function two(value: number): string {
  return String(value).padStart(2, "0");
}

function localTime(iso: string): string {
  const d = new Date(iso);
  return `${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const MINUTE_MS = 60_000;

/** One bar: a window and the period it covers, to place the elapsed marker. */
type Entry = {
  label: string;
  window: UsageWindow;
  /** Start of the period in epoch ms; null derives it from the duration. */
  startMs?: number | null;
  /** Period length; null when unknown (no marker). */
  durationMs: number | null;
};

type Described =
  | { kind: "text"; text: string }
  | { kind: "bars"; entries: Entry[]; notes: string[] };

const fiveHourEntry = (label: string, window: UsageWindow): Entry => ({
  label,
  window,
  durationMs: FIVE_HOUR_MINS * MINUTE_MS,
});
const weekEntry = (label: string, window: UsageWindow): Entry => ({
  label,
  window,
  durationMs: WEEK_MINS * MINUTE_MS,
});

function bars(entries: Entry[], notes: string[], empty: string): Described {
  return entries.length === 0 && notes.length === 0
    ? { kind: "text", text: empty }
    : { kind: "bars", entries, notes };
}

const MUSE_WARNING_AFTER = 3;

function describeMuse(
  data: Record<string, unknown>,
  summary: ProviderSummary,
): Described {
  if (data.configured !== true) return { kind: "text", text: "not configured" };
  const reply = isRecord(data.reply) ? data.reply : null;
  const entries: Entry[] = [];
  const notes: string[] = [];
  if (reply === null) notes.push("awaiting reply");
  else {
    if (summary.weekly === null) notes.push("no usage data");
    else entries.push(weekEntry("week", summary.weekly));
    if (summary.exhausted) notes.push("exhausted");
    if (
      typeof reply.checkedAt === "string" &&
      Number.isFinite(Date.parse(reply.checkedAt))
    )
      notes.push(`checked ${localTime(reply.checkedAt)}`);
    if (data.pending === true) notes.push("awaiting reply");
  }
  const count = typeof data.unanswered === "number" ? data.unanswered : 0;
  if (count >= MUSE_WARNING_AFTER) {
    const since =
      typeof data.unansweredSince === "string" &&
      Number.isFinite(Date.parse(data.unansweredSince))
        ? ` since ${localTime(data.unansweredSince)}`
        : "";
    notes.push(`warning: ${count} queries unanswered${since}`);
  }
  return { kind: "bars", entries, notes };
}

function describeAntigravity(
  data: Record<string, unknown>,
  summary: ProviderSummary,
): Described {
  // Remaining fractions such as 0.3 give 69.99999; nudge them before flooring.
  const quota = (window: UsageWindow): UsageWindow => ({
    ...window,
    usedPercent: window.usedPercent + 1e-9,
  });
  const entries: Entry[] = [];
  if (summary.fiveHour)
    entries.push(fiveHourEntry("Gemini 5h", quota(summary.fiveHour)));
  if (summary.weekly)
    entries.push(weekEntry("Gemini week", quota(summary.weekly)));
  // The other groups (Claude and GPT) are shown only while in use.
  for (const group of Array.isArray(data.groups) ? data.groups : []) {
    if (!isRecord(group) || isGeminiGroup(group)) continue;
    const groupSummary = summarizeAntigravity({
      groups: [{ ...group, displayName: "Gemini" }],
    });
    const name =
      typeof group.displayName === "string"
        ? group.displayName.replace(/ models$/i, "")
        : "";
    const prefix = name === "" ? "" : `${name} `;
    const five = groupSummary.fiveHour;
    const week = groupSummary.weekly;
    if (five && five.usedPercent > 0)
      entries.push(fiveHourEntry(`${prefix}5h`, quota(five)));
    if (week && week.usedPercent > 0)
      entries.push(weekEntry(`${prefix}week`, quota(week)));
  }
  return bars(entries, summary.exhausted ? ["exhausted"] : [], "no usage data");
}

function cursorPeriod(data: Record<string, unknown>): Entry | null {
  const period = isRecord(data.periodUsage) ? data.periodUsage : {};
  const usage = isRecord(period.planUsage) ? period.planUsage : {};
  const percent = usage.totalPercentUsed;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0)
    return null;
  const epoch = (value: unknown) =>
    typeof value === "string" || typeof value === "number"
      ? Number(value)
      : Number.NaN;
  const end = new Date(epoch(period.billingCycleEnd));
  const resetsAt = Number.isFinite(end.getTime()) ? end.toISOString() : null;
  let startMs = epoch(period.billingCycleStart);
  if (!Number.isFinite(startMs) && resetsAt !== null) {
    // The API may omit the start; Cursor bills monthly.
    const start = new Date(end);
    start.setMonth(start.getMonth() - 1);
    startMs = start.getTime();
  }
  return {
    label: "period",
    window: { usedPercent: percent, resetsAt },
    startMs: Number.isFinite(startMs) ? startMs : null,
    durationMs: null,
  };
}

function describeRow(row: HumanRow): Described {
  if (!row.ok) return { kind: "text", text: `failed: ${row.error}` };
  const { summary } = row;
  const data = isRecord(row.data) ? row.data : {};
  if (row.provider === "muse") return describeMuse(data, summary);
  if (row.provider === "antigravity") return describeAntigravity(data, summary);
  if (row.provider === "cursor" && summary.weekly === null) {
    const entry = cursorPeriod(data);
    if (entry) return { kind: "bars", entries: [entry], notes: [] };
  }
  const entries = [
    ...(summary.fiveHour === null
      ? []
      : [fiveHourEntry("5h", summary.fiveHour)]),
    ...(summary.weekly === null ? [] : [weekEntry("week", summary.weekly)]),
  ];
  return bars(entries, summary.exhausted ? ["exhausted"] : [], "no usage data");
}

function entryElapsed(entry: Entry, now: number): number | null {
  const resetsAt = entry.window.resetsAt;
  if (resetsAt === null) return null;
  const end = Date.parse(resetsAt);
  if (!Number.isFinite(end)) return null;
  if (entry.startMs !== undefined && entry.startMs !== null)
    return elapsedPercent(entry.startMs, end, now);
  if (entry.durationMs === null) return null;
  return elapsedPercent(end - entry.durationMs, end, now);
}

export type HumanOptions = {
  /** Epoch ms used for the elapsed marker (default: Date.now()). */
  now?: number;
  /** ANSI colors on the bars (default: off). */
  color?: boolean;
};

/**
 * One line per window: the bar fills with the share used and the marker (┃)
 * stands at the share of the period elapsed. A fill reaching past the marker
 * means consumption runs ahead of time.
 */
export function formatHuman(
  rows: readonly HumanRow[],
  options: HumanOptions = {},
): string {
  const now = options.now ?? Date.now();
  const color = options.color ?? false;
  const described = rows.map(describeRow);
  const names = rows.map((row) => NAMES[row.provider] ?? row.provider);
  const nameWidth = Math.max(0, ...names.map((name) => name.length));
  const labelWidth = Math.max(
    0,
    ...described.flatMap((d) =>
      d.kind === "bars" ? d.entries.map((e) => e.label.length) : [],
    ),
  );
  const lines: string[] = [];
  described.forEach((d, i) => {
    let name = (names[i] ?? "").padEnd(nameWidth);
    const blank = "".padEnd(nameWidth);
    const push = (text: string) => {
      lines.push(`${name}  ${text}`.trimEnd());
      name = blank;
    };
    if (d.kind === "text") {
      push(d.text);
      return;
    }
    for (const entry of d.entries) {
      const elapsed = entryElapsed(entry, now);
      const used = entry.window.usedPercent;
      const time =
        elapsed === null ? "time    ?" : `time ${percentText(elapsed)}`;
      const reset =
        entry.window.resetsAt === null
          ? ""
          : `  resets ${localTime(entry.window.resetsAt)}`;
      push(
        `${entry.label.padEnd(labelWidth)}  ${renderBar(used, elapsed, color)}  used ${percentText(used)}  ${time}${reset}`,
      );
    }
    if (d.notes.length) push(d.notes.join("  "));
  });
  return lines.map((line) => `${line}\n`).join("");
}
