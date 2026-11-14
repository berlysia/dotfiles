#!/usr/bin/env node --test

import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkerVersion } from "../../../../dot_local/share/japanese-check/receipts.ts";
import {
  compileEntries,
  findHits,
  parseWordList,
  selectEntries,
  validateWordList,
  WORD_LIST_SCHEMA,
  type WordEntry,
} from "../../../../dot_local/share/japanese-check/words.ts";

const CHECK_DIR = join(
  import.meta.dirname,
  "../../../../dot_local/share/japanese-check",
);
const WORDS_JSON = readFileSync(join(CHECK_DIR, "data/words.json"), "utf-8");

interface Raw {
  [key: string]: unknown;
}

// The tier follows the action unless an override names it, so an entry made
// for another field's test stays a valid (action, tier) pair.
function base(overrides: Raw = {}): Raw {
  const action = overrides.action ?? "fix";
  return {
    tier: action === "review" ? "candidate" : "warn",
    word: "w",
    kind: "named-translationese",
    action: "fix",
    match: "regex",
    origin: "o",
    pattern: "あい",
    english: "e",
    fix: "f",
    examples: ["あいう"],
    nonExamples: ["う"],
    ...overrides,
  };
}

function list(entries: unknown[]): string {
  return JSON.stringify({ schema: WORD_LIST_SCHEMA, entries });
}

function loadAll(entries: unknown[]) {
  const parsed = parseWordList(list(entries));
  ok(parsed.ok, JSON.stringify(parsed));
  const compiled = compileEntries(parsed.entries);
  return {
    parseNotices: parsed.notices,
    compiled: compiled.compiled,
    notices: [...parsed.notices, ...compiled.notices],
  };
}

function skipped(entry: unknown): string | null {
  const { notices, compiled } = loadAll([entry]);
  if (notices.length === 0) return null;
  strictEqual(notices.length, 1);
  strictEqual(compiled.length, 0);
  return notices[0] ?? null;
}

function passes(entry: unknown): boolean {
  return skipped(entry) === null;
}

describe("data/words.json", () => {
  const parsed = parseWordList(WORDS_JSON);

  // The named translationese entries are the ones the hook also reads; the
  // review entries are covered by japanese-check-word-migration.test.ts.
  const named = () => {
    ok(parsed.ok);
    return selectEntries(parsed.entries, {
      kind: "named-translationese",
      action: "fix",
      match: "regex",
    });
  };

  it("loads all 35 named entries and every review entry without notices", () => {
    ok(parsed.ok);
    strictEqual(named().length, 35);
    deepStrictEqual(parsed.notices, []);
    const compiled = compileEntries(parsed.entries);
    deepStrictEqual(compiled.notices, []);
    strictEqual(
      compiled.compiled.length,
      parsed.entries.filter((e) => e.match === "regex").length,
    );
  });

  it("each example hits its own entry and no nonExample hits (allow included)", () => {
    const entries = named();
    const { compiled } = compileEntries(entries);
    for (const [i, entry] of entries.entries()) {
      const one = compiled[i];
      ok(one);
      for (const example of entry.examples) {
        ok(findHits(example, [one]).total > 0, `${entry.word}: ${example}`);
      }
      for (const text of entry.nonExamples) {
        strictEqual(
          findHits(text, compiled).total,
          0,
          `${entry.word}: ${text}`,
        );
      }
    }
  });

  it("no example, nonExample or fix hits another entry", () => {
    const entries = named();
    const { compiled } = compileEntries(entries);
    strictEqual(compiled.length, entries.length);
    for (const [i, e] of entries.entries()) {
      const fields = {
        examples: e.examples,
        nonExamples: e.nonExamples,
        fix: [e.fix],
      };
      for (const [field, texts] of Object.entries(fields)) {
        for (const text of texts) {
          for (const [j, o] of compiled.entries()) {
            if (j === i) continue;
            strictEqual(
              findHits(text, [o]).total,
              0,
              `${e.word}.${field}: 「${text}」 hits ${o.word}`,
            );
          }
        }
      }
    }
  });
});

const OFF_WORDS = [
  "動作の動詞（拾う・通る・足す）",
  "走る",
  "経路",
  "検査",
  "照合",
];

