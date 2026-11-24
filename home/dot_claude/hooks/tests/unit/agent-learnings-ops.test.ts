import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  applyOps,
  evictEntries,
  MAX_ENTRIES,
  type OpsContext,
  type OpsResult,
} from "../../lib/agent-learnings/core/ops.ts";
import {
  parseTriggers,
  type ValidatedTriggers,
} from "../../lib/agent-learnings/core/triggers.ts";
import type {
  LearningEntry,
  LearningsFile,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import { checkUntilChange } from "../../lib/agent-learnings/core/until.ts";

const KEY = "github.com/berlysia/foo";
const entry = (
  n: number,
  over: Partial<LearningEntry> = {},
): LearningEntry => ({
  id: `L-${n.toString(16).padStart(12, "0")}`,
  title: `title ${n}`,
  body: `body ${n}`,
  seen: 1,
  repos: [KEY],
  updated: "2026-10-01T00:00:00Z",
  extra: [],
  ...over,
});
const file = (entries: LearningEntry[]): LearningsFile => ({
  format: 2,
  key: KEY,
  readOnly: false,
  entries,
});
function ctx(): OpsContext {
  let counter = 0x100;
  return {
    today: "2026-10-15T09:08:07Z",
    repoKey: KEY,
    newId: () => `L-${(counter++).toString(16).padStart(12, "0")}`,
    rules: { allowUrl: false },
    extraRedact: [],
  };
}

describe("applyOps", () => {
  it("adds an entry with a fresh id and records evidence", () => {
    const r = applyOps(
      file([]),
      [{ op: "add", title: "t", body: "b", evidence: "e1" }],
      ctx(),
    );
    ok(r.ok);
    strictEqual(r.value.file.entries.length, 1);
    strictEqual(r.value.file.entries[0]?.updated, "2026-10-15T09:08:07Z");
    deepStrictEqual(r.value.file.entries[0]?.repos, [KEY]);
    deepStrictEqual(r.value.evidence, [`add ${r.value.addedIds[0]}: e1`]);
  });
  it("turns an add with a matching heading into seen+1", () => {
    const r = applyOps(
      file([entry(1, { title: "Ｔｉｔｌｅ  1" })]),
      [{ op: "add", title: "title 1", body: "x", evidence: "e" }],
      ctx(),
    );
    ok(r.ok);
    strictEqual(r.value.file.entries.length, 1);
    strictEqual(r.value.file.entries[0]?.seen, 2);
    strictEqual(r.value.addedIds[0], entry(1).id);
  });
  it("rejects two adds with the same normalized heading in one batch", () => {
    strictEqual(
      applyOps(
        file([]),
        [
          { op: "add", title: "Same", body: "a", evidence: "e" },
          { op: "add", title: "same", body: "b", evidence: "e" },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
  it("removes an existing id and rejects an unknown id", () => {
    ok(
      applyOps(
        file([entry(1)]),
        [{ op: "remove", id: entry(1).id, reason: "wrong" }],
        ctx(),
      ).ok,
    );
    strictEqual(
      applyOps(
        file([entry(1)]),
        [{ op: "remove", id: "L-ffffffffffff", reason: "x" }],
        ctx(),
      ).ok,
      false,
    );
  });
  it("rejects the whole list when any op is invalid", () => {
    strictEqual(
      applyOps(
        file([]),
        [
          { op: "add", title: "ok", body: "fine", evidence: "e" },
          { op: "add", title: "#bad", body: "fine", evidence: "e" },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
  it("enforces evidence and reason limits at 200 chars", () => {
    strictEqual(
      applyOps(
        file([]),
        [{ op: "add", title: "t", body: "b", evidence: "" }],
        ctx(),
      ).ok,
      false,
    );
    ok(
      applyOps(
        file([]),
        [{ op: "add", title: "t", body: "b", evidence: "e".repeat(200) }],
        ctx(),
      ).ok,
    );
    strictEqual(
      applyOps(
        file([]),
        [{ op: "add", title: "t", body: "b", evidence: "e".repeat(201) }],
        ctx(),
      ).ok,
      false,
    );
    ok(
      applyOps(
        file([entry(1)]),
        [{ op: "remove", id: entry(1).id, reason: "r".repeat(200) }],
        ctx(),
      ).ok,
    );
    strictEqual(
      applyOps(
        file([entry(1)]),
        [{ op: "remove", id: entry(1).id, reason: "r".repeat(201) }],
        ctx(),
      ).ok,
      false,
    );
  });
  it("rejects two ops on the same id", () => {
    strictEqual(
      applyOps(
        file([entry(1)]),
        [
          { op: "remove", id: entry(1).id, reason: "a" },
          { op: "remove", id: entry(1).id, reason: "b" },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
  it("evicts lowest seen, then oldest updated, when over the cap", () => {
    const full = Array.from({ length: MAX_ENTRIES }, (_, i) =>
      entry(i + 1, { seen: 2, updated: "2026-10-10T00:00:00Z" }),
    );
    full[5] = entry(6, { seen: 1, updated: "2026-10-12T00:00:00Z" });
    full[7] = entry(8, { seen: 1, updated: "2026-10-11T00:00:00Z" });
    const r = applyOps(
      file(full),
      [{ op: "add", title: "new", body: "b", evidence: "e" }],
      ctx(),
    );
    ok(r.ok);
    strictEqual(r.value.file.entries.length, MAX_ENTRIES);
    deepStrictEqual(r.value.evictedIds, [entry(8).id]);
  });
  it("returns the evicted entry itself, with every field as it was in the file", () => {
    const full = Array.from({ length: MAX_ENTRIES }, (_, i) =>
      entry(i + 1, { seen: 2, updated: "2026-10-10T00:00:00Z" }),
    );
    const victim = entry(8, {
      title: "victim title",
      body: "victim body",
      seen: 1,
      updated: "2026-10-11T00:00:00Z",
      repos: [KEY, "github.com/x/y"],
      extra: [["on", "cmd:git commit"]],
    });
    full[7] = victim;
    const expected = structuredClone(victim);
    const r = applyOps(
      file(full),
      [{ op: "add", title: "new", body: "b", evidence: "e" }],
      ctx(),
    );
    ok(r.ok);
    deepStrictEqual(r.value.evictedEntries, [expected]);
  });
  it("returns no evicted entries when the file stays within the cap", () => {
    const r = applyOps(
      file(Array.from({ length: MAX_ENTRIES - 1 }, (_, i) => entry(i + 1))),
      [{ op: "add", title: "new", body: "b", evidence: "e" }],
      ctx(),
    );
    ok(r.ok);
    deepStrictEqual(r.value.evictedIds, []);
    deepStrictEqual(r.value.evictedEntries, []);
  });
  it("refuses read-only files", () => {
    strictEqual(
      applyOps(
        { ...file([]), readOnly: true },
        [{ op: "add", title: "t", body: "b", evidence: "e" }],
        ctx(),
      ).ok,
      false,
    );
  });
});

describe("applyOps update", () => {
  const OTHER = "L-aaaaaaaaaaaa";
  it("changes only the body, bumps seen and updated, records evidence", () => {
    const r = applyOps(
      file([entry(1)]),
      [{ op: "update", id: entry(1).id, body: "new body", evidence: "ev" }],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(e?.body, "new body");
    strictEqual(e?.title, "title 1");
    strictEqual(e?.seen, 2);
    strictEqual(e?.updated, "2026-10-15T09:08:07Z");
    deepStrictEqual(r.value.evidence, [`update ${entry(1).id}: ev`]);
  });
  it("only bumps seen when title and body are omitted", () => {
    const r = applyOps(
      file([entry(1)]),
      [{ op: "update", id: entry(1).id, evidence: "ev" }],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(e?.seen, 2);
    strictEqual(e?.body, "body 1");
    strictEqual(e?.title, "title 1");
  });
  it("rejects an unknown id, a bad title, empty evidence and a URL body", () => {
    const base = file([entry(1)]);
    for (const op of [
      { op: "update" as const, id: OTHER, body: "b", evidence: "e" },
      { op: "update" as const, id: entry(1).id, title: "#x", evidence: "e" },
      { op: "update" as const, id: entry(1).id, body: "b", evidence: "" },
      {
        op: "update" as const,
        id: entry(1).id,
        body: "see https://example.com",
        evidence: "e",
      },
    ]) {
      strictEqual(applyOps(base, [op], ctx()).ok, false);
    }
  });
  it("flattens newlines and redacts secrets in evidence", () => {
    const r = applyOps(
      file([entry(1)]),
      [
        {
          op: "update",
          id: entry(1).id,
          evidence:
            "line1\nline2 token=ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        },
      ],
      ctx(),
    );
    ok(r.ok);
    const line = r.value.evidence[0] ?? "";
    ok(!line.includes("\n"));
    ok(line.includes("[REDACTED]"));
    ok(!line.includes("ghp_AAA"));
  });
  it("rejects update and remove on the same id", () => {
    strictEqual(
      applyOps(
        file([entry(1)]),
        [
          { op: "update", id: entry(1).id, evidence: "e" },
          { op: "remove", id: entry(1).id, reason: "r" },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
  it("rejects an add whose heading matches an updated entry", () => {
    strictEqual(
      applyOps(
        file([entry(1)]),
        [
          { op: "update", id: entry(1).id, evidence: "e" },
          { op: "add", title: "title 1", body: "b", evidence: "e" },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
  it("rejects an update whose new title collides with another entry", () => {
    strictEqual(
      applyOps(
        file([entry(1), entry(2)]),
        [{ op: "update", id: entry(1).id, title: "Title 2", evidence: "e" }],
        ctx(),
      ).ok,
      false,
    );
  });
  it("keeps an updated entry out of the eviction candidates", () => {
    const full = Array.from({ length: MAX_ENTRIES }, (_, i) =>
      entry(i + 1, { seen: 5, updated: "2026-10-10T00:00:00Z" }),
    );
    full[0] = entry(1, { seen: 1, updated: "2026-01-01T00:00:00Z" }); // 追い出し候補の筆頭
    const r = applyOps(
      file(full),
      [
        { op: "update", id: entry(1).id, evidence: "e" },
        { op: "add", title: "new", body: "b", evidence: "e" },
      ],
      ctx(),
    );
    ok(r.ok);
    ok(!r.value.evictedIds.includes(entry(1).id));
    strictEqual(r.value.evictedIds.length, 1);
  });
  it("drops a remove of a droppable missing id and applies the rest", () => {
    const r = applyOps(
      file([]),
      [
        { op: "remove", id: OTHER, reason: "r" },
        { op: "add", title: "t", body: "b", evidence: "e" },
      ],
      { ...ctx(), droppableIds: new Set([OTHER]) },
    );
    ok(r.ok);
    strictEqual(r.value.droppedCount, 1);
    strictEqual(r.value.file.entries.length, 1);
    strictEqual(r.value.removedIds.length, 0);
  });
  it("drops an update of a droppable missing id", () => {
    const r = applyOps(
      file([]),
      [{ op: "update", id: OTHER, body: "b", evidence: "e" }],
      { ...ctx(), droppableIds: new Set([OTHER]) },
    );
    ok(r.ok);
    strictEqual(r.value.droppedCount, 1);
  });
  it("rejects a missing id that is not droppable", () => {
    const r = applyOps(
      file([]),
      [{ op: "update", id: OTHER, body: "b", evidence: "e" }],
      { ...ctx(), droppableIds: new Set(["L-bbbbbbbbbbbb"]) },
    );
    strictEqual(r.ok, false);
  });
});

describe("evictEntries", () => {
  it("keeps the legacy ranking without a clock or without deadlines", () => {
    const entries = [
      entry(1, { seen: 5 }),
      entry(2, { seen: 0, extra: [["until", "2026-12-01"]] }),
    ];
    deepStrictEqual(evictEntries(entries, new Set(), 1).evictedIds, [
      entry(2).id,
    ]);
    entries[1] = entry(2, { seen: 0 });
    deepStrictEqual(
      evictEntries(entries, new Set(), 1),
      evictEntries(entries, new Set(), 1, new Date(2026, 10, 25)),
    );
  });
  it("evicts malformed deadlines with ordinary entries", () => {
    const entries = [
      entry(1, { seen: 0, extra: [["until", "2026-13-45"]] }),
      entry(2, { seen: 5 }),
      entry(3, { seen: 0, extra: [["until", "2026-11-25"]] }),
    ];
    deepStrictEqual(
      evictEntries(entries, new Set(), 1, new Date(2026, 10, 25)).evictedIds,
      [entry(1).id, entry(2).id],
    );
  });
  it("evicts the lowest seen among forty-one equal deadlines", () => {
    const entries = Array.from({ length: 41 }, (_, i) =>
      entry(i + 1, { seen: 40 - i, extra: [["until", "2026-12-01"]] }),
    );
    deepStrictEqual(
      evictEntries(entries, new Set([entry(1).id]), 40, new Date(2026, 10, 25))
        .evictedIds,
      [entry(41).id],
    );
  });
  it("evicts the earliest active deadline, using the old ranking for ties", () => {
    const entries = Array.from({ length: 41 }, (_, i) =>
      entry(i + 1, {
        seen: i,
        extra: [["until", i < 2 ? "2026-12-01" : "2026-12-05"]],
      }),
    );
    const r = evictEntries(
      entries,
      new Set([entry(1).id]),
      40,
      new Date(2026, 10, 25),
    );
    deepStrictEqual(r.evictedIds, [entry(2).id]);
  });
  it("protects active deadlines until ordinary entries are evicted", () => {
    const entries = [
      entry(1, { seen: 5 }),
      entry(2, { seen: 6 }),
      entry(3, { seen: 0, extra: [["until", "2026-12-01"]] }),
    ];
    deepStrictEqual(
      evictEntries(entries, new Set(), 2, new Date(2026, 10, 25)).evictedIds,
      [entry(1).id],
    );
    deepStrictEqual(
      evictEntries(entries, new Set(), 2, new Date(2026, 11, 2)).evictedIds,
      [entry(3).id],
    );
  });
  it("returns the entries untouched while under the limit", () => {
    const entries = [entry(1), entry(2)];
    const r = evictEntries(entries, new Set(), 2);
    deepStrictEqual(r.entries, entries);
    deepStrictEqual(r.evictedIds, []);
  });
  it("evicts the lowest seen first, then the oldest updated, then the earliest position", () => {
    const entries = [
      entry(1, { seen: 2, updated: "2026-10-01T00:00:00Z" }),
      entry(2, { seen: 1, updated: "2026-10-05T00:00:00Z" }),
      entry(3, { seen: 1, updated: "2026-10-02T00:00:00Z" }),
      entry(4, { seen: 1, updated: "2026-10-02T00:00:00Z" }),
    ];
    const r = evictEntries(entries, new Set(), 1);
    deepStrictEqual(r.evictedIds, [entry(3).id, entry(4).id, entry(2).id]);
    deepStrictEqual(
      r.evictedEntries.map((e) => e.id),
      r.evictedIds,
    );
    deepStrictEqual(
      r.entries.map((e) => e.id),
      [entry(1).id],
    );
  });
  it("never evicts a protected id, even when that leaves the file over the limit", () => {
    const entries = [entry(1), entry(2), entry(3)];
    const r = evictEntries(entries, new Set([entry(1).id, entry(2).id]), 1);
    deepStrictEqual(r.evictedIds, [entry(3).id]);
    strictEqual(r.entries.length, 2);
  });
});

describe("applyOps with on", () => {
  const trigs = (...values: string[]): ValidatedTriggers => {
    const r = parseTriggers(values);
    ok(r.ok);
    return r.value;
  };
  const extraOn = (e: LearningEntry | undefined): string | undefined =>
    e?.extra.find(([k]) => k === "on")?.[1];
  const withOn = (n: number, on: string, over: Partial<LearningEntry> = {}) =>
    entry(n, { extra: [["on", on]], seen: 3, ...over });

  it("writes on for a new add", () => {
    const r = applyOps(
      file([]),
      [
        {
          op: "add",
          title: "t",
          body: "b",
          evidence: "e",
          on: trigs("cmd:git commit"),
        },
      ],
      ctx(),
    );
    ok(r.ok);
    strictEqual(extraOn(r.value.file.entries[0]), "cmd:git commit");
  });
  it("records the on value in the evidence of a new add only", () => {
    const fresh = applyOps(
      file([]),
      [
        {
          op: "add",
          title: "t",
          body: "b",
          evidence: "e",
          on: trigs("cmd:git", "path:.claude/x"),
        },
      ],
      ctx(),
    );
    ok(fresh.ok);
    deepStrictEqual(fresh.value.evidence, [
      `add ${fresh.value.addedIds[0]}: e`,
      "on: cmd:git,path:.claude/x/",
    ]);
    const noOn = applyOps(
      file([]),
      [{ op: "add", title: "t", body: "b", evidence: "e" }],
      ctx(),
    );
    ok(noOn.ok);
    strictEqual(noOn.value.evidence.length, 1);
    const dup = applyOps(
      file([withOn(1, "cmd:git commit")]),
      [
        {
          op: "add",
          title: "title 1",
          body: "x",
          evidence: "e",
          on: trigs("session"),
        },
      ],
      ctx(),
    );
    ok(dup.ok);
    ok(!dup.value.evidence.some((line) => line.startsWith("on:")));
  });
  it("drops on for an add that only bumps seen", () => {
    const r = applyOps(
      file([withOn(1, "cmd:git commit")]),
      [
        {
          op: "add",
          title: "title 1",
          body: "x",
          evidence: "e",
          on: trigs("session"),
        },
      ],
      ctx(),
    );
    ok(r.ok);
    strictEqual(extraOn(r.value.file.entries[0]), "cmd:git commit");
    strictEqual(r.value.file.entries[0]?.seen, 4);
  });
  it("rejects path-prefix in common but allows a suffix", () => {
    const common = { ...file([]), key: "common" };
    const add = (on: ValidatedTriggers): OpsResult =>
      applyOps(
        common,
        [{ op: "add", title: "t", body: "b", evidence: "e", on }],
        { ...ctx(), repoKey: null },
      );
    strictEqual(add(trigs("path:mods/x/")).ok, false);
    ok(add(trigs("path:*.test.ts")).ok);
  });
  it("retags with on only, leaving seen and updated alone", () => {
    const r = applyOps(
      file([withOn(1, "cmd:git commit")]),
      [
        {
          op: "update",
          id: entry(1).id,
          evidence: "ev",
          on: trigs("cmd:git push"),
        },
      ],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOn(e), "cmd:git push");
    strictEqual(e?.seen, 3);
    strictEqual(e?.updated, "2026-10-01T00:00:00Z");
    deepStrictEqual(r.value.evidence, [
      `retag ${entry(1).id}: cmd:git commit -> cmd:git push (ev)`,
    ]);
    deepStrictEqual(r.value.updatedIds, [entry(1).id]);
  });
  it("treats whitespace-only text differences as unchanged", () => {
    const r = applyOps(
      file([withOn(1, "cmd:git commit", { body: "body 1" })]),
      [
        {
          op: "update",
          id: entry(1).id,
          body: "  body 1 ",
          evidence: "ev",
          on: trigs("session"),
        },
      ],
      ctx(),
    );
    ok(r.ok);
    strictEqual(r.value.file.entries[0]?.seen, 3);
    strictEqual(extraOn(r.value.file.entries[0]), "session");
  });
  it("update without on and without text change keeps the old behaviour", () => {
    const r = applyOps(
      file([withOn(1, "cmd:git commit")]),
      [{ op: "update", id: entry(1).id, evidence: "ev" }],
      ctx(),
    );
    ok(r.ok);
    strictEqual(r.value.file.entries[0]?.seen, 4);
    strictEqual(extraOn(r.value.file.entries[0]), "cmd:git commit");
  });
  it("drops on when the text changes and on is not passed", () => {
    const r = applyOps(
      file([withOn(1, "cmd:git commit")]),
      [{ op: "update", id: entry(1).id, body: "new body", evidence: "ev" }],
      ctx(),
    );
    ok(r.ok);
    strictEqual(extraOn(r.value.file.entries[0]), undefined);
    strictEqual(r.value.file.entries[0]?.seen, 4);
    deepStrictEqual(r.value.evidence, [
      `update ${entry(1).id}: ev`,
      `untag ${entry(1).id}: cmd:git commit (updated by worker)`,
    ]);
  });
  it("drops an invalid on and reports it as invalid", () => {
    const r = applyOps(
      file([withOn(1, "<script>")]),
      [{ op: "update", id: entry(1).id, body: "new body", evidence: "ev" }],
      ctx(),
    );
    ok(r.ok);
    strictEqual(extraOn(r.value.file.entries[0]), undefined);
    ok(
      r.value.evidence.includes(
        `untag ${entry(1).id}: invalid (updated by worker)`,
      ),
    );
  });
  it("changes text and on together", () => {
    const r = applyOps(
      file([withOn(1, "cmd:git commit")]),
      [
        {
          op: "update",
          id: entry(1).id,
          body: "new body",
          evidence: "ev",
          on: trigs("cmd:git push"),
        },
      ],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(e?.body, "new body");
    strictEqual(extraOn(e), "cmd:git push");
    strictEqual(e?.seen, 4);
  });
  it("leaves a no-on entry alone when text changes without on", () => {
    const r = applyOps(
      file([entry(1)]),
      [{ op: "update", id: entry(1).id, body: "new body", evidence: "ev" }],
      ctx(),
    );
    ok(r.ok);
    deepStrictEqual(r.value.evidence, [`update ${entry(1).id}: ev`]);
  });
});

describe("applyOps provenance (src and why)", () => {
  const SRC = "1a2b3c4d@100-2000";
  const worker = (): OpsContext => ({
    ...ctx(),
    source: { src: SRC, whyFromEvidence: true },
  });
  const trigs = (...values: string[]): ValidatedTriggers => {
    const r = parseTriggers(values);
    ok(r.ok);
    return r.value;
  };
  const extraOf = (e: LearningEntry | undefined, key: string) =>
    e?.extra.find(([k]) => k === key)?.[1];

  it("stamps src and why on a worker add", () => {
    const r = applyOps(
      file([]),
      [{ op: "add", title: "t", body: "b", evidence: "saw it fail" }],
      worker(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "src"), SRC);
    strictEqual(extraOf(e, "why"), "saw it fail");
    strictEqual(e?.updated, "2026-10-15T09:08:07Z");
  });
  it("uses a fixed why and a bare session id for a manual add", () => {
    const r = applyOps(
      file([]),
      [{ op: "add", title: "t", body: "b", evidence: "manual add" }],
      { ...ctx(), source: { src: "1a2b3c4d", why: "from review; a" } },
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "src"), "1a2b3c4d");
    strictEqual(extraOf(e, "why"), "from review、a");
  });
  it("leaves no source when the context has none (inbox) or neither id nor why", () => {
    for (const c of [ctx(), { ...ctx(), source: {} }]) {
      const r = applyOps(
        file([]),
        [{ op: "add", title: "t", body: "b", evidence: "manual add" }],
        c,
      );
      ok(r.ok);
      const e = r.value.file.entries[0];
      strictEqual(extraOf(e, "src"), undefined);
      strictEqual(extraOf(e, "why"), undefined);
    }
  });
  it("keeps src and why when an add only raises seen on an existing heading", () => {
    const existing = entry(1, {
      extra: [
        ["src", "aaaaaaaa@1-2"],
        ["why", "old"],
        ["checked", "2026-10-02T00:00:00Z"],
      ],
    });
    const r = applyOps(
      file([existing]),
      [{ op: "add", title: "title 1", body: "x", evidence: "new ev" }],
      worker(),
    );
    ok(r.ok);
    deepStrictEqual(r.value.file.entries[0]?.extra, existing.extra);
  });
  it("keeps all marks when only on changes", () => {
    const existing = entry(1, {
      extra: [
        ["on", "cmd:git commit"],
        ["src", "aaaaaaaa@1-2"],
        ["why", "old"],
        ["checked", "2026-10-02T00:00:00Z"],
        ["doubt", "2026-10-03T00:00:00Z"],
        ["dup", "L-000000000002"],
      ],
    });
    const r = applyOps(
      file([existing]),
      [
        {
          op: "update",
          id: existing.id,
          evidence: "ev",
          on: trigs("cmd:git push"),
        },
      ],
      worker(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "src"), "aaaaaaaa@1-2");
    strictEqual(extraOf(e, "why"), "old");
    strictEqual(extraOf(e, "checked"), "2026-10-02T00:00:00Z");
    strictEqual(extraOf(e, "doubt"), "2026-10-03T00:00:00Z");
    strictEqual(extraOf(e, "dup"), "L-000000000002");
  });
  it("re-stamps src and why and clears checked, doubt and dup when the text changes", () => {
    const existing = entry(1, {
      extra: [
        ["src", "aaaaaaaa@1-2"],
        ["why", "old"],
        ["checked", "2026-10-02T00:00:00Z"],
        ["doubt", "2026-10-03T00:00:00Z"],
        ["dup", "L-000000000002"],
      ],
    });
    const r = applyOps(
      file([existing]),
      [
        {
          op: "update",
          id: existing.id,
          body: "new body",
          evidence: "now known",
        },
      ],
      worker(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "src"), SRC);
    strictEqual(extraOf(e, "why"), "now known");
    for (const k of ["checked", "doubt", "dup"])
      strictEqual(extraOf(e, k), undefined);
  });
  it("keeps src and why when an update repeats the same text", () => {
    const existing = entry(1, {
      extra: [
        ["src", "aaaaaaaa@1-2"],
        ["why", "old"],
      ],
    });
    const r = applyOps(
      file([existing]),
      [{ op: "update", id: existing.id, body: existing.body, evidence: "ev" }],
      worker(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "src"), "aaaaaaaa@1-2");
    strictEqual(extraOf(e, "why"), "old");
    strictEqual(e?.seen, 2);
  });
});

describe("applyOps review and review-fix", () => {
  const NOW = "2026-10-15T09:08:07Z";
  const extraOf = (e: LearningEntry | undefined, key: string) =>
    e?.extra.find(([k]) => k === key)?.[1];
  const marked = (n: number, extra: Array<[string, string]> = []) =>
    entry(n, {
      seen: 3,
      extra: [
        ["on", "path:home/"],
        ["src", "aaaaaaaa@1-2"],
        ["why", "w"],
        ["checked", "2026-10-01T00:00:00Z"],
        ["doubt", "2026-10-01T00:00:00Z"],
        ["dup", entry(2).id],
        ...extra,
      ],
    });

  it("review ok sets checked and clears doubt and dup, nothing else", () => {
    const before = marked(1);
    const r = applyOps(
      file([before, entry(2)]),
      [
        {
          op: "review",
          id: before.id,
          checked: NOW,
          doubt: null,
          dup: null,
        },
      ],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "checked"), NOW);
    strictEqual(extraOf(e, "doubt"), undefined);
    strictEqual(extraOf(e, "dup"), undefined);
    strictEqual(extraOf(e, "on"), "path:home/");
    strictEqual(extraOf(e, "src"), "aaaaaaaa@1-2");
    strictEqual(e?.body, before.body);
    strictEqual(e?.updated, before.updated);
    strictEqual(e?.seen, 3);
  });
  it("review doubt sets checked and doubt and keeps body, updated and seen", () => {
    const before = entry(1);
    const r = applyOps(
      file([before]),
      [{ op: "review", id: before.id, checked: NOW, doubt: NOW }],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "checked"), NOW);
    strictEqual(extraOf(e, "doubt"), NOW);
    strictEqual(e?.body, before.body);
    strictEqual(e?.updated, before.updated);
    strictEqual(e?.seen, before.seen);
  });
  it("review dup sets checked and dup and leaves doubt as it was", () => {
    const before = marked(1);
    const r = applyOps(
      file([before, entry(2), entry(3)]),
      [
        {
          op: "review",
          id: before.id,
          checked: NOW,
          dup: entry(3).id,
        },
      ],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(extraOf(e, "dup"), entry(3).id);
    strictEqual(extraOf(e, "doubt"), "2026-10-01T00:00:00Z");
    strictEqual(extraOf(e, "checked"), NOW);
  });
  it("rejects a dup whose partner is missing or is the entry itself", () => {
    const f = file([entry(1)]);
    for (const dup of [entry(9).id, entry(1).id]) {
      const r = applyOps(
        f,
        [{ op: "review", id: entry(1).id, checked: NOW, dup }],
        ctx(),
      );
      strictEqual(r.ok, false);
    }
  });
  it("rejects a review of an unknown id and a malformed time", () => {
    strictEqual(
      applyOps(
        file([entry(1)]),
        [{ op: "review", id: entry(9).id, checked: NOW }],
        ctx(),
      ).ok,
      false,
    );
    strictEqual(
      applyOps(
        file([entry(1)]),
        [{ op: "review", id: entry(1).id, checked: "yesterday" }],
        ctx(),
      ).ok,
      false,
    );
  });
  it("review-fix changes the body, keeps on and seen, advances updated and clears marks", () => {
    const before = marked(1);
    const r = applyOps(
      file([before, entry(2)]),
      [
        {
          op: "review-fix",
          id: before.id,
          body: "fixed body",
          evidence: "the transcript shows the opposite",
          src: "bbbbbbbb@5-90",
        },
      ],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(e?.body, "fixed body");
    strictEqual(e?.title, before.title);
    strictEqual(extraOf(e, "on"), "path:home/");
    strictEqual(e?.seen, 3);
    strictEqual(e?.updated, NOW);
    strictEqual(extraOf(e, "checked"), NOW);
    strictEqual(extraOf(e, "doubt"), undefined);
    strictEqual(extraOf(e, "dup"), undefined);
    strictEqual(extraOf(e, "src"), "bbbbbbbb@5-90");
    strictEqual(extraOf(e, "why"), "the transcript shows the opposite");
    deepStrictEqual(r.value.updatedIds, [before.id]);
  });
  it("review-fix with the same body behaves like ok", () => {
    const before = marked(1);
    const r = applyOps(
      file([before, entry(2)]),
      [
        {
          op: "review-fix",
          id: before.id,
          body: before.body,
          evidence: "same",
          src: "bbbbbbbb@5-90",
        },
      ],
      ctx(),
    );
    ok(r.ok);
    const e = r.value.file.entries[0];
    strictEqual(e?.updated, before.updated);
    strictEqual(extraOf(e, "src"), "aaaaaaaa@1-2");
    strictEqual(extraOf(e, "checked"), NOW);
    strictEqual(extraOf(e, "doubt"), undefined);
    strictEqual(extraOf(e, "dup"), undefined);
    deepStrictEqual(r.value.updatedIds, []);
  });
  it("review-fix applies the same body checks as update", () => {
    for (const body of ["has <tag>", "x".repeat(500), ""]) {
      strictEqual(
        applyOps(
          file([entry(1)]),
          [
            {
              op: "review-fix",
              id: entry(1).id,
              body,
              evidence: "e",
              src: "bbbbbbbb@5-90",
            },
          ],
          ctx(),
        ).ok,
        false,
      );
    }
    strictEqual(
      applyOps(
        file([entry(1)]),
        [
          {
            op: "review-fix",
            id: entry(1).id,
            body: "ok",
            evidence: "",
            src: "bbbbbbbb@5-90",
          },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
  it("rejects two ops on the same id", () => {
    const r = applyOps(
      file([entry(1)]),
      [
        { op: "review", id: entry(1).id, checked: NOW },
        { op: "update", id: entry(1).id, body: "x", evidence: "e" },
      ],
      ctx(),
    );
    strictEqual(r.ok, false);
    strictEqual(
      applyOps(
        file([entry(1)]),
        [
          { op: "review", id: entry(1).id, checked: NOW },
          { op: "review", id: entry(1).id, checked: NOW },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
});

describe("applyOps until", () => {
  const NOW = new Date(2026, 10, 12, 10, 0, 0); // ローカル 2026-11-12
  const withNow = (): OpsContext => ({ ...ctx(), now: NOW });
  it("adds an entry with until", () => {
    const r = applyOps(
      file([]),
      [
        {
          op: "add",
          title: "t",
          body: "b",
          evidence: "e",
          until: "2026-11-30",
        },
      ],
      withNow(),
    );
    ok(r.ok);
    deepStrictEqual(r.value.file.entries[0]?.extra, [["until", "2026-11-30"]]);
  });
  it("accepts today as until and rejects past, malformed and non-existent dates", () => {
    const add = (until: string) =>
      applyOps(
        file([]),
        [{ op: "add", title: "t", body: "b", evidence: "e", until }],
        withNow(),
      );
    ok(add("2026-11-12").ok);
    for (const bad of ["2026-11-11", "2026-02-30", "2026-13-40", "", "x"])
      strictEqual(add(bad).ok, false, bad);
  });
  it("rejects add with until when now is not given", () => {
    strictEqual(
      applyOps(
        file([]),
        [
          {
            op: "add",
            title: "t",
            body: "b",
            evidence: "e",
            until: "2026-11-30",
          },
        ],
        ctx(),
      ).ok,
      false,
    );
  });
  it("fails add with until on an existing heading and points to the until command", () => {
    const f = file([entry(1)]);
    const r = applyOps(
      f,
      [
        {
          op: "add",
          title: "title 1",
          body: "x",
          evidence: "e",
          until: "2026-11-30",
        },
      ],
      withNow(),
    );
    strictEqual(r.ok, false);
    ok(!r.ok && r.reason.includes(`until ${entry(1).id}`));
    strictEqual(f.entries[0]?.seen, 1);
  });
  it("sets, replaces (collapsing duplicates) and clears until with set-until", () => {
    const f = file([
      entry(1, {
        extra: [
          ["until", "2026-12-31"],
          ["on", "session"],
          ["until", "2026-01-01"],
        ],
      }),
    ]);
    const set = applyOps(
      f,
      [{ op: "set-until", id: entry(1).id, until: "2026-11-30" }],
      withNow(),
    );
    ok(set.ok);
    deepStrictEqual(set.value.file.entries[0]?.extra, [
      ["on", "session"],
      ["until", "2026-11-30"],
    ]);
    const cleared = applyOps(
      set.value.file,
      [{ op: "set-until", id: entry(1).id, until: null }],
      withNow(),
    );
    ok(cleared.ok);
    deepStrictEqual(cleared.value.file.entries[0]?.extra, [["on", "session"]]);
  });
  it("rejects set-until with a past date and an unknown id", () => {
    strictEqual(
      applyOps(
        file([entry(1)]),
        [{ op: "set-until", id: entry(1).id, until: "2026-11-11" }],
        withNow(),
      ).ok,
      false,
    );
    strictEqual(
      applyOps(
        file([entry(1)]),
        [{ op: "set-until", id: entry(2).id, until: "2026-11-30" }],
        withNow(),
      ).ok,
      false,
    );
  });
  it("keeps until through update, review-fix and a heading-matching add", () => {
    const base = entry(1, { extra: [["until", "2026-11-30"]] });
    const keep = (op: Parameters<typeof applyOps>[1][number]) => {
      const r = applyOps(file([base]), [op], withNow());
      ok(r.ok);
      deepStrictEqual(
        r.value.file.entries[0]?.extra.filter(([k]) => k === "until"),
        [["until", "2026-11-30"]],
      );
    };
    keep({ op: "update", id: base.id, body: "new body", evidence: "e" });
    keep({ op: "update", id: base.id, title: "new title", evidence: "e" });
    keep({
      op: "review-fix",
      id: base.id,
      body: "fixed",
      evidence: "e",
      src: "abcdef01",
    });
    keep({ op: "add", title: "title 1", body: "x", evidence: "e" });
  });
});

describe("checkUntilChange (who may change an until)", () => {
  const NOW = new Date(2026, 10, 12, 10, 0, 0);
  const call = (
    actor: "human" | "agent",
    fileKey: string,
    current: string | null,
    next: string | null,
  ) =>
    checkUntilChange({
      actor,
      fileKey,
      current:
        current === null ? { kind: "none" } : { kind: "valid", date: current },
      next,
      now: NOW,
    });
  it("lets an agent add an until to a repo entry or shorten one", () => {
    ok(call("agent", KEY, null, "2026-11-30").ok);
    ok(call("agent", KEY, "2026-11-30", "2026-11-20").ok);
  });
  it("makes removing, extending and any change on common human-only", () => {
    for (const r of [
      call("agent", KEY, "2026-11-30", null),
      call("agent", KEY, "2026-11-20", "2026-11-30"),
      call("agent", "common", null, "2026-11-30"),
      call("agent", "common", "2026-11-30", "2026-11-20"),
    ])
      deepStrictEqual(r, { ok: false, reason: "human-only" });
  });
  it("keeps an agent from reviving an invalid until", () => {
    const r = checkUntilChange({
      actor: "agent",
      fileKey: KEY,
      current: { kind: "invalid" },
      next: "2026-11-30",
      now: NOW,
    });
    deepStrictEqual(r, { ok: false, reason: "human-only" });
  });
  it("lets a human do all of it, but never a past date", () => {
    ok(call("human", "common", null, "2026-11-30").ok);
    ok(call("human", KEY, "2026-11-20", "2026-12-31").ok);
    ok(call("human", KEY, "2026-11-20", null).ok);
    deepStrictEqual(call("human", KEY, null, "2026-11-11"), {
      ok: false,
      reason: "past",
    });
    deepStrictEqual(call("human", KEY, null, "2026-02-30"), {
      ok: false,
      reason: "invalid",
    });
  });
});
