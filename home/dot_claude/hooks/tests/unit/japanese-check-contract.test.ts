// The word contract between the checks and an analyzer adapter: what
// makeTokenizer guarantees, what a check can learn from a token, and the
// structural rules that keep analyzer-specific names out of the checks.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  calques,
  check,
  facts,
  terms,
} from "../../../../dot_local/share/japanese-check/analyze.ts";
import {
  AnalyzerOutputError,
  isAdjective,
  isAdjectivalNoun,
  isAuxiliary,
  isConjunctiveParticle,
  isNoun,
  isParticle,
  isProperNoun,
  isSuffix,
  isSymbol,
  isVerb,
  lemmaClass,
  makeTokenizer,
  renyokei,
  validateTokens,
} from "../../../../dot_local/share/japanese-check/contract.ts";
import type {
  AnalyzedToken,
  ConjugationKind,
} from "../../../../dot_local/share/japanese-check/contract.ts";
import { CHECKER_VERSION_FILES } from "../../../../dot_local/share/japanese-check/receipts.ts";
import { proseLines } from "../../../../dot_local/share/japanese-check/markdown.ts";
import {
  validateWordList,
  WORD_LIST_SCHEMA,
} from "../../../../dot_local/share/japanese-check/words.ts";
import { rawEntry, reviewFrom } from "../support/japanese-check-words.ts";

const tok = (
  surface: string,
  start: number,
  pos: AnalyzedToken["pos"] = "noun",
  lemma = surface,
  extra: Partial<AnalyzedToken> = {},
): AnalyzedToken => ({
  surface,
  start,
  end: start + surface.length,
  lemma,
  pos,
  ...extra,
});

const only = (text: string, analyzed: AnalyzedToken[]) =>
  makeTokenizer(() => analyzed)(text);

describe("makeTokenizer", () => {
  it("keeps UTF-16 positions for a surrogate pair", () => {
    const text = "𠮷野家の見落とし";
    const tokens = only(text, [
      tok("𠮷野家", 0),
      tok("の", 4, "particle"),
      tok("見落とし", 5),
    ]);
    for (const token of tokens)
      assert.equal(text.slice(token.start, token.end), token.surface);
  });

  it("rejects positions counted in UTF-8 bytes", () => {
    const text = "𠮷野家の見落とし";
    assert.throws(
      () =>
        only(text, [
          { surface: "𠮷野家", start: 0, end: 6, lemma: "x", pos: "noun" },
          { surface: "の", start: 6, end: 7, lemma: "の", pos: "particle" },
          tok("見落とし", 7),
        ]),
      AnalyzerOutputError,
    );
  });

  it("accepts original positions for half-width, emoji, wide and combining text", () => {
    for (const [text, parts] of [
      ["ｶﾞ", ["ｶﾞ"]],
      ["😀︎", ["😀", "︎"]],
      ["ＡＢＣ", ["ＡＢＣ"]],
      ["が", ["か", "゙"]],
    ] as const) {
      let start = 0;
      const analyzed = parts.map((part) => {
        const item = tok(part, start);
        start += part.length;
        return item;
      });
      for (const token of only(text, analyzed))
        assert.equal(text.slice(token.start, token.end), token.surface);
    }
  });

  it("accepts adjacent tokens", () => {
    assert.equal(only("あいう", [tok("あい", 0), tok("う", 2)]).length, 2);
  });

  it("rejects overlap, negative start, end past the text, empty and mismatching tokens with fixed text", () => {
    const text = "あいう";
    const bad: AnalyzedToken[][] = [
      [tok("あい", 0), { ...tok("いう", 1) }],
      [{ surface: "あ", start: -1, end: 0, lemma: "あ", pos: "noun" }],
      [{ surface: "あいうえ", start: 0, end: 4, lemma: "x", pos: "noun" }],
      [{ surface: "", start: 1, end: 1, lemma: "x", pos: "noun" }],
      [{ surface: "ぬ", start: 0, end: 1, lemma: "x", pos: "noun" }],
    ];
    for (const analyzed of bad) {
      assert.throws(
        () => validateTokens(text, analyzed),
        (error: unknown) => {
          assert.ok(error instanceof AnalyzerOutputError);
          for (const ch of ["あ", "い", "う", "ぬ"])
            assert.ok(!error.message.includes(ch));
          return true;
        },
      );
    }
  });

  it("calls the analysis once per text", () => {
    let calls = 0;
    const tokenize = makeTokenizer(() => {
      calls++;
      return [tok("あ", 0)];
    });
    const first = tokenize("あ");
    assert.equal(tokenize("あ"), first);
    assert.equal(calls, 1);
  });
});