describe("data/words.json tiers", () => {
  const parsed = parseWordList(WORDS_JSON);

  it("is schema 3 and reads 161 entries without notices: warn 35, candidate 121, off 5", () => {
    strictEqual(JSON.parse(WORDS_JSON).schema, 3);
    strictEqual(WORD_LIST_SCHEMA, 3);
    ok(parsed.ok, JSON.stringify(parsed));
    deepStrictEqual(parsed.notices, []);
    strictEqual(parsed.entries.length, 161);
    const count = (tier: "warn" | "candidate" | "off") =>
      selectEntries(parsed.entries, { tier }).length;
    strictEqual(count("warn"), 35);
    strictEqual(count("candidate"), 121);
    strictEqual(count("off"), 5);
  });

  it("selects exactly the five off entries by tier", () => {
    ok(parsed.ok);
    deepStrictEqual(
      selectEntries(parsed.entries, { tier: "off" })
        .map((e) => e.word)
        .sort(),
      [...OFF_WORDS].sort(),
    );
  });

  it("splits the action verbs into an off half and a candidate half", () => {
    ok(parsed.ok);
    const byWord = new Map(parsed.entries.map((e) => [e.word, e]));
    const off = byWord.get("動作の動詞（拾う・通る・足す）");
    const kept = byWord.get("動作の動詞（引く・効く・響く）");
    strictEqual(off?.tier, "off");
    deepStrictEqual(off?.lemmas, ["拾う", "通る", "足す"]);
    strictEqual(kept?.tier, "candidate");
    deepStrictEqual(kept?.lemmas, ["引く", "効く", "響く"]);
    strictEqual(
      byWord.get("場所の名詞（入口・入り口・受け口・口）")?.tier,
      "candidate",
    );
  });

  const named = () => {
    ok(parsed.ok);
    return compileEntries(selectEntries(parsed.entries, { action: "fix" }))
      .compiled;
  };
  const fixWords = (text: string) =>
    findHits(text, named()).hits.map((hit) => hit.word);

  it("does not read 検査を失敗させる as losing the check", () => {
    deepStrictEqual(fixWords("master の検査を失敗させる可能性がある"), []);
    deepStrictEqual(fixWords("検査を失った"), ["失う（固定・照合を）"]);
  });

  it("does not read 組ごとに数える as counting as", () => {
    deepStrictEqual(fixWords("subagent の組ごとに数える"), []);
    deepStrictEqual(fixWords("障害として数える"), ["数える（として扱う）"]);
  });
});

describe("tier validation", () => {
  const review = (overrides: Raw = {}) =>
    base({ kind: "slop", action: "review", word: "r", ...overrides });

  it("rejects the whole list when one entry has no tier, naming its position", () => {
    const { tier: _, ...noTier } = base({ word: "b" });
    const result = validateWordList({
      schema: WORD_LIST_SCHEMA,
      entries: [base({ word: "a" }), noTier, base({ word: "c" })],
    });
    strictEqual(result.ok, false);
    ok(!result.ok && result.reason.includes("項目 2"), JSON.stringify(result));
    ok(!result.ok && result.reason.includes("tier"), JSON.stringify(result));
    ok(!("entries" in result));
  });

  it("still only skips an entry with a broken pattern when every tier is valid", () => {
    const result = parseWordList(
      list([base({ word: "a" }), base({ word: "b", pattern: "(" })]),
    );
    ok(result.ok);
    const compiled = compileEntries(result.entries);
    strictEqual(compiled.compiled.length, 1);
    strictEqual(compiled.notices.length, 1);
    ok(compiled.notices[0]?.includes("項目 2"));
  });

  it("rejects a schema 2 list for its schema", () => {
    const result = validateWordList({ schema: 2, entries: [base()] });
    strictEqual(result.ok, false);
    ok(!result.ok && result.reason.includes("schema"));
  });

  it("rejects a tier that is not one of the three", () => {
    for (const tier of [42, "warning"]) {
      const result = validateWordList({
        schema: WORD_LIST_SCHEMA,
        entries: [base({ tier })],
      });
      strictEqual(result.ok, false, String(tier));
      ok(!result.ok && result.reason.includes("tier"));
    }
  });

  it("rejects fix with candidate and review with warn", () => {
    for (const entry of [
      base({ tier: "candidate" }),
      review({ tier: "warn" }),
    ]) {
      const result = validateWordList({
        schema: WORD_LIST_SCHEMA,
        entries: [entry],
      });
      strictEqual(result.ok, false, JSON.stringify(entry));
      ok(!result.ok && result.reason.includes("項目 1"));
    }
  });

  it("accepts the four allowed (action, tier) pairs", () => {
    const result = validateWordList({
      schema: WORD_LIST_SCHEMA,
      entries: [
        base({ word: "a", tier: "warn" }),
        base({ word: "b", tier: "off" }),
        review({ word: "c", tier: "candidate" }),
        review({ word: "d", tier: "off" }),
      ],
    });
    ok(result.ok, JSON.stringify(result));
    deepStrictEqual(result.notices, []);
    deepStrictEqual(
      result.entries.map((e) => e.tier),
      ["warn", "off", "candidate", "off"],
    );
  });
});

