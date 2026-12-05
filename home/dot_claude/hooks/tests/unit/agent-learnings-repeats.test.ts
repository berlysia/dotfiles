import { deepStrictEqual, strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { InjectionLine } from "../../lib/agent-learnings/core/metrics.ts";
import {
  appendRepeats,
  detectRepeats,
  formatRepeatLine,
  formatRepeatStatusLines,
  loadRepeats,
  parseRepeatLines,
  summarizeRepeats,
  type RepeatLine,
} from "../../lib/agent-learnings/core/repeats.ts";
import { storePaths } from "../../lib/agent-learnings/core/store.ts";

const NOW = new Date("2026-10-22T00:00:00.000Z");
const REPO = "github.com/a/b";
const ID = "L-000000000001";
const hoursAgo = (h: number) =>
  new Date(NOW.getTime() - h * 3_600_000).toISOString();
const line = (over: Partial<RepeatLine> = {}): RepeatLine => ({
  v: 1,
  at: hoursAgo(1),
  sessionId: "s1",
  repoKey: REPO,
  id: ID,
  op: "add",
  ...over,
});
const injection = (over: Partial<InjectionLine> = {}): InjectionLine => ({
  v: 1,
  at: hoursAgo(5),
  repoKey: REPO,
  id: ID,
  kind: "pre",
  trigger: "cmd:git commit",
  ...over,
});
const withStore = (fn: (store: string) => void): void => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "al-repeats-")));
  try {
    const store = join(root, "store");
    mkdirSync(join(store, ".state"), { recursive: true });
    fn(store);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("repeats.log lines", () => {
  it("drops lines with an unknown op or a malformed id", () => {
    const text = [
      formatRepeatLine(line()),
      formatRepeatLine(line({ op: "update" })),
      JSON.stringify({ ...line(), op: "remove" }),
      JSON.stringify({ ...line(), id: "L-XYZ" }),
    ].join("\n");
    const parsed = parseRepeatLines(text);
    strictEqual(parsed.lines.length, 2);
    strictEqual(parsed.unreadable, 2);
  });
  it("does not write a line whose sessionId is too long or empty", () => {
    withStore((store) => {
      appendRepeats(store, [
        line({ sessionId: "x".repeat(129) }),
        line({ sessionId: "" }),
        line(),
      ]);
      deepStrictEqual(loadRepeats(store).lines, [line()]);
    });
  });
  it("does not follow a symlinked repeats.log", () => {
    withStore((store) => {
      const target = join(store, "target");
      writeFileSync(target, "keep");
      symlinkSync(target, storePaths(store).repeatsLog);
      strictEqual(appendRepeats(store, [line()]), false);
      strictEqual(readFileSync(target, "utf8"), "keep");
    });
  });
});

describe("detectRepeats", () => {
  const snap = (seen: number, body = "b") => ({
    id: ID,
    seen,
    title: "t",
    body,
  });
  it("classifies by text change, not by update", () => {
    deepStrictEqual(detectRepeats([snap(2)], [snap(3)]), [
      { id: ID, op: "add" },
    ]);
    deepStrictEqual(detectRepeats([snap(2)], [snap(3, "new")]), [
      { id: ID, op: "update" },
    ]);
  });
  it("ignores new, removed and unchanged entries", () => {
    deepStrictEqual(detectRepeats([], [snap(1)]), []);
    deepStrictEqual(detectRepeats([snap(2)], []), []);
    deepStrictEqual(detectRepeats([snap(2)], [snap(2)]), []);
  });
});

describe("summarizeRepeats", () => {
  const summarize = (repeats: RepeatLine[], injections: InjectionLine[]) =>
    summarizeRepeats({ repeats, injections, now: NOW });
  it("counts an add after a scene injection", () => {
    const s = summarize(
      [line({ at: hoursAgo(3) }), line({ at: hoursAgo(2) })],
      [injection()],
    );
    strictEqual(s.scene, 2);
    deepStrictEqual(
      formatRepeatStatusLines({
        summary: s,
        unreadable: 0,
        injectionsCoverDays: null,
      }),
      [
        "repeats (14d): add 2 update 0（add のうち場面で注入済み 2 開始時の索引のみ 0 注入なし 0）",
        `repeat: ${ID}（再抽出 2 / 先の場面注入 1: pre 1）${REPO}`,
      ],
    );
  });
  it("separates session-only and later injections", () => {
    strictEqual(
      summarize([line()], [injection({ kind: "session" })]).sessionOnly,
      1,
    );
    strictEqual(summarize([line({ at: hoursAgo(6) })], [injection()]).none, 1);
  });
  it("ignores lines older than 14 days", () => {
    strictEqual(summarize([line({ at: hoursAgo(15 * 24) })], []).add, 0);
  });
  it("lists at most 10 repeat lines", () => {
    const ids = Array.from(
      { length: 12 },
      (_, i) => `L-${(i + 1).toString(16).padStart(12, "0")}`,
    );
    const s = summarize(
      ids.map((id) => line({ id })),
      ids.map((id) => injection({ id })),
    );
    const lines = formatRepeatStatusLines({
      summary: s,
      unreadable: 0,
      injectionsCoverDays: 3,
    });
    strictEqual(lines.length, 12);
    strictEqual(lines.at(-1), "repeat: 他 2 件");
    strictEqual(lines[0]?.endsWith(" (injections cover 3d)"), true);
  });
});
