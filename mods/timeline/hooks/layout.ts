import type { Card } from "./model";
export type Placed = {
  top: number;
  height: number;
  heading: string;
  text: string;
  start: number;
  end: number;
  count: number;
  // True when the card sits below its start row because every column was
  // busy; its heading still carries the real start time.
  shifted: boolean;
};
const formatHeading = (start: number, end: number, approx: boolean): string => {
  const time = new Date(start);
  const hh = String(time.getHours()).padStart(2, "0");
  const mm = String(time.getMinutes()).padStart(2, "0");
  const sec = Math.floor((end - start) / 1000);
  const duration =
    sec >= 3600
      ? `${Math.floor(sec / 3600)}h ${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}m`
      : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
  // An approximate end (a shell notification without duration_ms is taken
  // when received, which is later than the real end) is marked so the
  // duration is not read as measured.
  return `${hh}:${mm} · ${approx ? "~" : ""}${duration}`;
};
export function layout(
  cards: Card[],
  now: number,
  secondsPerRow: number,
  maxColumns: number,
  // The pane passes 2 so every card keeps a row for its text: one-row cards
  // in narrow columns lost the text to truncation (T5). Tests keep 1, the
  // purely time-proportional height.
  minRows = 1,
): Placed[][] {
  if (!cards.length || maxColumns < 1) return [];
  const rowMs = secondsPerRow * 1000;
  const sorted = [...cards].sort((a, b) => a.start - b.start);
  const origin = sorted[0]?.start ?? 0;
  const columns: Placed[][] = [];
  // Real-time end of the last work in each column, to keep parallel work in
  // separate columns.
  const ends: number[] = [];
  for (const c of sorted) {
    const end = Math.max(c.start, c.end ?? now);
    const desiredTop = Math.floor((c.start - origin) / rowMs);
    const height = Math.max(minRows, Math.ceil((end - c.start) / rowMs));
    let col = ends.findIndex((x) => x <= c.start);
    if (col < 0 && ends.length < maxColumns) col = ends.length;
    // Every column is busy: stack under the column that frees up first
    // instead of hiding the card behind a "+N" count, which in a narrow pane
    // hid most of the work (T5).
    const forced = col < 0;
    if (forced) {
      const bottoms = columns.map((list) => {
        const last = list.at(-1);
        return last ? last.top + last.height : 0;
      });
      col = bottoms.indexOf(Math.min(...bottoms));
    }
    ends[col] = Math.max(ends[col] ?? 0, end);
    const list = columns[col] ?? (columns[col] = []);
    const prev = list.at(-1);
    const prevBottom = prev ? prev.top + prev.height : 0;
    if (!forced && prev && desiredTop < prevBottom) {
      // Sequential work that only overlaps after rounding to rows: one
      // "N 件" card, so it does not look parallel.
      prev.height = Math.max(prevBottom, desiredTop + height) - prev.top;
      prev.end = end;
      prev.count++;
      prev.heading = `${prev.count} 件`;
      prev.text = c.text || c.label;
      continue;
    }
    const top = Math.max(desiredTop, prevBottom);
    list.push({
      top,
      height,
      heading: formatHeading(c.start, end, c.endApprox === true),
      text: c.text || c.label,
      start: c.start,
      end,
      count: 1,
      shifted: top > desiredTop,
    });
  }
  return columns;
}