describe("boundaries", () => {
  it("pattern and allow: 100 chars pass, 101 are skipped", () => {
    const p100 = "あ".repeat(100);
    ok(passes(base({ pattern: p100 })));
    ok(!passes(base({ pattern: "あ".repeat(101) })));
    ok(passes(base({ allow: [p100] })));
    ok(!passes(base({ allow: ["あ".repeat(101)] })));
  });

  it("text fields: 200 chars pass, 201 are skipped", () => {
    const t200 = "あ".repeat(200);
    const t201 = "あ".repeat(201);
    for (const field of ["word", "origin", "english", "fix"]) {
      ok(passes(base({ [field]: t200 })), field);
      ok(!passes(base({ [field]: t201 })), field);
    }
    ok(passes(base({ examples: [t200] })));
    ok(!passes(base({ examples: [t201] })));
    // 200 code points that are 400 code units still pass
    ok(passes(base({ fix: "𠮷".repeat(200) })));
  });

  it("allow / examples / nonExamples: 10 pass, 11 are skipped", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `い${i}`);
    const eleven = [...ten, "い10"];
    ok(passes(base({ allow: ten })));
    ok(!passes(base({ allow: eleven })));
    ok(passes(base({ examples: ten })));
    ok(!passes(base({ examples: eleven })));
    ok(passes(base({ nonExamples: ten })));
    ok(!passes(base({ nonExamples: eleven })));
  });

  it("lemmas: 20 pass, 21 and 0 are skipped", () => {
    const lemma = (lemmas: string[]) =>
      base({
        kind: "calque",
        action: "review",
        match: "lemma",
        pattern: undefined,
        lemmas,
        pos: "verb",
      });
    const n = (k: number) => Array.from({ length: k }, (_, i) => `語${i}`);
    ok(passes(lemma(n(20))));
    ok(!passes(lemma(n(21))));
    ok(!passes(lemma([])));
  });

  it("entries: 500 pass, 501 make the whole list unusable", () => {
    const entry = (i: number) => base({ word: `w${i}`, pattern: `あ${i}い` });
    const ok500 = parseWordList(
      list(Array.from({ length: 500 }, (_, i) => entry(i))),
    );
    ok(ok500.ok);
    strictEqual(ok500.entries.length, 500);
    const over = parseWordList(
      list(Array.from({ length: 501 }, (_, i) => entry(i))),
    );
    strictEqual(over.ok, false);
  });

  it("regex total: 2,000 pass, 2,001 make the whole list unusable", () => {
    // 500 entries x (1 pattern + 3 allow) = 2,000
    const entry = (i: number, allows: number) =>
      base({
        word: `w${i}`,
        pattern: `あ${i}`,
        allow: Array.from({ length: allows }, (_, k) => `い${k}`),
      });
    const exact = parseWordList(
      list(Array.from({ length: 500 }, (_, i) => entry(i, 3))),
    );
    ok(exact.ok);
    const entries = Array.from({ length: 500 }, (_, i) => entry(i, 3));
    entries[0] = entry(0, 4);
    strictEqual(parseWordList(list(entries)).ok, false);
  });

  it("256 KB: exactly passes, one byte more is unusable", () => {
    const shell = list([base({ fix: "" })]);
    const empty = Buffer.byteLength(
      JSON.stringify({ schema: WORD_LIST_SCHEMA, entries: [] }),
    );
    // pad with whitespace inside the JSON to hit the byte count exactly
    const pad = (bytes: number) =>
      JSON.stringify({ schema: WORD_LIST_SCHEMA, entries: [] }) +
      " ".repeat(bytes - empty);
    strictEqual(Buffer.byteLength(pad(256 * 1024)), 256 * 1024);
    ok(parseWordList(pad(256 * 1024)).ok);
    strictEqual(parseWordList(pad(256 * 1024 + 1)).ok, false);
    void shell;
  });
});

