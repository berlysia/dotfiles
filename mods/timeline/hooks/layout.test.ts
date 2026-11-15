import { expect, test } from "claude-code/testing";
import { layout } from "./layout";
import type { Card } from "./model";
const card = (key: string, start: number, end: number): Card => ({
  key,
  kind: "bash",
  label: key,
  start,
  end,
  status: "completed",
  text: key,
  index: -1,
});
test("real overlap creates columns and rounded overlap combines", () => {
  expect(
    layout([card("a", 0, 60000), card("b", 30000, 90000)], 90000, 15, 3).length,
  ).toBe(2);
  const result = layout(
    [card("a", 0, 1000), card("b", 10000, 11000)],
    11000,
    60,
    3,
  );
  expect(result[0]?.[0]?.heading).toBe("2 件");
});
test("a minimum of two rows keeps a row for the text of a short card", () => {
  const [col] = layout([card("a", 0, 7000)], 7000, 60, 3, 2);
  expect(col?.[0]?.height).toBe(2);
  expect(col?.[0]?.text).toBe("a");
  const [single] = layout([card("a", 0, 7000)], 7000, 60, 3);
  expect(single?.[0]?.height).toBe(1);
});
test("work beyond the column cap stacks below instead of hiding", () => {
  const cards = Array.from({ length: 5 }, (_, i) =>
    card(String(i), 0, 3753000),
  );
  const cols = layout(cards, 3753000, 15, 3);
  expect(cols.map((col) => col.length)).toEqual([2, 2, 1]);
  expect(cols.flat().length).toBe(5);
  expect([cols[0]?.[1]?.top, cols[0]?.[1]?.shifted]).toEqual([251, true]);
  expect(cols[0]?.[0]?.shifted).toBe(false);
  expect(cols[0]?.[0]?.heading).toContain("1h 02m");
  expect(cols.flat().some((c) => c.heading.includes("+"))).toBe(false);
});
test("an approximate end is marked in the heading", () => {
  const approx = { ...card("a", 0, 32000), endApprox: true };
  expect(layout([approx], 32000, 60, 1)[0]?.[0]?.heading).toContain(
    "· ~0m 32s",
  );
  expect(
    layout([card("b", 0, 32000)], 32000, 60, 1)[0]?.[0]?.heading,
  ).toContain("· 0m 32s");
});
test("one column stacks parallel short work in start order", () => {
  const cols = layout(
    [card("a", 0, 7000), card("b", 1000, 12000), card("c", 2000, 9000)],
    12000,
    60,
    1,
    2,
  );
  expect(cols.length).toBe(1);
  expect(cols[0]?.map((c) => [c.top, c.height, c.text])).toEqual([
    [0, 2, "a"],
    [2, 2, "b"],
    [4, 2, "c"],
  ]);
});

test("positions and heights follow real time", () => {
  const overlap = layout(
    [card("a", 0, 60000), card("b", 30000, 90000)],
    90000,
    15,
    3,
  );
  expect(overlap.map((col) => [col[0]?.top, col[0]?.height])).toEqual([
    [0, 4],
    [2, 4],
  ]);
  const sequential = layout(
    [card("a", 0, 60000), card("b", 120000, 180000)],
    180000,
    15,
    3,
  );
  expect(sequential.length).toBe(1);
  expect(sequential[0]?.map((c) => c.top)).toEqual([0, 8]);
  const rounded = layout(
    [card("a", 0, 1000), card("b", 10000, 11000)],
    11000,
    60,
    3,
  );
  expect([
    rounded[0]?.[0]?.top,
    rounded[0]?.[0]?.height,
    rounded[0]?.[0]?.heading,
  ]).toEqual([0, 1, "2 件"]);
  expect(
    layout([card("a", 0, 30000), card("b", 10000, 40000)], 40000, 60, 3).length,
  ).toBe(2);
});
