import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  activeEntries,
  expiredEntries,
  formatSrc,
  isExpired,
  isValidUntilDate,
  untilStateOf,
  parseLearningsFile,
  parseSrc,
  serializeLearningsFile,
  type LearningsFile,
} from "../../lib/agent-learnings/core/learnings-file.ts";

const SAMPLE = [
  "<!-- agent-learnings format: 2; key: github.com/berlysia/foo -->",
  "",
  "# Learnings: github.com/berlysia/foo",
  "",
  "## bun test は --preload を読まない",
  "<!-- id: L-3f9c0a1b2d4e; seen: 3; repos: github.com/berlysia/foo; updated: 2026-10-15T01:02:03Z; extra: kept -->",
  "bunfig.toml の [test] preload に書く。",
  "",
  "## 二つ目",
  "<!-- id: L-000000000001; seen: 1; repos: github.com/berlysia/foo,github.com/berlysia/bar; updated: 2026-10-14T00:00:00Z -->",
  "本文。",
  "",
].join("\n");

describe("parseLearningsFile", () => {
  it("round-trips retired entries and their metadata", () => {
    const text = SAMPLE.replaceAll("github.com/berlysia/foo -->", "retired -->")
      .replace("# Learnings: github.com/berlysia/foo", "# Learnings: retired")
      .replace("extra: kept", "retired: 2026-10-16; by: votes")
      .replace(
        "updated: 2026-10-14T00:00:00Z -->",
        "updated: 2026-10-14T00:00:00Z; retired: 2026-10-17; by: human -->",
      );
    const parsed = parseLearningsFile(text);
    ok(parsed.ok);
    strictEqual(serializeLearningsFile(parsed.value), text);
  });
  it("round-trips the canonical form", () => {
    const parsed = parseLearningsFile(SAMPLE);
    ok(parsed.ok);
    strictEqual(serializeLearningsFile(parsed.value), SAMPLE);
  });
  it("parses metadata and keeps unknown keys", () => {
    const parsed = parseLearningsFile(SAMPLE);
    ok(parsed.ok);
    const first = parsed.value.entries[0];
    strictEqual(first?.id, "L-3f9c0a1b2d4e");
    strictEqual(first?.seen, 3);
    deepStrictEqual(first?.extra, [["extra", "kept"]]);
    deepStrictEqual(parsed.value.entries[1]?.repos, [
      "github.com/berlysia/foo",
      "github.com/berlysia/bar",
    ]);
  });
  it("marks an unknown format as read-only", () => {
    const parsed = parseLearningsFile(SAMPLE.replace("format: 2", "format: 3"));
    ok(parsed.ok);
    strictEqual(parsed.value.readOnly, true);
  });
  it("marks a file without the format marker as read-only, keeping no entries", () => {
    const parsed = parseLearningsFile("# 手で書いたメモ\n");
    ok(parsed.ok);
    strictEqual(parsed.value.readOnly, true);
    strictEqual(parsed.value.entries.length, 0);
  });
  it("fails when a heading is not followed by a meta line", () => {
    strictEqual(
      parseLearningsFile(
        SAMPLE.replace("<!-- id: L-3f9c0a1b2d4e", "x <!-- id: L-3f9c0a1b2d4e"),
      ).ok,
      false,
    );
  });
  it("fails when a body spans two lines", () => {
    strictEqual(
      parseLearningsFile(SAMPLE.replace("本文。", "本文。\n続き")).ok,
      false,
    );
  });
  it("fails on a malformed id or repo key", () => {
    strictEqual(
      parseLearningsFile(SAMPLE.replace("L-3f9c0a1b2d4e", "L-XYZ")).ok,
      false,
    );
    strictEqual(
      parseLearningsFile(
        SAMPLE.replace("repos: github.com/berlysia/foo;", "repos: ../x;"),
      ).ok,
      false,
    );
  });
  it("round-trips an entry with empty repos (a common entry added outside any repo)", () => {
    const file: LearningsFile = {
      format: 2,
      key: "common",
      readOnly: false,
      entries: [
        {
          id: "L-0000000000aa",
          title: "t",
          body: "b",
          seen: 1,
          repos: [],
          updated: "2026-10-15T00:00:00Z",
          extra: [],
        },
      ],
    };
    const text = serializeLearningsFile(file);
    ok(text.includes("repos: ; updated"));
    const parsed = parseLearningsFile(text);
    ok(parsed.ok);
    deepStrictEqual(parsed.value, file);
  });
  it("round-trips an empty file", () => {
    const empty: LearningsFile = {
      format: 2,
      key: "local/x-1a2b3c4d",
      readOnly: false,
      entries: [],
    };
    const text = serializeLearningsFile(empty);
    strictEqual(
      text,
      "<!-- agent-learnings format: 2; key: local/x-1a2b3c4d -->\n\n# Learnings: local/x-1a2b3c4d\n",
    );
    const parsed = parseLearningsFile(text);
    ok(parsed.ok);
    deepStrictEqual(parsed.value, empty);
  });

  it("reads a format 1 file and writes it back as format 2 with times", () => {
    const v1 = SAMPLE.replace("format: 2", "format: 1")
      .replace("2026-10-15T01:02:03Z", "2026-10-15")
      .replace("2026-10-14T00:00:00Z", "2026-10-14");
    const parsed = parseLearningsFile(v1);
    ok(parsed.ok);
    strictEqual(parsed.value.readOnly, false);
    strictEqual(parsed.value.entries[0]?.updated, "2026-10-15T00:00:00Z");
    const out = serializeLearningsFile(parsed.value);
    ok(out.startsWith("<!-- agent-learnings format: 2;"));
    ok(out.includes("updated: 2026-10-15T00:00:00Z"));
    ok(!out.includes("src:") && !out.includes("why:"));
  });
  it("reads mixed date-only and timestamp updated values", () => {
    const text = SAMPLE.replace("2026-10-14T00:00:00Z", "2026-10-14");
    const parsed = parseLearningsFile(text);
    ok(parsed.ok);
    strictEqual(parsed.value.entries[0]?.updated, "2026-10-15T01:02:03Z");
    strictEqual(parsed.value.entries[1]?.updated, "2026-10-14T00:00:00Z");
  });
  it("rejects an updated that is neither a date nor a timestamp", () => {
    strictEqual(
      parseLearningsFile(SAMPLE.replace("2026-10-15T01:02:03Z", "yesterday"))
        .ok,
      false,
    );
  });
  it("sanitizes why so the meta line and other entries survive", () => {
    const file: LearningsFile = {
      format: 2,
      key: "common",
      readOnly: false,
      entries: [
        {
          id: "L-0000000000aa",
          title: "t",
          body: "b",
          seen: 1,
          repos: [],
          updated: "2026-10-15T00:00:00Z",
          extra: [["why", "a; b --> c\nnext <!-- d"]],
        },
        {
          id: "L-0000000000bb",
          title: "t2",
          body: "b2",
          seen: 1,
          repos: [],
          updated: "2026-10-15T00:00:00Z",
          extra: [["why", "x".repeat(300)]],
        },
      ],
    };
    const parsed = parseLearningsFile(serializeLearningsFile(file));
    ok(parsed.ok);
    strictEqual(parsed.value.entries.length, 2);
    deepStrictEqual(parsed.value.entries[0]?.extra, [
      ["why", "a、b  c next  d"],
    ]);
    strictEqual(parsed.value.entries[1]?.extra[0]?.[1].length, 200);
  });
  it("reads src as a range, a bare session, or no source", () => {
    deepStrictEqual(parseSrc("1a2b3c4d@100-2000"), {
      session: "1a2b3c4d",
      range: { start: 100, end: 2000 },
    });
    deepStrictEqual(parseSrc("1a2b3c4d"), { session: "1a2b3c4d", range: null });
    strictEqual(parseSrc("bad"), null);
    strictEqual(parseSrc("1a2b3c4d@100"), null);
    strictEqual(
      formatSrc({ session: "1a2b3c4d", range: { start: 1, end: 2 } }),
      "1a2b3c4d@1-2",
    );
  });
  it("keeps a file with an unreadable src readable", () => {
    const text = SAMPLE.replace("extra: kept", "src: bad; extra: kept");
    const parsed = parseLearningsFile(text);
    ok(parsed.ok);
    strictEqual(parsed.value.readOnly, false);
  });
  it("makes a 1-above format file read-only (stands in for a CLI that cannot read format 2)", () => {
    const parsed = parseLearningsFile(SAMPLE.replace("format: 2", "format: 3"));
    ok(parsed.ok);
    strictEqual(parsed.value.readOnly, true);
  });
});