describe("entry shape", () => {
  it("skips each broken entry with a matching reason", () => {
    const cases: [string, Raw, RegExp][] = [
      ["slop+fix", base({ kind: "slop", action: "fix" }), /fix/],
      [
        "nt+review",
        base({ action: "review" }),
        /named-translationese は action: fix/,
      ],
      [
        "nt+lemma",
        base({ match: "lemma", lemmas: ["あ"], pos: "noun" }),
        /match: regex/,
      ],
      [
        "lemma+allow",
        base({
          kind: "slop",
          action: "review",
          match: "lemma",
          lemmas: ["あ"],
          pos: "noun",
          allow: ["あ"],
        }),
        /allow/,
      ],
      ["no pattern", base({ pattern: undefined }), /pattern/],
      ["no english", base({ english: undefined }), /english/],
      ["empty english", base({ english: "" }), /english/],
      ["no nonExamples", base({ nonExamples: undefined }), /nonExamples/],
      ["newline in fix", base({ fix: "a\nb" }), /fix/],
      ["RLO in word", base({ word: "a‮b" }), /word/],
      ["https url", base({ fix: "https://x" }), /URL/],
      ["HTTPS url", base({ fix: "HTTPS://x" }), /URL/],
      ["ftp url", base({ fix: "ftp://x" }), /URL/],
      ["www", base({ fix: "www.x" }), /URL/],
      ["mailto", base({ fix: "mailto:a" }), /URL/],
      ["file", base({ fix: "file:/x" }), /URL/],
      ["scheme-relative", base({ fix: "//host/p" }), /URL/],
      ["fullwidth url", base({ fix: "ｈｔｔｐｓ：／／x" }), /URL/],
      ["chapter RLO", base({ chapter: "a‮b" }), /chapter/],
      ["unknown kind", base({ kind: "zzz" }), /kind/],
      ["unknown action", base({ action: "zzz" }), /action/],
      ["allow string", base({ allow: "x" }), /allow/],
      ["examples not strings", base({ examples: [1] }), /examples/],
      ["pattern number", base({ pattern: 5 }), /pattern/],
    ];
    for (const [name, entry, reason] of cases) {
      const notice = skipped(entry);
      ok(notice?.startsWith("項目 1 を飛ばした: "), `${name}: ${notice}`);
      ok(reason.test(notice ?? ""), `${name}: ${notice}`);
    }
    for (const value of [null, [], 5]) {
      ok(!passes(value), String(value));
    }
  });

  it("lemma entries: lemmas element with newline is skipped", () => {
    ok(
      !passes(
        base({
          kind: "calque",
          action: "review",
          match: "lemma",
          pattern: undefined,
          lemmas: ["a\nb"],
          pos: "verb",
        }),
      ),
    );
  });

  it("english is optional for kinds other than named-translationese and calque", () => {
    ok(passes(base({ kind: "slop", action: "review", english: undefined })));
    ok(
      !passes(
        base({
          kind: "calque",
          action: "review",
          english: undefined,
        }),
      ),
    );
  });

  it("allows an ASCII colon in a Japanese explanation", () => {
    ok(passes(base({ fix: "例: 型の道具" })));
  });

  it("keeps good entries and reports one notice for a skipped one", () => {
    const { compiled, notices } = loadAll([
      base({ kind: "zzz" }),
      base({ word: "good" }),
    ]);
    strictEqual(compiled.length, 1);
    strictEqual(compiled[0]?.index, 2);
    strictEqual(notices.length, 1);
    ok(notices[0]?.startsWith("項目 1 を飛ばした: "));
  });
});

