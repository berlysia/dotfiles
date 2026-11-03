import { readFileSync } from "node:fs";
import { strictEqual, ok, throws } from "node:assert";
import { describe, it } from "node:test";
import { REVIEWER_SLUGS } from "../../lib/workflow-review-core.ts";
import {
  EFFORT_VALUES,
  MODEL_PATTERN,
  SAFE_PATH_PATTERN,
} from "../../../scripts/reviewer-codex-run.ts";
import {
  EFFORT_VALUES as OPENCODE_EFFORT_VALUES,
  REVIEW_MODELS,
} from "../../../scripts/reviewer-opencode-run.ts";

// logic-validator calls the shared entrance (executor: codex or opencode); the
// other nine still call the Codex runner directly until they are switched.
const ENTRANCE_SLUG = "logic-validator";

const instruction = (SLUG: string) =>
  "依頼の先頭行が `executor: codex` なら、2 行目 `brief:`、3 行目 `root:`、4 行目 `model:`、5 行目 `effort:` の値を先に確かめる。brief と root は `^/[A-Za-z0-9._/-]+$`、model は `^gpt-[0-9a-z.-]{1,32}$`、effort は `^(low|medium|high|xhigh|max)$` にすべて一致しなければならない。すべて一致すれば `bun ~/.claude/scripts/reviewer-codex-run.ts -m <model の値> -c model_reasoning_effort=<effort の値> <slug> '<brief の値>' '<root の値>'` を、brief と root の値は単引用符で囲み、model と effort の値は引用符で囲まずに、Bash ツールの `run_in_background` で 1 回だけ実行する。終わりの通知を待ってから、その標準出力だけをそのまま返す。待っている間はほかのことをしない。一致しなければ実行せず、`reviewed-by: codex failed` と `reason: bad-arguments` の 2 行だけを返す。どちらの場合も自分ではレビューせず、ほかのことはしない。".replace(
    "<slug>",
    SLUG,
  );
export function checkEntranceDefinition(slug: string, text: string): void {
  const parts = text.split("---");
  const body = parts.slice(2).join("---").trim();
  const paragraphs = body
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.includes("executor: opencode"));
  strictEqual(paragraphs.length, 1, `${slug}.md: entrance paragraph count`);
  const paragraph = paragraphs[0] ?? "";
  ok(
    !paragraph.includes("reviewer-codex-run.ts"),
    `${slug}.md: calls the Codex runner directly`,
  );
  ok(
    paragraph.includes("`bun ~/.claude/scripts/reviewer-run.ts codex "),
    `${slug}.md: missing codex command`,
  );
  ok(
    paragraph.includes(
      `\`bun ~/.claude/scripts/reviewer-run.ts opencode ${slug} `,
    ),
    `${slug}.md: missing opencode command`,
  );
  const tools = /^tools:.*$/m.exec(parts[1] ?? "")?.[0];
  ok(!tools || /\bBash\b/.test(tools), `${slug}.md: missing Bash`);
  // Copies of the runners' validators, kept equal so the haiku-side check and
  // the script-side check cannot drift.
  const spans = [...paragraph.matchAll(/`(\^[^`]+)`/g)].map((m) => m[1]);
  strictEqual(spans[0], SAFE_PATH_PATTERN.source.replaceAll("\\/", "/"));
  strictEqual(spans[1], MODEL_PATTERN.source);
  strictEqual(spans[2], `^(${EFFORT_VALUES.join("|")})$`);
  strictEqual(spans[3], "^[0-9a-f]{8}$");
  strictEqual(spans[4], "^(spec|plan|plan-[0-9]+)$");
  strictEqual(spans[5], "^private-ok$");
  strictEqual(spans[6], `^(${OPENCODE_EFFORT_VALUES.join("|")})$`);
  for (const model of REVIEW_MODELS)
    ok(paragraph.includes(`\`${model}\``), `${slug}.md: model ${model}`);
}
export function checkDefinition(slug: string, text: string): void {
  if (slug === ENTRANCE_SLUG) return checkEntranceDefinition(slug, text);
  const parts = text.split("---");
  const line = instruction(slug);
  ok(
    parts.slice(2).join("---").trimStart().startsWith(line),
    `${slug}.md: missing instruction`,
  );
  const tools = /^tools:.*$/m.exec(parts[1] ?? "")?.[0];
  ok(!tools || /\bBash\b/.test(tools), `${slug}.md: missing Bash`);
  strictEqual(
    line.match(/`(\^\/[^`]+)`/)?.[1],
    SAFE_PATH_PATTERN.source.replaceAll("\\/", "/"),
  );
  // The line carries its own copies of the validators; keep them equal to the
  // script's so the haiku-side check and the script-side check cannot drift.
  const spans = [...line.matchAll(/`(\^[^`]+)`/g)].map((m) => m[1]);
  strictEqual(spans[1], MODEL_PATTERN.source);
  strictEqual(spans[2], `^(${EFFORT_VALUES.join("|")})$`);
}
describe("Codex reviewer definitions", () => {
  for (const slug of REVIEWER_SLUGS)
    it(slug, () =>
      checkDefinition(
        slug,
        readFileSync(
          new URL(`../../../agents/${slug}.md`, import.meta.url),
          "utf8",
        ),
      ),
    );
  it("rejects missing instruction with filename", () =>
    throws(
      () => checkDefinition("logic-validator", "---\n---\n"),
      /logic-validator.md/,
    ));
  it("rejects another reviewer's slug", () =>
    throws(() =>
      checkDefinition(
        "scope-justification-reviewer",
        `---\n---\n${instruction("logic-validator")}`,
      ),
    ));
  it("rejects tools without Bash", () =>
    throws(() =>
      checkDefinition(
        "scope-justification-reviewer",
        `---\ntools: Read, Glob\n---\n${instruction("scope-justification-reviewer")}`,
      ),
    ));
  it("logic-validator no longer calls the Codex runner directly", () =>
    throws(
      () =>
        checkDefinition(
          "logic-validator",
          `---\n---\n${instruction("logic-validator")}`,
        ),
      /entrance paragraph count/,
    ));
});