const withExtra = (extra: Array<[string, string]>) => ({
  id: "L-000000000001",
  title: "t",
  body: "b",
  seen: 1,
  repos: [],
  updated: "2026-10-01T00:00:00Z",
  extra,
});
// ローカル時刻で作る（期限はローカルの日付で判定する）
const localAt = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min, 0);

describe("isExpired", () => {
  const until = withExtra([["until", "2026-11-30"]]);
  it("is not expired on the until day, even at 23:30 local time", () => {
    strictEqual(isExpired(until, localAt(2026, 11, 30, 0, 0)), false);
    strictEqual(isExpired(until, localAt(2026, 11, 30, 23, 30)), false);
  });
  it("is expired from the next local day", () => {
    strictEqual(isExpired(until, localAt(2026, 12, 1, 0, 0)), true);
  });
  it("never expires an entry without until", () => {
    strictEqual(isExpired(withExtra([]), localAt(2099, 1, 1)), false);
  });
  it("treats malformed, empty and non-existent dates as expired", () => {
    for (const value of [
      "2026-13-40",
      "",
      "2026-02-30",
      "tomorrow",
      "2026-1-1",
    ])
      strictEqual(
        isExpired(withExtra([["until", value]]), localAt(2026, 1, 1)),
        true,
        value,
      );
  });
  it("treats duplicate until keys as expired in either order", () => {
    const now = localAt(2026, 11, 12);
    for (const pair of [
      [
        ["until", "2026-12-31"],
        ["until", "2026-01-01"],
      ],
      [
        ["until", "2026-01-01"],
        ["until", "2026-12-31"],
      ],
      [
        ["until", "2026-12-31"],
        ["until", "2026-12-31"],
      ],
    ] as Array<Array<[string, string]>>)
      strictEqual(isExpired(withExtra(pair), now), true);
  });
  it("treats an invalid now as expired for entries with until only", () => {
    const bad = new Date(Number.NaN);
    strictEqual(isExpired(until, bad), true);
    strictEqual(isExpired(withExtra([]), bad), false);
  });
  it("classifies until states", () => {
    deepStrictEqual(untilStateOf(withExtra([])), { kind: "none" });
    deepStrictEqual(untilStateOf(until), { kind: "valid", date: "2026-11-30" });
    deepStrictEqual(untilStateOf(withExtra([["until", "x"]])), {
      kind: "invalid",
    });
    strictEqual(isValidUntilDate("2028-02-29"), true);
    strictEqual(isValidUntilDate("2027-02-29"), false);
  });
});