describe("part-of-speech predicates", () => {
  const one = (pos: AnalyzedToken["pos"], extra: Partial<AnalyzedToken> = {}) =>
    only("拾う", [tok("拾う", 0, pos, "拾う", extra)])[0]!;

  it("treats a proper noun as a noun and a proper noun", () => {
    const token = one("properNoun");
    assert.ok(isNoun(token));
    assert.ok(isProperNoun(token));
    assert.equal(lemmaClass(token), "noun");
  });

  it("gives particles, suffixes and others no lemma class", () => {
    for (const pos of ["conjunctiveParticle", "suffix", "other"] as const)
      assert.equal(lemmaClass(one(pos)), undefined);
  });

  it("reads a verb without a conjugation", () => {
    const token = one("verb");
    assert.ok(isVerb(token));
    assert.equal(lemmaClass(token), "verb");
  });

  it("is true for its own part of speech only", () => {
    const predicates: Array<
      [AnalyzedToken["pos"][], (token: ReturnType<typeof one>) => boolean]
    > = [
      [["adjective"], isAdjective],
      [["adjectivalNoun"], isAdjectivalNoun],
      [["suffix"], isSuffix],
      [["auxiliary"], isAuxiliary],
      [["particle", "conjunctiveParticle"], isParticle],
      [["conjunctiveParticle"], isConjunctiveParticle],
      [["symbol"], isSymbol],
    ];
    const all: AnalyzedToken["pos"][] = [
      "noun",
      "properNoun",
      "verb",
      "adjective",
      "adjectivalNoun",
      "particle",
      "conjunctiveParticle",
      "auxiliary",
      "suffix",
      "nonIndependent",
      "symbol",
      "other",
    ];
    for (const [own, predicate] of predicates)
      for (const pos of all)
        assert.equal(predicate(one(pos)), own.includes(pos), `${pos}`);
  });
});

describe("checks over a fake adapter", () => {
  const lemmaEntry = (pos: string) =>
    reviewFrom([
      rawEntry({
        word: "拾う",
        kind: "jargon",
        match: "lemma",
        lemmas: ["拾う"],
        pos,
      }),
    ]);

  it("matches a conjugation-less verb token to a verb entry", () => {
    const tokenize = makeTokenizer(() => [tok("拾っ", 0, "verb", "拾う")]);
    const found = calques(proseLines("拾った"), tokenize, lemmaEntry("verb"));
    assert.equal(found.length, 1);
    assert.equal(found[0]?.text, "拾っ");
  });

  it("matches only the four classes: a conjunctive particle, suffix or other with a noun entry's lemma does not hit", () => {
    for (const pos of ["conjunctiveParticle", "suffix", "other"] as const) {
      const tokenize = makeTokenizer(() => [tok("拾う", 0, pos, "拾う")]);
      assert.deepEqual(
        calques(proseLines("拾う"), tokenize, lemmaEntry("noun")),
        [],
        pos,
      );
    }
  });

  it("finds terms and proper-noun facts from the predicates", () => {
    const text = "Docker何か京都";
    const tokenize = makeTokenizer(() => [
      tok("Docker", 0, "noun"),
      tok("何", 6, "other"),
      tok("か", 7, "particle"),
      tok("京都", 8, "properNoun"),
    ]);
    const rows = proseLines(text);
    assert.deepEqual(
      terms(rows, tokenize).map((t) => t.term),
      ["Docker"],
    );
    assert.deepEqual(
      facts(rows, tokenize).filter((f) => f.kind === "name"),
      [{ value: "京都", kind: "name", line: 1 }],
    );
  });

  it("rejects a list of schema 1 and an entry with a Japanese part-of-speech name", () => {
    const rejected = validateWordList({ schema: 1, entries: [] });
    assert.equal(rejected.ok, false);
    const named = validateWordList({
      schema: WORD_LIST_SCHEMA,
      entries: [
        rawEntry({
          word: "x",
          kind: "jargon",
          match: "lemma",
          lemmas: ["x"],
          pos: "名詞",
        }),
      ],
    });
    assert.ok(named.ok);
    assert.deepEqual(named.entries, []);
    assert.equal(named.notices.length, 1);
  });

  it("rejects a words.json entry whose pos is not one of the four", () => {
    const result = validateWordList({
      schema: WORD_LIST_SCHEMA,
      entries: [
        rawEntry({
          word: "x",
          kind: "jargon",
          match: "lemma",
          lemmas: ["x"],
          pos: "副詞",
        }),
      ],
    });
    // A bad entry is skipped with a notice, not accepted.
    assert.ok(result.ok);
    assert.deepEqual(result.entries, []);
    assert.equal(result.notices.length, 1);
    assert.ok(!result.notices[0]?.includes("副詞"));
  });
});

