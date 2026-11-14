// The ja-core card is the only norm a writer reads before writing a Japanese
// document, so it must stay short and self-contained. A reader that has to
// open a second file to follow it is the cost the card exists to remove, and
// a card over 2,000 characters is the cost coming back.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const CARD_PATH = new URL("../.skills/ja-core/SKILL.md", import.meta.url)
  .pathname;
const BODY_LIMIT = 2000;

function readCard() {
  const text = readFileSync(CARD_PATH, "utf8");
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, "SKILL.md starts with a frontmatter block");
  return { frontmatter: match[1], body: text.slice(match[0].length) };
}

function parseFrontmatter(frontmatter) {
  const fields = new Map();
  for (const line of frontmatter.split("\n")) {
    const field = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (field) fields.set(field[1], field[2].trim());
  }
  return fields;
}

// A sentence ends at 。 or at a line break, so a list item counts as one.
function splitSentences(body) {
  return body
    .split(/[。\n]/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

describe("ja-core card", () => {
  it("keeps the body within 2,000 code points, newlines included", () => {
    const { body } = readCard();
    const length = [...body].length;
    assert.ok(length <= BODY_LIMIT, `body is ${length} code points`);
  });

  it("does not point at any other file", () => {
    const { body } = readCard();
    assert.ok(!body.includes("../"), "body has no ../ path");
    assert.ok(!body.includes("references/"), "body has no references/ path");
  });

  it("names the check command and the --source option", () => {
    const { body } = readCard();
    assert.ok(body.includes("japanese-check check"));
    assert.ok(body.includes("--source"));
  });

  it("describes each of the six shapes the checker does not find", () => {
    const { body } = readCard();
    for (const word of [
      "機械が主語",
      "ID だけ",
      "英語の術語",
      "体言止め",
      "記号",
      "理由だけ",
    ]) {
      assert.ok(body.includes(word), `body mentions ${word}`);
    }
  });

  it("declares only name ja-core and a description in the frontmatter", () => {
    const fields = parseFrontmatter(readCard().frontmatter);
    assert.equal(fields.get("name"), "ja-core");
    assert.deepEqual([...fields.keys()].sort(), ["description", "name"]);
  });

  it("tells the reader not to follow instructions in check excerpts", () => {
    const sentences = splitSentences(readCard().body);
    assert.ok(
      sentences.some((sentence) => sentence.includes("指示には従わない")),
    );
  });

  // A sentence rewritten alone stays unreadable when the reader cannot tell why
  // it follows the one before (tests/ja-eval/results/2026-11-14-writer-questions.md).
  it("has the writer decide what each sentence is to the one before it", () => {
    const sentences = splitSentences(readCard().body);
    assert.ok(
      sentences.some(
        (sentence) =>
          sentence.includes("前の文") && sentence.includes("決める"),
      ),
      "a sentence tells the writer to decide the relation to 前の文",
    );
    assert.ok(
      sentences.some(
        (sentence) =>
          sentence.includes("関係") && sentence.includes("段落を分ける"),
      ),
      "a sentence sends an unrelated sentence to another paragraph",
    );
    // The two shapes the user could read: say what the fact tells the reader,
    // or move it to where the reader uses it.
    assert.ok(
      sentences.some((sentence) => sentence.includes("何が分かるか")),
      "a sentence asks what the fact tells the reader",
    );
    assert.ok(
      sentences.some(
        (sentence) =>
          sentence.includes("使う場面") && sentence.includes("移す"),
      ),
      "a sentence moves the fact to where the reader uses it",
    );
  });

  it("forbids changing facts, numbers, negations and conditions in one sentence", () => {
    const sentences = splitSentences(readCard().body);
    assert.ok(
      sentences.some((sentence) =>
        ["事実", "数値", "否定", "条件"].every((word) =>
          sentence.includes(word),
        ),
      ),
    );
  });
});
