/** Plain-text view of the usage for a person at a terminal (`--human`). */

import { isRecord } from "./lib.ts";
import type { ProviderSummary, UsageWindow } from "./summary.ts";

const NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode (Z.ai)",
  "opencode-go": "OpenCode Go (estimated)",
  sarashina: "Sarashina",
};

export type HumanRow =
  | {
      provider: string;
      ok: true;
      data: Record<string, unknown>;
      summary: ProviderSummary;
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
  if (
    !isRecord(month) ||
    typeof month.usedUsd !== "number" ||
    typeof month.limitUsd !== "number" ||
    month.limitUsd <= 0
  )
    return null;
  return {
    usedPercent: (month.usedUsd / month.limitUsd) * 100,
    resetsAt: typeof month.resetsAt === "string" ? month.resetsAt : null,
  };
}

function describeRow(row: HumanRow): string {
  if (!row.ok) return `failed: ${row.error}`;
  const { summary } = row;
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
