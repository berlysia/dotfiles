/** Plain-text view of the usage for a person at a terminal (the default output). */

import { isRecord } from "./lib.ts";
import {
  isGeminiGroup,
  summarizeAntigravity,
  type ProviderSummary,
  type UsageWindow,
} from "./summary.ts";

const NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  "opencode-go": "OpenCode Go",
  sarashina: "Sarashina",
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

// Truncated, as the status line: 100 only once the window is used up.
function formatWindow(label: string, window: UsageWindow): string {
  const percent = `${label} ${Math.floor(window.usedPercent)}%`;
  return window.resetsAt === null
    ? percent
    : `${percent} (${localTime(window.resetsAt)})`;
}

// The summary has no month; only Go's payload carries one.
function goMonth(data: Record<string, unknown>): UsageWindow | null {
  const month = data.monthly;
  if (!isRecord(month) || typeof month.usedPercent !== "number") return null;
  return {
    usedPercent: month.usedPercent,
    resetsAt: typeof month.resetsAt === "string" ? month.resetsAt : null,
  };
}

const MUSE_WARNING_AFTER = 3;

function describeMuse(data: Record<string, unknown>, summary: ProviderSummary) {
  if (data.configured !== true) return "not configured";
  const reply = isRecord(data.reply) ? data.reply : null;
  let text: string;
  if (reply === null) text = "awaiting reply";
  else {
    const weekly =
      summary.weekly === null
        ? "no usage data"
        : formatWindow("week", summary.weekly);
    const checked =
      typeof reply.checkedAt === "string" &&
      Number.isFinite(Date.parse(reply.checkedAt))
        ? `, checked ${localTime(reply.checkedAt)}`
        : "";
    text = `${weekly}${summary.exhausted ? "  exhausted" : ""}${checked}${data.pending === true ? ", awaiting reply" : ""}`;
  }
  const count = typeof data.unanswered === "number" ? data.unanswered : 0;
  const since =
    typeof data.unansweredSince === "string" &&
    Number.isFinite(Date.parse(data.unansweredSince))
      ? ` since ${localTime(data.unansweredSince)}`
      : "";
  return count >= MUSE_WARNING_AFTER
    ? `${text}; warning: ${count} queries unanswered${since}`
    : text;
}

function describeRow(row: HumanRow): string {
  if (!row.ok) return `failed: ${row.error}`;
  const { summary } = row;
  if (row.provider === "muse")
    return describeMuse(isRecord(row.data) ? row.data : {}, summary);
  if (row.provider === "antigravity") {
    const data = isRecord(row.data) ? row.data : {};
    const formatQuota = (label: string, window: UsageWindow) =>
      formatWindow(label, {
        ...window,
        usedPercent: window.usedPercent + 1e-9,
      });
    const parts: string[] = [];
    const gemini = [
      summary.fiveHour && formatQuota("5h", summary.fiveHour),
      summary.weekly && formatQuota("week", summary.weekly),
    ].filter(Boolean);
    if (gemini.length) parts.push(`Gemini ${gemini.join("  ")}`);
    // The other groups (Claude and GPT) are shown only while in use.
    for (const group of Array.isArray(data.groups) ? data.groups : []) {
      if (!isRecord(group) || isGeminiGroup(group)) continue;
      const used = [
        ["5h", "fiveHour"],
        ["week", "weekly"],
      ] as const;
      const groupSummary = summarizeAntigravity({
        groups: [{ ...group, displayName: "Gemini" }],
      });
      const windows = used.flatMap(([label, key]) => {
        const window = groupSummary[key];
        return window && window.usedPercent > 0
          ? [formatQuota(label, window)]
          : [];
      });
      if (windows.length)
        parts.push(
          `${typeof group.displayName === "string" ? group.displayName.replace(/ models$/i, "") : ""} ${windows.join("  ")}`.trim(),
        );
    }
    if (summary.exhausted) parts.push("exhausted");
    return parts.length ? parts.join("  ") : "no usage data";
  }
  if (row.provider === "cursor" && summary.weekly === null) {
    const period = isRecord(row.data.periodUsage) ? row.data.periodUsage : {};
    const usage = isRecord(period.planUsage) ? period.planUsage : {};
    const percent = usage.totalPercentUsed;
    if (
      typeof percent === "number" &&
      Number.isFinite(percent) &&
      percent >= 0
    ) {
      const end =
        typeof period.billingCycleEnd === "string"
          ? Number(period.billingCycleEnd)
          : NaN;
      const date = new Date(end);
      return formatWindow("period", {
        usedPercent: percent,
        resetsAt: Number.isFinite(date.getTime()) ? date.toISOString() : null,
      });
    }
  }
  const month = row.provider === "opencode-go" ? goMonth(row.data) : null;
  const parts = [
    ...(summary.fiveHour === null
      ? []
      : [formatWindow("5h", summary.fiveHour)]),
    ...(summary.weekly === null ? [] : [formatWindow("week", summary.weekly)]),
    ...(month === null ? [] : [formatWindow("month", month)]),
    ...(summary.exhausted ? ["exhausted"] : []),
  ];
  if (parts.length > 0) return parts.join("  ");
  return summary.unmetered === true
    ? "reachable, no usage API"
    : "no usage data";
}

export function formatHuman(rows: readonly HumanRow[]): string {
  const names = rows.map((row) => NAMES[row.provider] ?? row.provider);
  const width = Math.max(0, ...names.map((name) => name.length));
  return rows
    .map((row, i) => `${(names[i] ?? "").padEnd(width)}  ${describeRow(row)}\n`)
    .join("");
}
