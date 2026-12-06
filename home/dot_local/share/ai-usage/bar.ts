/**
 * Terminal bar for a usage window: the filled part is the share consumed and
 * a marker sits at the share of the period that has elapsed, so one glance
 * tells whether consumption runs ahead of time.
 */

export const BAR_WIDTH = 20;

const PARTIAL = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
const FULL = "█";
const EMPTY = "░";
const MARKER = "┃";

const RESET = "\u001b[0m";
const BOLD = "\u001b[1m";
const GREEN = "\u001b[32m";
const YELLOW = "\u001b[33m";
const RED = "\u001b[31m";

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * Share of a period elapsed at `now`, in percent (0 to 100). Null when the
 * period is unknown or empty.
 */
export function elapsedPercent(
  startMs: number,
  endMs: number,
  now: number,
): number | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  if (endMs <= startMs) return null;
  return clamp(((now - startMs) / (endMs - startMs)) * 100, 0, 100);
}

type Cell = { char: string; filled: boolean; marker: boolean };

function cells(usedPercent: number, elapsed: number | null): Cell[] {
  const eighths = Math.round(
    (clamp(usedPercent, 0, 100) / 100) * BAR_WIDTH * 8,
  );
  const full = Math.floor(eighths / 8);
  const partial = eighths % 8;
  const markerAt =
    elapsed === null
      ? -1
      : Math.min(BAR_WIDTH - 1, Math.floor((elapsed / 100) * BAR_WIDTH));
  return Array.from({ length: BAR_WIDTH }, (_, i) => {
    if (i === markerAt) return { char: MARKER, filled: false, marker: true };
    if (i < full) return { char: FULL, filled: true, marker: false };
    if (i === full && partial > 0)
      return { char: PARTIAL[partial] ?? "", filled: true, marker: false };
    return { char: EMPTY, filled: false, marker: false };
  });
}

/** Green while consumption keeps behind time, yellow ahead of it, red when used up. */
function fillColor(usedPercent: number, elapsed: number | null): string {
  if (usedPercent >= 100) return RED;
  if (elapsed !== null && usedPercent > elapsed) return YELLOW;
  return GREEN;
}

export function renderBar(
  usedPercent: number,
  elapsed: number | null,
  color: boolean,
): string {
  const parts = cells(usedPercent, elapsed);
  if (!color) return parts.map((cell) => cell.char).join("");
  const fill = fillColor(usedPercent, elapsed);
  const style = (cell: Cell) => (cell.marker ? BOLD : cell.filled ? fill : "");
  let out = "";
  let current = "";
  for (const cell of parts) {
    const next = style(cell);
    if (next !== current) {
      if (current !== "") out += RESET;
      out += next;
      current = next;
    }
    out += cell.char;
  }
  return current === "" ? out : `${out}${RESET}`;
}

/** Truncated, as the status line: 100 only once the window is used up. */
export function percentText(value: number): string {
  return `${Math.floor(value)}%`.padStart(4);
}

/** Whether to color the bars: a terminal, unless NO_COLOR is set. */
export function useColor(
  isTTY: boolean | undefined,
  env: Record<string, string | undefined>,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  return isTTY === true;
}