describe("activeEntries", () => {
  const file = (entries: ReturnType<typeof withExtra>[]): LearningsFile => ({
    format: 2,
    key: "common",
    readOnly: false,
    entries,
  });
  it("drops expired entries and keeps the rest in order", () => {
    const keep = { ...withExtra([]), id: "L-000000000002" };
    const live = {
      ...withExtra([["until", "2026-11-30"]]),
      id: "L-000000000003",
    };
    const dead = {
      ...withExtra([["until", "2026-11-01"]]),
      id: "L-000000000004",
    };
    const f = file([keep, dead, live]);
    const now = localAt(2026, 11, 12);
    deepStrictEqual(
      activeEntries(f, now).entries.map((e) => e.id),
      ["L-000000000002", "L-000000000003"],
    );
    deepStrictEqual(
      expiredEntries(f, now).map((e) => e.id),
      ["L-000000000004"],
    );
    strictEqual(f.entries.length, 3);
  });
});

describe("until round trip", () => {
  it("keeps until through parse and serialize, at format 2", () => {
    const text = SAMPLE.replace(
      "extra: kept",
      "extra: kept; until: 2026-11-30",
    );
    const parsed = parseLearningsFile(text);
    ok(parsed.ok);
    strictEqual(parsed.value.format, 2);
    strictEqual(serializeLearningsFile(parsed.value), text);
  });
});
