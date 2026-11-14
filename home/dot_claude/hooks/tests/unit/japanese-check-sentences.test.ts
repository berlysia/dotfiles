// The two sentence checks of sentences.ts (symbol-join, reason-fragment). Both
// ship off, so each case runs check() twice: with the shipped tiers, where the
// rule must report nothing, and with the rule turned candidate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import {
  check,
  RULE_TIERS,
} from "../../../../dot_local/share/japanese-check/analyze.ts";
import type { Tokenizer } from "../../../../dot_local/share/japanese-check/contract.ts";
import {
  proseLines,
  proseMasks,
} from "../../../../dot_local/share/japanese-check/markdown.ts";
import {
  REASON_FRAGMENT,
  SYMBOL_JOIN,
  sentenceFindings,
} from "../../../../dot_local/share/japanese-check/sentences.ts";
import {
  createTestTokenizer,
  needsRuntime,
  runtimeEnv,
} from "../support/japanese-check-runtime.ts";

const ANALYZER = {
  engine: "lindera-unidic",
  version: "6.2.0",
  dictionary: "d".repeat(64),
};
const ON = {
  ...RULE_TIERS,
  [SYMBOL_JOIN]: "candidate" as const,
  [REASON_FRAGMENT]: "candidate" as const,
};

const tokenizer = createTestTokenizer();

function countOf(
  tokenize: Tokenizer,
  markdown: string,
  rule: string,
  tiers = ON,
): number {
  const report = check(
    markdown,
    tokenize,
    [],
    ANALYZER,
    undefined,
    undefined,
    undefined,
    tiers,
  );
  return report.candidates.find((item) => item.ruleId === rule)?.count ?? 0;
}

function findingsOf(tokenize: Tokenizer, markdown: string, rule: string) {
  return sentenceFindings(
    proseLines(markdown),
    proseMasks(markdown),
    tokenize,
  ).filter((item) => item.rule === rule);
}

// The count with the rule on, after checking that the shipped tiers report none.
async function hits(markdown: string, rule: string): Promise<number> {
  const tokenize = await tokenizer;
  assert.equal(countOf(tokenize, markdown, rule, RULE_TIERS), 0, markdown);
  return countOf(tokenize, markdown, rule);
}

describe("symbol-join", needsRuntime, () => {
  it("reports each symbol between two Japanese words", async () => {
    const markdown = "広範囲の語（すべて/全体/一通り）を避ける。";
    assert.equal(await hits(markdown, SYMBOL_JOIN), 2);
    const [first] = findingsOf(await tokenizer, markdown, SYMBOL_JOIN);
    assert.equal(first?.text, "すべて/全体");
    assert.equal(first?.column, markdown.indexOf("すべて") + 1);
  });

  it("leaves out an arrow whose neighbour is an English word", async () => {
    const markdown = "実行を中断 → Issue を作成 → 人間に戻す。";
    assert.equal(await hits(markdown, SYMBOL_JOIN), 1);
    const found = findingsOf(await tokenizer, markdown, SYMBOL_JOIN);
    assert.deepEqual(
      found.map((item) => item.text),
      ["作成 → 人間"],
    );
  });

  it("reports a plus between two Japanese words", async () => {
    assert.equal(
      await hits("3-5 ステップ + 複数判断 は spec を書く。", SYMBOL_JOIN),
      1,
    );
  });

  for (const markdown of [
    "`claude` / `codex` は host で動く。",
    "`取得` / `保存` の順に動く。",
    "2026/11/13 に記録した。",
    "順序は round → reviewer → stamp にする。",
    "read/write の権限を渡す。",
    "約 30 分/日 と見積もった。",
    "| すべて/全体 | 値 |",
    "## 調査 → 実装",
    "> すべて/全体",
  ])
    it(`reports nothing in ${markdown}`, async () => {
      assert.equal(await hits(markdown, SYMBOL_JOIN), 0);
    });
});

