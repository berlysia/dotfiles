import assert from "node:assert/strict";
import { test } from "node:test";
import {
  elapsedPercent,
  renderBar,
  useColor,
} from "../home/dot_local/share/ai-usage/bar.ts";
import { formatHuman } from "../home/dot_local/share/ai-usage/human.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-06T12:00:00Z");
const at = (ms) => new Date(ms).toISOString();
const ESC = "\u001b[";

test("elapsedPercent is the share of the period behind now, kept within 0 to 100", () => {
  assert.equal(elapsedPercent(0, 100, 25), 25);
  assert.equal(elapsedPercent(0, 100, -5), 0);
  assert.equal(elapsedPercent(0, 100, 500), 100);
  assert.equal(elapsedPercent(100, 100, 50), null);
  assert.equal(elapsedPercent(Number.NaN, 100, 50), null);
});

test("the bar fills with usage and the marker stands at the elapsed share", () => {
  assert.equal(renderBar(50, 25, false), "█████┃████░░░░░░░░░░");
  assert.equal(renderBar(10, 80, false), "██░░░░░░░░░░░░░░┃░░░");
  // Fractions of a cell use the eighth blocks; no marker without a period.
  assert.equal(renderBar(3, null, false), "▋░░░░░░░░░░░░░░░░░░░");
  // The end of the period keeps the marker on the last cell.
  assert.equal(renderBar(0, 100, false), "░░░░░░░░░░░░░░░░░░░┃");
  assert.equal(renderBar(150, 0, false), "┃███████████████████");
});

test("colors say whether usage runs ahead of time", () => {
  const green = renderBar(20, 50, true);
  const yellow = renderBar(60, 50, true);
  const red = renderBar(100, 50, true);
  assert.ok(green.startsWith(`${ESC}32m`), green);
  assert.ok(yellow.startsWith(`${ESC}33m`), yellow);
  assert.ok(red.startsWith(`${ESC}31m`), red);
  assert.ok(green.includes(`${ESC}1m┃`));
  // Stripped of escapes, the colored bar is the plain one.
  const strip = (text) =>
    text
      .split(ESC)
      .map((part, i) => (i === 0 ? part : part.replace(/^\d+m/, "")))
      .join("");
  assert.equal(strip(yellow), renderBar(60, 50, false));
  assert.ok(!renderBar(60, 50, false).includes(ESC));
});

test("color only on a terminal and never with NO_COLOR", () => {
  assert.equal(useColor(true, {}), true);
  assert.equal(useColor(false, {}), false);
  assert.equal(useColor(undefined, {}), false);
  assert.equal(useColor(true, { NO_COLOR: "1" }), false);
  assert.equal(useColor(true, { NO_COLOR: "" }), true);
});

test("each window gets a line with its bar, usage, elapsed time and reset", () => {
  const out = formatHuman(
    [
      {
        provider: "claude",
        ok: true,
        data: {},
        summary: {
          // 5h window resetting in 2h: 3h of 5h elapsed.
          fiveHour: { usedPercent: 33.4, resetsAt: at(NOW + 2 * HOUR) },
          // Weekly window resetting in 3.5 days: half elapsed.
          weekly: { usedPercent: 72, resetsAt: at(NOW + 3.5 * DAY) },
          exhausted: false,
        },
      },
      {
        provider: "codex",
        ok: true,
        data: {},
        summary: {
          fiveHour: null,
          weekly: { usedPercent: 10, resetsAt: null },
          exhausted: false,
        },
      },
    ],
    { now: NOW },
  );
  const lines = out.trimEnd().split("\n");
  assert.equal(lines.length, 3);
  assert.match(
    lines[0],
    /^Claude {2}5h {4}██████▋░░░░░┃░░░░░░░ {2}used {2}33% {2}time {2}60% {2}resets \d\d\/\d\d \d\d:\d\d$/,
  );
  assert.match(
    lines[1],
    /^ {6} {2}week {2}██████████┃███▍░░░░░ {2}used {2}72% {2}time {2}50% {2}resets /,
  );
  // No reset time: no marker and an unknown elapsed share.
  assert.match(
    lines[2],
    /^Codex {3}week {2}██░{18} {2}used {2}10% {2}time {4}\?$/,
  );
});

test("Cursor places the marker within the billing cycle", () => {
  const row = (periodUsage) => ({
    provider: "cursor",
    ok: true,
    data: { periodUsage },
    summary: { fiveHour: null, weekly: null, exhausted: false },
  });
  const end = NOW + 10 * DAY;
  const withStart = formatHuman(
    [
      row({
        planUsage: { totalPercentUsed: 10 },
        billingCycleStart: String(NOW - 10 * DAY),
        billingCycleEnd: String(end),
      }),
    ],
    { now: NOW },
  );
  assert.match(withStart, /used {2}10% {2}time {2}50% /);
  // Without the start, the cycle is the month before the end.
  const monthBefore = new Date(end);
  monthBefore.setMonth(monthBefore.getMonth() - 1);
  const expected = Math.floor(
    ((NOW - monthBefore.getTime()) / (end - monthBefore.getTime())) * 100,
  );
  const withoutStart = formatHuman(
    [
      row({
        planUsage: { totalPercentUsed: 10 },
        billingCycleEnd: String(end),
      }),
    ],
    { now: NOW },
  );
  assert.match(withoutStart, new RegExp(`time {1,2}${expected}% `));
});
