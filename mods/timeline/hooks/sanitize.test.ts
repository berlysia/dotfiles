import { expect, test } from "claude-code/testing";
import { clean, parseTaskNotification } from "./sanitize";
test("clean removes controls, bidi and limits text", () => {
  expect(clean("a\u001b[31mb")).toBe("a[31mb");
  expect(clean("x\u202ey\u200fz\u061c")).toBe("xyz");
  expect(clean("1\n2")).toBe("1 2");
  expect(clean("x".repeat(200)).length).toBe(120);
});
test("notification accepts only one safe id and bounded duration", () => {
  expect(
    parseTaskNotification(
      "<task-id>x1</task-id><status>completed</status>TOKEN=secret",
    ),
  ).toEqual({ taskId: "x1", status: "completed" });
  expect(
    parseTaskNotification("<task-id>x</task-id><task-id>y</task-id>"),
  ).toBeNull();
  expect(parseTaskNotification("<task-id>x; rm</task-id>")).toBeNull();
  expect(
    parseTaskNotification(
      "<task-id>x</task-id><duration_ms>1e12</duration_ms>",
    ),
  ).toEqual({ taskId: "x", status: "unknown" });
});

test("notification rejects missing ids and invalid durations, and maps unknown status", () => {
  expect(parseTaskNotification("<status>completed</status>")).toBeNull();
  for (const duration of ["-5", "abc", "1e12"]) {
    expect(
      parseTaskNotification(
        `<task-id>zz9</task-id><status>weird</status><duration_ms>${duration}</duration_ms>`,
      ),
    ).toEqual({ taskId: "zz9", status: "unknown" });
  }
});

test("clean removes every control and bidi range boundary", () => {
  for (const code of [
    0, 31, 127, 159, 0x061c, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069,
  ]) {
    expect(clean(`a${String.fromCodePoint(code)}b`)).toBe("ab");
  }
});