describe("reason-fragment", needsRuntime, () => {
  it("reports a sentence that ends in ため。 at the ため", async () => {
    const markdown = "取得まで SSH に書き換えると、承認が毎回要るため。";
    assert.equal(await hits(markdown, REASON_FRAGMENT), 1);
    const found = findingsOf(await tokenizer, markdown, REASON_FRAGMENT);
    assert.deepEqual(
      found.map(({ line, column, text }) => ({ line, column, text })),
      [{ line: 1, column: markdown.indexOf("ため") + 1, text: "ため" }],
    );
  });

  it("points at the line of the ため in a folded paragraph", async () => {
    const second = "承認が毎回要るため。";
    const markdown = `取得まで SSH に書き換えると、\n${second}`;
    assert.equal(await hits(markdown, REASON_FRAGMENT), 1);
    const found = findingsOf(await tokenizer, markdown, REASON_FRAGMENT);
    assert.deepEqual(
      found.map(({ line, column, text }) => ({ line, column, text })),
      [{ line: 2, column: second.indexOf("ため") + 1, text: "ため" }],
    );
  });

  it("reports a fragment however long", async () => {
    assert.equal(
      await hits(
        "秘密の混入は、PR を経ずに入った commit でも検出したいため。",
        REASON_FRAGMENT,
      ),
      1,
    );
  });

  it("reports only the second sentence of a list item", async () => {
    const markdown = "- 既定は変えない。利用者が毎回選ぶ手間を避けるため。";
    assert.equal(await hits(markdown, REASON_FRAGMENT), 1);
    const found = findingsOf(await tokenizer, markdown, REASON_FRAGMENT);
    assert.equal(found[0]?.column, markdown.indexOf("ため") + 1);
  });

  it("looks through a closing note in brackets", async () => {
    const markdown = "承認が毎回要るため（ADR-0077）。";
    assert.equal(await hits(markdown, REASON_FRAGMENT), 1);
    const found = findingsOf(await tokenizer, markdown, REASON_FRAGMENT);
    assert.deepEqual(
      found.map(({ column, text }) => ({ column, text })),
      [{ column: markdown.indexOf("ため") + 1, text: "ため" }],
    );
  });

  for (const markdown of [
    "案内は「承認が毎回要るため。」とする。",
    "承認が毎回要るためである。",
    "承認が毎回要るためだ。",
    "承認が要るため、取得は HTTPS のままにする。",
    "案内は「承認が毎回要るため。次へ進む」とする。",
    "- 承認が毎回要るため",
    "そのため。",
    "> 承認が毎回要るため。",
  ])
    it(`reports nothing in ${markdown}`, async () => {
      assert.equal(await hits(markdown, REASON_FRAGMENT), 0);
    });
});

describe("sentences.ts", () => {
  it("does not import analyze.ts", () => {
    const source = readFileSync(
      fileURLToPath(
        new URL(
          "../../../../dot_local/share/japanese-check/sentences.ts",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s+["']\.\/analyze\.ts["']/u);
  });
});

const BOTH = "広範囲の語（すべて/全体）を避ける。\n\n承認が毎回要るため。\n";

describe("the two off rules in the shipped output", needsRuntime, () => {
  it("adds no candidate and nothing to the receipt's count", async () => {
    const tokenize = await tokenizer;
    const run = (tiers = RULE_TIERS) =>
      check(
        BOTH,
        tokenize,
        [],
        ANALYZER,
        undefined,
        undefined,
        undefined,
        tiers,
      );
    const shipped = run();
    const on = run(ON);
    const rules = (report: typeof shipped) =>
      report.candidates.map((item) => item.ruleId);
    assert.ok(rules(on).includes(SYMBOL_JOIN));
    assert.ok(rules(on).includes(REASON_FRAGMENT));
    assert.ok(!rules(shipped).includes(SYMBOL_JOIN));
    assert.ok(!rules(shipped).includes(REASON_FRAGMENT));
    // What the two rules found is all that differs.
    const added = on.candidates
      .filter((item) => [SYMBOL_JOIN, REASON_FRAGMENT].includes(item.ruleId))
      .reduce((sum, item) => sum + item.count, 0);
    assert.equal(shipped.pending, on.pending - added);
  });
});

describe("the two off rules through the CLI process", needsRuntime, () => {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "japanese-check-sentences-")),
  );
  after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(
    new URL(
      "../../../../dot_local/share/japanese-check/cli.ts",
      import.meta.url,
    ),
  );
  const env = {
    ...process.env,
    HOME: join(dir, "home"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: join(dir, "config"),
    ...runtimeEnv(),
  };

  it("prints neither rule from check or lint, exit 0", () => {
    const file = join(dir, "doc.md");
    writeFileSync(file, BOTH);
    for (const command of ["check", "lint"]) {
      const result = spawnSync(
        process.execPath,
        [cli, command, file, ...(command === "check" ? ["--no-record"] : [])],
        { encoding: "utf8", env },
      );
      assert.equal(result.status, 0, `${command}: ${result.stderr}`);
      assert.doesNotMatch(result.stdout, /symbol-join|reason-fragment/u);
    }
  });
});