describe("nominal and reason fields", () => {
  const verb = (overrides: Raw = {}) =>
    base({
      kind: "metaphor-verb",
      action: "review",
      match: "lemma",
      pattern: undefined,
      english: undefined,
      lemmas: ["見落とす"],
      pos: "verb",
      ...overrides,
    });
  const regex = (overrides: Raw = {}) =>
    base({
      kind: "metaphor-verb",
      action: "review",
      english: undefined,
      ...overrides,
    });

  it("accepts nominal: true on a verb lemma entry", () => {
    ok(passes(verb({ nominal: true })));
    ok(passes(verb()));
  });

  it("skips nominal on a noun entry, on a regex entry, and any value but true", () => {
    for (const [name, entry] of [
      ["noun", verb({ pos: "noun", nominal: true })],
      ["adjective", verb({ pos: "adjective", nominal: true })],
      ["regex", regex({ nominal: true })],
      ["false", verb({ nominal: false })],
      ["string", verb({ nominal: "true" })],
      ["null", verb({ nominal: null })],
    ] as const) {
      const notice = skipped(entry);
      ok(notice?.startsWith("項目 1 を飛ばした: "), name);
      ok(/nominal/.test(notice ?? ""), `${name}: ${notice}`);
    }
  });

  it("rejects the list when nominal entries carry more than 20 lemmas in all", () => {
    const lemmas = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => `語${from + i}`);
    const make = (total: number) =>
      validateWordList({
        schema: WORD_LIST_SCHEMA,
        entries: [
          verb({ nominal: true, lemmas: lemmas(0, 10) }),
          verb({ nominal: true, lemmas: lemmas(10, total - 10) }),
        ],
      });
    ok(make(20).ok);
    const over = make(21);
    ok(!over.ok);
    ok(/nominal/.test(over.ok ? "" : over.reason));
  });

  it("does not count the lemmas of entries without nominal", () => {
    ok(
      validateWordList({
        schema: WORD_LIST_SCHEMA,
        entries: [
          verb({
            nominal: true,
            lemmas: Array.from({ length: 20 }, (_, i) => `a${i}`),
          }),
          verb({ lemmas: ["見落とす", "落とす"] }),
        ],
      }).ok,
    );
  });

  it("accepts reason on a regex entry only, through checkText", () => {
    ok(passes(regex({ reason: "動詞の名詞の形を拾う" })));
    for (const reason of ["", "https://x", "a\nb", 5]) {
      const notice = skipped(regex({ reason }));
      ok(/reason/.test(notice ?? ""), String(reason));
    }
    ok(/reason/.test(skipped(verb({ reason: "理由" })) ?? ""));
  });
});

describe("regex constraints", () => {
  const reject = [
    "(a+)+b",
    "a*a*a*b",
    "(a|a)+b",
    "a?a?b",
    "a+?b",
    "a{1,}b",
    "a{1,11}b",
    ".*x",
    "[^x]*y",
    "\\S*y",
    "x(?=y)",
    "(?<!x)y",
    "(?<n>a)b",
    "(a)\\1",
    "x?",
    "\\bx",
    "^x",
    "x$",
    "a|",
    "|a",
    "(?:)",
    "(",
    "\\p{L}x",
    "\\P{L}x",
    "[\\p{L}]x",
    "\\u{41}",
    "a{2,1}b",
    "a{0}b",
    "a{11}b",
    "(?:x*)*",
    "(ab){2,}",
  ];
  const accept = [
    "a+b",
    "a{1,10}b",
    "a\\+b",
    "[+*]x",
    "仕掛け(る|て|た|ら)",
    "[一-龠々]核",
    "x{abc}",
    "\\\\px",
  ];

  it("skips the dangerous or misleading shapes", () => {
    for (const pattern of reject) {
      ok(!passes(base({ pattern })), pattern);
      // the same source is rejected as an allow too
      ok(!passes(base({ allow: [pattern] })), `allow ${pattern}`);
    }
  });

  it("names the quantifier as the reason for quantified groups", () => {
    for (const pattern of ["(a|aa)+", "(a+)+", "(?:x*)*", "(ab){2,}"]) {
      ok(skipped(base({ pattern }))?.includes("量指定"), pattern);
    }
  });

  it("accepts ordinary shapes", () => {
    for (const pattern of accept) ok(passes(base({ pattern })), pattern);
  });
});

describe("unusable lists", () => {
  it("does not throw and gives a reason", () => {
    for (const text of [
      '{"schema": 1, "entries": []}',
      "[]",
      "{ broken",
      '{"schema": 2, "entries": {}}',
      "null",
    ]) {
      const r = parseWordList(text);
      strictEqual(r.ok, false, text);
    }
    const deep = `${"[".repeat(10_000)}${"]".repeat(10_000)}`;
    strictEqual(parseWordList(deep).ok, false);
    strictEqual(
      validateWordList({ schema: WORD_LIST_SCHEMA, entries: [] }).ok,
      true,
    );
  });
});