// Structural rules. The type checker is the main guard (a Token has no readable
// part of speech); these catch what slips past it.
const dir = fileURLToPath(
  new URL("../../../../dot_local/share/japanese-check/", import.meta.url),
);
const sourceFiles = () => readdirSync(dir).filter((n) => n.endsWith(".ts"));

const ADAPTERS = ["adapter-lindera-unidic.ts"];

const NON_CHECK_FILES = new Set([
  "contract.ts",
  ...ADAPTERS,
  "cli.ts",
  "deps.ts",
  "safe-read.ts",
  "receipts.ts",
  "state.ts",
  "tracking.ts",
  "keep.ts",
  "secrets.ts",
  "types.ts",
  "profiles.ts",
  "words.ts",
  "markdown.ts",
]);

const POS_REFERENCE = /\.pos\b|\[\s*["']pos["']\s*\]/u;
const POS_NAMES =
  "名詞|固有名詞|代名詞|動詞|形容詞|形状詞|助詞|助動詞|接尾辞|記号";
const POS_NAME_USE = new RegExp(
  [
    `(?:===|!==)\\s*["'](?:${POS_NAMES})["']`,
    `["'](?:${POS_NAMES})["']\\s*(?:===|!==)`,
    `\\bcase\\s+["'](?:${POS_NAMES})["']\\s*:`,
    `\\[[^\\]]*["'](?:${POS_NAMES})["'][^\\]]*\\]\\s*\\.includes\\(`,
    `\\.includes\\(\\s*["'](?:${POS_NAMES})["']`,
    `[{,]\\s*["']?(?:${POS_NAMES})["']?\\s*:`,
  ].join("|"),
  "u",
);
const STATIC_IMPORT =
  /(?:\bimport|\bexport)\s+(?:type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gu;

const importsOf = (source: string) =>
  [...source.matchAll(STATIC_IMPORT)].map((m) => m[1] ?? "");
const onlyNodeAndContract = (source: string) =>
  importsOf(source).every(
    (s) => s.startsWith("node:") || s === "./contract.ts",
  );
const onlyNode = (source: string) =>
  importsOf(source).every((s) => s.startsWith("node:"));

describe("structural rules of the word contract", () => {
  it("detects part-of-speech references", () => {
    assert.ok(POS_REFERENCE.test("if (token.pos) {}"));
    assert.ok(POS_REFERENCE.test("item.pos"));
    assert.ok(POS_REFERENCE.test('token["pos"]'));
    assert.ok(!POS_REFERENCE.test("position + item.lemmaClass"));
  });

  it("detects part-of-speech names used as comparison operands or keys", () => {
    assert.ok(POS_NAME_USE.test('x === "名詞"'));
    assert.ok(POS_NAME_USE.test('case "動詞":'));
    assert.ok(POS_NAME_USE.test('["名詞"].includes(x)'));
    assert.ok(POS_NAME_USE.test("{ 名詞: 1 }"));
    assert.ok(!POS_NAME_USE.test('const m = "動詞の項目に当たりました";'));
  });

  it("keeps part-of-speech names and `.pos` out of the check files", () => {
    const checks = sourceFiles().filter((n) => !NON_CHECK_FILES.has(n));
    assert.ok(checks.includes("analyze.ts"));
    for (const name of checks) {
      const source = readFileSync(join(dir, name), "utf8");
      const hint = `${name}: a new file is a check by default; add it to NON_CHECK_FILES if it is not one`;
      assert.ok(!POS_REFERENCE.test(source), hint);
      assert.ok(!POS_NAME_USE.test(source), hint);
    }
  });

  it("keeps part-of-speech names out of every file but the contract, the adapter and words.ts", () => {
    for (const name of sourceFiles()) {
      if (["contract.ts", ...ADAPTERS, "words.ts"].includes(name)) continue;
      assert.ok(
        !POS_NAME_USE.test(readFileSync(join(dir, name), "utf8")),
        name,
      );
    }
  });

  it("limits static imports of the contract and the adapter", () => {
    assert.ok(onlyNode(readFileSync(join(dir, "contract.ts"), "utf8")));
    for (const adapterName of ADAPTERS) {
      const adapter = readFileSync(join(dir, adapterName), "utf8");
      assert.ok(onlyNodeAndContract(adapter), adapterName);
      assert.ok(
        !onlyNodeAndContract(`${adapter}\nimport x from "lindera";`),
        adapterName,
      );
    }
    for (const name of sourceFiles().filter((n) => !NON_CHECK_FILES.has(n)))
      for (const spec of importsOf(readFileSync(join(dir, name), "utf8")))
        assert.ok(!ADAPTERS.some((a) => spec === `./${a}`), name);
  });

  it("has one computed import(), inside createAnalyzer", () => {
    const computed = /import\(\s*[^"'\s)]/gu;
    const total = sourceFiles().flatMap((name) => {
      const source = readFileSync(join(dir, name), "utf8");
      return [...source.matchAll(computed)].map(() => name);
    });
    assert.deepEqual(total.sort(), [...ADAPTERS].sort());
    for (const adapterName of ADAPTERS) {
      const adapter = readFileSync(join(dir, adapterName), "utf8");
      const at = adapter.indexOf("export async function createAnalyzer");
      assert.ok(at >= 0 && adapter.indexOf("import(pathToFileURL") > at);
    }
  });

  const covers = (list: readonly string[]) => {
    const files = sourceFiles().sort();
    const listed = list.filter((n) => n.endsWith(".ts")).sort();
    return JSON.stringify(files) === JSON.stringify(listed);
  };

  it("has no mention of the old analyzer in the checker or its tests", () => {
    // Spelled in two parts so that this file does not contain the word.
    const word = new RegExp("suda" + "chi", "iu");
    const testDir = fileURLToPath(new URL("./", import.meta.url));
    const files = [
      ...sourceFiles().map((name) => join(dir, name)),
      ...readdirSync(testDir)
        .filter((n) => /^japanese-.*\.test\.ts$/u.test(n))
        .map((name) => join(testDir, name)),
    ];
    for (const file of files)
      assert.ok(!word.test(readFileSync(file, "utf8")), file);
  });

  it("keeps CHECKER_VERSION_FILES equal to the .ts files of the directory", () => {
    assert.ok(covers(CHECKER_VERSION_FILES));
    assert.ok(
      !covers(CHECKER_VERSION_FILES.filter((n) => n !== "contract.ts")),
    );
    assert.ok(!covers([...CHECKER_VERSION_FILES, "no-such-file.ts"]));
  });
});

describe("renyokei", () => {
  const godan = (row: Extract<ConjugationKind, { kind: "godan" }>["row"]) =>
    ({ kind: "godan", row }) as const;
  const cases: Array<[string, ConjugationKind, string | undefined]> = [
    ["見落とす", godan("sa"), "見落とし"],
    ["効く", godan("ka"), "効き"],
    ["泳ぐ", godan("ga"), "泳ぎ"],
    ["持つ", godan("ta"), "持ち"],
    ["死ぬ", godan("na"), "死に"],
    ["遊ぶ", godan("ba"), "遊び"],
    ["読む", godan("ma"), "読み"],
    ["走る", godan("ra"), "走り"],
    ["疑う", godan("wa"), "疑い"],
    ["焼く", godan("ka"), "焼き"],
    ["溶かす", godan("sa"), "溶かし"],
    ["見る", { kind: "kamiIchidan" }, "見"],
    ["起きる", { kind: "kamiIchidan" }, "起き"],
    ["突き合わせる", { kind: "shimoIchidan" }, "突き合わせ"],
    ["組み立てる", { kind: "shimoIchidan" }, "組み立て"],
    ["確認する", { kind: "sahen" }, "確認し"],
    ["愛す", { kind: "sahen" }, undefined],
    ["愛ずる", { kind: "sahen" }, undefined],
    ["来る", { kind: "kahen" }, "来"],
    ["くる", { kind: "kahen" }, "き"],
    ["悪い", { kind: "adjective" }, undefined],
    ["走る", godan("ka"), undefined],
  ];
  for (const [lemma, conjugation, expected] of cases)
    it(`${lemma} (${conjugation.kind}) -> ${expected}`, () => {
      assert.equal(renyokei(lemma, conjugation), expected);
    });
});

describe("nominalized-verb layer over a fake adapter", () => {
  const godanSa: AnalyzedToken["conjugation"] = { kind: "godan", row: "sa" };
  const analyzerOf = (map: Record<string, AnalyzedToken[]>) =>
    makeTokenizer((text) => map[text] ?? []);
  const verbEntry = (
    word: string,
    lemmas: string[],
    extra: Record<string, unknown> = {},
  ) =>
    rawEntry({
      word,
      kind: "metaphor-verb",
      match: "lemma",
      lemmas,
      pos: "verb",
      ...extra,
    });
  const ochi = (start: number, pos: AnalyzedToken["pos"], lemma: string) =>
    tok("見落とし", start, pos, lemma, { conjugation: godanSa });
  const dictionary: Record<string, AnalyzedToken[]> = {
    見落とす: [
      tok("見落とす", 0, "verb", "見落とす", { conjugation: godanSa }),
    ],
    見落としがある: [
      tok("見落とし", 0, "noun"),
      tok("が", 4, "particle"),
      tok("ある", 5, "verb", "ある"),
    ],
    見落とした: [ochi(0, "verb", "見落とす"), tok("た", 4, "auxiliary")],
    落とす: [tok("落とす", 0, "verb", "落とす", { conjugation: godanSa })],
    落とし穴がある: [
      tok("落とし穴", 0, "noun"),
      tok("が", 4, "particle"),
      tok("ある", 5, "verb", "ある"),
    ],
    組み立てを確認する: [
      tok("組み立て", 0, "noun"),
      tok("を", 4, "particle"),
      tok("確認", 5, "noun"),
      tok("する", 7, "verb", "する"),
    ],
    組み立てる: [
      tok("組み立てる", 0, "verb", "組み立てる", {
        conjugation: { kind: "shimoIchidan" },
      }),
    ],
    焼く: [
      tok("焼く", 0, "verb", "焼く", {
        conjugation: { kind: "godan", row: "ka" },
      }),
    ],
    焼き直しを頼む: [
      tok("焼き直し", 0, "noun"),
      tok("を", 4, "particle"),
      tok("頼む", 5, "verb", "頼む"),
    ],
  };
  const tokenize = analyzerOf(dictionary);
  const found = (
    text: string,
    entries: Record<string, unknown>[],
    tokenizer = tokenize,
  ) => calques(proseLines(text), tokenizer, reviewFrom(entries));

  it("reports the noun form and the verb form from a nominal entry", () => {
    const entries = [verbEntry("見落とす", ["見落とす"], { nominal: true })];
    assert.deepEqual(
      found("見落としがある", entries).map((f) => f.text),
      ["見落とし"],
    );
    assert.equal(found("見落とした", entries).length, 1);
  });

  it("reports only the verb form once nominal is removed", () => {
    const entries = [verbEntry("見落とす", ["見落とす"])];
    assert.equal(found("見落としがある", entries).length, 0);
    assert.equal(found("見落とした", entries).length, 1);
  });

  it("does not hit a compound noun that merely contains the form", () => {
    const entries = [
      verbEntry("見落とす", ["見落とす"], { nominal: true }),
      verbEntry("落とす", ["落とす"], { nominal: true }),
    ];
    assert.deepEqual(found("落とし穴がある", entries), []);
  });

  it("reports an unlisted verb's noun form only when the entry is nominal", () => {
    assert.deepEqual(
      found("組み立てを確認する", [
        verbEntry("見落とす", ["見落とす"], { nominal: true }),
      ]),
      [],
    );
    assert.equal(
      found("組み立てを確認する", [
        verbEntry("組み立てる", ["組み立てる"], { nominal: true }),
      ]).length,
      1,
    );
  });

  it("needs a whole-surface match: a one-token noun that starts with the form does not hit", () => {
    assert.deepEqual(
      found("焼き直しを頼む", [verbEntry("焼く", ["焼く"], { nominal: true })]),
      [],
    );
  });

  it("drops a lemma that splits into two tokens from the layer, names the entry in the limitations and keeps the lemma match", () => {
    const split = analyzerOf({
      ...dictionary,
      見落とす: [
        tok("見", 0, "verb", "見る"),
        tok("落とす", 1, "verb", "落とす"),
      ],
    });
    const review = reviewFrom([
      verbEntry("見落とす", ["見落とす"], { nominal: true }),
    ]);
    const info = {
      engine: "fake",
      version: "0",
      dictionary: "fake",
    };
    const report = check("見落としがある\n\n見落とした\n", split, review, info);
    assert.deepEqual(
      report.candidates.map((c) => c.line),
      [3],
    );
    assert.ok(
      report.limitations.includes(
        "語「見落とす」の連用形を作れなかったため、名詞の形の照合から外した。",
      ),
    );
  });

  it("drops a lemma whose conjugation is missing", () => {
    const plain = analyzerOf({
      ...dictionary,
      見落とす: [tok("見落とす", 0, "verb", "見落とす")],
    });
    const info = { engine: "fake", version: "0", dictionary: "fake" };
    const report = check(
      "見落としがある\n",
      plain,
      reviewFrom([verbEntry("見落とす", ["見落とす"], { nominal: true })]),
      info,
    );
    assert.deepEqual(report.candidates, []);
    assert.equal(
      report.limitations.filter((item) => item.includes("連用形を作れなかった"))
        .length,
      1,
    );
  });

  it("reports a spot that the layer and a noun entry both hit once, from the earlier entry", () => {
    const found2 = found("見落としがある", [
      verbEntry("見落とす", ["見落とす"], { nominal: true }),
      rawEntry({
        word: "見落とし",
        kind: "jargon",
        match: "lemma",
        lemmas: ["見落とし"],
        pos: "noun",
      }),
    ]);
    assert.equal(found2.length, 1);
    assert.equal(found2[0]?.rule, "word-metaphor-verb");
  });
});

describe("check() candidates (schema 2)", () => {
  // No tokens: only lint() and the regex entries of the list can hit, so these
  // tests need neither lindera nor the dictionary.
  const none = makeTokenizer(() => []);
  const info = { engine: "fake", version: "0", dictionary: "fake" };
  const WORDS = [
    "アカ",
    "アキ",
    "アク",
    "アケ",
    "アコ",
    "アサ",
    "アシ",
    "アス",
    "アセ",
    "アソ",
    "アタ",
    "アチ",
    "アツ",
    "アテ",
    "アト",
  ];
  const wordEntry = (word: string, fix = "確かめる。") =>
    rawEntry({
      word,
      kind: "jargon",
      match: "regex",
      pattern: word,
      fix,
      examples: [`${word}を見る`],
      nonExamples: ["ンン"],
    });
  const run = (markdown: string, words: readonly string[] = WORDS) =>
    check(markdown, none, reviewFrom(words.map((w) => wordEntry(w))), info);

  it("reports no candidate and none of the old fields for a document without hits", () => {
    const report = run("本文です。\n");
    assert.equal(report.schemaVersion, 2);
    assert.deepEqual(report.candidates, []);
    assert.equal(report.overflow, 0);
    for (const key of ["findings", "calques", "outline", "terms", "paragraphs"])
      assert.ok(!(key in report), key);
  });

  it("fills the list with exactly 12 groups after merging a repeated word", () => {
    const lines = WORDS.slice(0, 12).map((w) => `${w}を見る。`);
    lines[3] = `${WORDS[3]}を見て、${WORDS[3]}を書く。`;
    const report = run(lines.join("\n\n"));
    assert.equal(report.candidates.length, 12);
    assert.equal(report.overflow, 0);
    assert.equal(report.candidates[3]?.count, 2);
  });

  it("keeps the first 12 groups by line and counts the rest in overflow", () => {
    const report = run(WORDS.map((w) => `${w}を見る。`).join("\n\n"));
    assert.equal(report.candidates.length, 12);
    assert.equal(report.overflow, 3);
    assert.deepEqual(
      report.candidates.map((c) => c.word),
      WORDS.slice(0, 12),
    );
    const lines = report.candidates.map((c) => c.line);
    assert.deepEqual(
      lines,
      [...lines].sort((a, b) => a - b),
    );
  });

  it("separates two words of the same rule by word, each quoting its own hit", () => {
    const report = run("アカを見る。\n\nアキを書く。\n", ["アカ", "アキ"]);
    assert.equal(report.candidates.length, 2);
    const [first, second] = report.candidates;
    assert.equal(first?.ruleId, second?.ruleId);
    assert.notEqual(first?.word, second?.word);
    assert.ok(first?.excerpt.includes("アカ"));
    assert.ok(second?.excerpt.includes("アキ"));
  });

  it("cuts the excerpt of a 200-character sentence around a hit at character 150", () => {
    const sentence = `${"あ".repeat(149)}アカ${"い".repeat(48)}。`;
    assert.equal([...sentence].length, 200);
    const [candidate] = run(`${sentence}\n`, ["アカ"]).candidates.filter(
      (c) => c.word === "アカ",
    );
    assert.ok(candidate);
    assert.ok(candidate.excerpt.includes("アカ"), candidate.excerpt);
    const inner = candidate.excerpt.slice(1, -1);
    assert.ok([...inner].length <= 80, String([...inner].length));
  });

  it("merges a word on five lines into one candidate with five lines", () => {
    const report = run(
      Array.from({ length: 5 }, () => "アカを見る。").join("\n\n"),
      ["アカ"],
    );
    assert.equal(report.candidates.length, 1);
    const [candidate] = report.candidates;
    assert.equal(candidate?.count, 5);
    assert.deepEqual(candidate?.lines, [1, 3, 5, 7, 9]);
    assert.equal(candidate?.line, 1);
  });

  it("lists only the first five lines of a word on seven lines", () => {
    const report = run(
      Array.from({ length: 7 }, () => "アカを見る。").join("\n\n"),
      ["アカ"],
    );
    const [candidate] = report.candidates;
    assert.equal(candidate?.count, 7);
    assert.deepEqual(candidate?.lines, [1, 3, 5, 7, 9]);
  });

  it("omits lines for a single hit", () => {
    const [candidate] = run("アカを見る。\n", ["アカ"]).candidates;
    assert.equal(candidate?.count, 1);
    assert.ok(!(candidate && "lines" in candidate));
  });

  it("never carries the list's replacement guidance", () => {
    const fix = "代わりに具体的な動詞ズズズを使う。";
    const report = check(
      "アカを見る。\n",
      none,
      reviewFrom([wordEntry("アカ", fix)]),
      info,
    );
    assert.equal(report.candidates.length, 1);
    assert.ok(!JSON.stringify(report).includes("ズズズ"));
  });

  it("asks a fixed question per rule, never the reason text", () => {
    const report = run(`${"あ".repeat(120)}。\nアカを見る。\n`, ["アカ"]);
    for (const candidate of report.candidates) {
      assert.ok(candidate.question.length > 0);
      assert.ok(!candidate.question.includes("字を超える文"));
    }
  });

  it("quotes the hit with 「」 and turns brackets inside it into 『』", () => {
    const report = run("彼は「アカ」と言った。\n", ["アカ"]);
    const excerpt = report.candidates[0]?.excerpt ?? "";
    assert.ok(excerpt.startsWith("「") && excerpt.endsWith("」"), excerpt);
    const inner = excerpt.slice(1, -1);
    assert.ok(!inner.includes("「") && !inner.includes("」"), inner);
    assert.ok(inner.includes("『アカ』"), inner);
  });

  it("counts every hit before merging in pending (the receipt count)", () => {
    const text = "アカを見る。\n\nアカを書く。\n\nアキを読む。\n";
    const report = run(text, ["アカ", "アキ"]);
    assert.equal(report.candidates.length, 2);
    assert.equal(report.pending, 3);
  });
});
