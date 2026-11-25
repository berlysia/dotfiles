import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepStrictEqual, strictEqual, ok, throws } from "node:assert";
import { describe, it } from "node:test";
import { REVIEWER_SLUGS } from "../../lib/workflow-review-core.ts";
export function checkEntranceDefinition(slug: string, text: string): void {
  const parts = text.split("---");
  const body = parts.slice(2).join("---").trim();
  const paragraphs = body
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.includes("executor:"));
  strictEqual(paragraphs.length, 1, `${slug}.md: entrance paragraph count`);
  const paragraph = paragraphs[0] ?? "";
  ok(
    paragraph.includes(
      "1 行目が `executor:` で始まらない場合は、この段落をスキップし以下の本文に従ってレビューする",
    ),
    `${slug}.md: a request without an executor line is reviewed as usual`,
  );
  ok(
    paragraph.includes(
      "値が `codex` でない場合はレビューせず、`reviewed-by: unknown failed` と `reason: bad-arguments` の 2 行のみを返す",
    ),
    `${slug}.md: rejects other executors without reviewing`,
  );
  ok(paragraph.includes("通常レビューへは切り替えない"));
  ok(paragraph.includes("`bun ~/.claude/scripts/reviewer-run.ts codex "));
  ok(!text.includes("opencode-go/gpt-6-luna"));
  checkTools(slug, text);
  checkShellBoundary(slug, text);
}

function checkDefinition(slug: string, text: string): void {
  if (slug === "logic-validator") return checkEntranceDefinition(slug, text);
  checkTools(slug, text);
  checkShellBoundary(slug, text);
}

function checkTools(slug: string, text: string): void {
  const tools = /^tools:.*$/m.exec(text.split("---")[1] ?? "")?.[0];
  ok(!tools || /\bBash\b/.test(tools), `${slug}.md: missing Bash`);
}

function checkShellBoundary(slug: string, text: string) {
  const parts = text.split("---");
  const body = parts.slice(2).join("---");
  const paragraph = body
    .split(/\n\s*\n/)
    .find((part) => part.includes("executor:"));
  const commands = [
    ...(paragraph ?? "").matchAll(/`(bun ~\/\.claude\/scripts\/[^\x60]+)`/g),
  ];
  strictEqual(commands.length, 1);
  const command = commands[0]?.[1] ?? "";
  const entrance = slug === "logic-validator";
  const runner = entrance ? "reviewer-run.ts" : "reviewer-codex-run.ts";
  const executor = entrance ? " codex" : "";
  strictEqual(
    command,
    `bun ~/.claude/scripts/${runner}${executor} -m '<model の値>' -c 'model_reasoning_effort=<effort の値>' ${slug} '<brief の値>' '<root の値>'`,
  );
  ok(!/`\^/.test(paragraph ?? ""));
  for (const required of [
    "単引用符",
    "改行",
    "bad-arguments: request",
    "bad-arguments: quote",
  ]) {
    ok(paragraph?.includes(required), `${slug}: missing ${required}`);
  }
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "reviewer-shell-test-")),
  );
  try {
    const record = join(directory, "argv");
    const markers = Array.from({ length: 4 }, (_, i) =>
      join(directory, `sentinel-${i}`),
    );
    writeFileSync(
      join(directory, "bun"),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$REVIEWER_ARGV"\n',
      { mode: 0o700 },
    );
    for (const [model, effort, brief, root] of [
      [
        "gpt-6-luna",
        "max",
        `/tmp/x/a;touch ${markers[0]}`,
        `/tmp/$(touch ${markers[1]})`,
      ],
      [
        `gpt-x;touch ${markers[2]}`,
        `max$(touch ${markers[3]})`,
        "/tmp/brief",
        "/tmp/root",
      ],
    ]) {
      const result = spawnSync(
        "bash",
        [
          "-c",
          command
            .replace("<model の値>", () => model)
            .replace("<effort の値>", () => effort)
            .replace("<brief の値>", () => brief)
            .replace("<root の値>", () => root),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: directory,
            PATH: `${directory}:${process.env.PATH}`,
            REVIEWER_ARGV: record,
          },
        },
      );
      strictEqual(result.status, 0, result.stderr);
      deepStrictEqual(readFileSync(record, "utf8").trimEnd().split("\n"), [
        join(directory, ".claude", "scripts", runner),
        ...(entrance ? ["codex"] : []),
        "-m",
        model,
        "-c",
        `model_reasoning_effort=${effort}`,
        slug,
        brief,
        root,
      ]);
      ok(markers.every((marker) => !existsSync(marker)));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function definition(slug: string): string {
  return readFileSync(
    new URL(`../../../agents/${slug}.md`, import.meta.url),
    "utf8",
  );
}

describe("Codex reviewer definitions", () => {
  for (const slug of REVIEWER_SLUGS)
    it(slug, () => checkDefinition(slug, definition(slug)));
  it("rejects missing instruction with filename", () =>
    throws(
      () => checkDefinition("logic-validator", "---\n---\n"),
      /logic-validator.md/,
    ));
  it("rejects another reviewer's slug", () =>
    throws(() =>
      checkDefinition(
        "scope-justification-reviewer",
        definition("scope-justification-reviewer").replaceAll(
          "scope-justification-reviewer",
          "logic-validator",
        ),
      ),
    ));
  it("rejects tools without Bash", () =>
    throws(() =>
      checkDefinition(
        "scope-justification-reviewer",
        definition("scope-justification-reviewer").replace(
          /^(---\n)/,
          "$1tools: Read, Glob\n",
        ),
      ),
    ));
  it("logic-validator rejects non-Codex executors without falling through", () => {
    const text = readFileSync(
      new URL("../../../agents/logic-validator.md", import.meta.url),
      "utf8",
    );
    checkEntranceDefinition("logic-validator", text);
  });
});