describe("selectEntries", () => {
  it("keeps only the entries that match all three conditions", () => {
    const parsed = parseWordList(
      list([
        base(),
        base({ kind: "slop", action: "review", word: "s" }),
        base({
          kind: "slop",
          action: "review",
          match: "lemma",
          pattern: undefined,
          lemmas: ["あ"],
          pos: "noun",
          word: "l",
        }),
      ]),
    );
    ok(parsed.ok);
    const picked: WordEntry[] = selectEntries(parsed.entries, {
      kind: "named-translationese",
      action: "fix",
      match: "regex",
    });
    strictEqual(picked.length, 1);
    strictEqual(picked[0]?.word, "w");
  });
});

describe("module hygiene", () => {
  it("imports only node: modules and has no dynamic import or require", () => {
    const source = readFileSync(join(CHECK_DIR, "words.ts"), "utf-8");
    for (const m of source.matchAll(
      /(?:^|\n)\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']/g,
    )) {
      ok(m[1]?.startsWith("node:"), m[1]);
    }
    ok(!source.includes("import("));
    ok(!source.includes("require("));
  });
});

describe("findHits", () => {
  const { compiled } = loadAll([
    base({ word: "道具立て", pattern: "道具立て" }),
  ]);

  it("skips code fences and inline code, needs a Japanese line", () => {
    strictEqual(findHits("```\n道具立て\n```\n", compiled).total, 0);
    strictEqual(findHits("`道具立て`を使う", compiled).total, 0);
    strictEqual(findHits("道具立てを使う", compiled).total, 1);
  });

  it("reports truncation reasons", () => {
    const longLine = `あ${"x".repeat(2000)}`;
    ok(findHits(longLine, compiled).truncated.includes("line-chars"));
    const dense = loadAll([base({ pattern: "あ" })]).compiled;
    ok(findHits("あ".repeat(1001), dense).truncated.includes("line-hits"));
    strictEqual(findHits("あ".repeat(1000), dense).truncated.length, 0);
    ok(
      findHits(`${"あ\n".repeat(140_000)}`, compiled).truncated.includes(
        "scan-size",
      ),
    );
  });

  it("returns nothing and says so when the deadline already passed", () => {
    const past = -1; // performance.now() is never negative
    for (let i = 0; i < 3; i++) {
      const r = findHits("道具立てを使う", compiled, past);
      strictEqual(r.hits.length, 0);
      ok(r.truncated.includes("time-budget"));
    }
  });

  it("finds overlapping allow matches so 核核核 is excused", () => {
    const { compiled: kaku } = loadAll([
      base({
        word: "核",
        pattern: "核",
        allow: ["[一-龠々]核", "核[一-龠々]"],
      }),
    ]);
    strictEqual(findHits("核核核", kaku).total, 0);
    strictEqual(findHits("設計の核を決める", kaku).total, 1);
    strictEqual(findHits("核心に触れる", kaku).total, 0);
  });
});

describe("sentence conditions", () => {
  it("validates the fields and keeps other entries", () => {
    const lemma = base({
      kind: "slop",
      action: "review",
      match: "lemma",
      lemmas: ["語"],
      pos: "noun",
    });
    const invalid: [Raw, string][] = [
      [base({ ...lemma, sentenceRequires: ["検査"] }), "sentenceRequires"],
      [base({ ...lemma, sentenceExcludes: ["検査"] }), "sentenceExcludes"],
      [base({ ...lemma, sentenceEnd: true }), "sentenceEnd"],
      [base({ sentenceRequires: [] }), "sentenceRequires"],
      [base({ sentenceRequires: Array(11).fill("検査") }), "sentenceRequires"],
      [base({ sentenceRequires: "検査" }), "sentenceRequires"],
      [base({ sentenceExcludes: ["(?<=a)b"] }), "sentenceExcludes"],
      [base({ sentenceExcludes: ["a$"] }), "sentenceExcludes"],
      [base({ sentenceRequires: ["("] }), "sentenceRequires"],
      [base({ sentenceRequires: [""] }), "sentenceRequires"],
      [base({ sentenceEnd: false }), "sentenceEnd"],
      [base({ sentenceEnd: "true" }), "sentenceEnd"],
    ];
    for (const [entry, field] of invalid) {
      const result = loadAll([entry, base()]);
      strictEqual(result.compiled.length, 1, field);
      strictEqual(result.compiled[0]?.index, 2);
      ok(
        result.notices.some((n) => n.includes("項目 1") && n.includes(field)),
        field,
      );
    }
    ok(passes(base({ sentenceRequires: Array(10).fill("検査") })));
    ok(passes(base({ sentenceRequires: ["検査"], action: "fix" })));
    ok(passes(base({ sentenceStart: true })));
  });

  it("counts sentence regexes toward the list limit", () => {
    const entries = Array.from({ length: 500 }, () =>
      base({ sentenceRequires: ["検査", "確認", "参照"] }),
    );
    ok(validateWordList({ schema: WORD_LIST_SCHEMA, entries }).ok);
    entries[0] = base({
      sentenceRequires: ["検査", "確認", "参照"],
      sentenceExcludes: ["出版"],
    });
    strictEqual(
      validateWordList({ schema: WORD_LIST_SCHEMA, entries }).ok,
      false,
    );
  });

  it("preserves old checker hashes and hashes sentence fields", () => {
    const hash = (entry: Raw) =>
      checkerVersion({
        dir: "/fixture",
        runtimeDir: "/fixture-runtime",
        deps: [],
        read: (path) => ({
          ok: true,
          bytes: Buffer.from(
            path.endsWith("/data/words.json") ? list([entry]) : "fixture",
          ),
        }),
      }).hash;
    strictEqual(
      hash(base()),
      "b1240fb645cf7703b61efac80bfe057b70db740307bb6e6ece36c3577f660521",
    );
    ok(
      hash(base({ sentenceRequires: ["検査"] })) !==
        hash(base({ sentenceRequires: ["確認"] })),
    );
    // The tier decides where a hit is reported, so it is part of the hash.
    ok(hash(base({ tier: "warn" })) !== hash(base({ tier: "off" })));
  });

  it("matches each hit within its own line and sentence", () => {
    const compiled = loadAll([
      base({ pattern: "印", sentenceRequires: ["検査"] }),
    ]).compiled;
    for (const [text, count] of [
      ["検査の印を付ける。", 1],
      ["地図に印を付ける。", 0],
      ["検査を終えた。地図に印を付ける。", 0],
      ["地図に印を付ける。検査の印を消す。", 1],
      ["| 検査 | 印を付ける |", 0],
      ["検査の印と印を比べる。", 2],
      ["検査をした\n印を付ける。", 0],
    ] as const)
      strictEqual(findHits(text, compiled).total, count, text);
    strictEqual(
      findHits("地図に印を付ける。検査の印を消す。", compiled).hits[0]?.start,
      12,
    );
    strictEqual(findHits("検査の印を付ける。", compiled).total, 1);
    strictEqual(findHits("検査の印を付ける。", compiled).total, 1);
    ok(
      findHits("検査の印を付ける。", compiled, -1).truncated.includes(
        "time-budget",
      ),
    );
  });

  it("applies exclusions, endings and allows", () => {
    const excluded = loadAll([
      base({
        pattern: "印",
        sentenceRequires: ["検査"],
        sentenceExcludes: ["出版"],
      }),
    ]).compiled;
    strictEqual(findHits("検査の印を出版する。", excluded).total, 0);
    strictEqual(findHits("出版した。検査の印を付ける。", excluded).total, 1);
    const end = loadAll([
      base({ pattern: "なんよ", sentenceEnd: true }),
    ]).compiled;
    for (const [text, count] of [
      ["設定の問題なんよ。", 1],
      ["設定の問題なんよ", 1],
      ["（設定の問題なんよ。）", 1],
      ["設定の問題なんよと言った。", 0],
      ["問題なんよ。次へ進む。", 1],
    ] as const)
      strictEqual(findHits(text, end).total, count, text);
    const allow = loadAll([
      base({ pattern: "印", allow: ["検査の印"], sentenceRequires: ["検査"] }),
    ]).compiled;
    strictEqual(findHits("検査の印を付ける。", allow).total, 0);
    const fixed = loadAll([
      base({ pattern: "印", sentenceRequires: ["検査"] }),
    ]).compiled;
    const plain = loadAll([base({ pattern: "印" })]).compiled;
    strictEqual(
      findHits("検査の印を付ける。", fixed).hits[0]?.fix,
      findHits("検査の印を付ける。", plain).hits[0]?.fix,
    );
  });
});
