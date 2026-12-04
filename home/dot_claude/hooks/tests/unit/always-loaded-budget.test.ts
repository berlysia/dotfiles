#!/usr/bin/env node --test

import { ok } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Repo root = five levels up from this test file
// (home/dot_claude/hooks/tests/unit/ -> repo root).
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..", "..", "..");
const claudeDir = join(repoRoot, "home/dot_claude");

// Ceiling for the bytes loaded into every session: CLAUDE.md plus the rules it
// imports with an `@~/.claude/rules/<name>.md` line and that have no `paths:`
// frontmatter. The total was 65,000 bytes after PR berlysia/dotfiles-archive#804 (64,999 by an earlier count); the ceiling is
// 68,500, about 5% above it, so a small honest edit does not trip the test but
// a rule that grows back to its old size does.
//
// Bytes, not tokens: bytes are exact and need no tokenizer, and the Japanese
// to English mix of these files makes any bytes-per-token ratio unreliable.
// The byte count only has to move in the same direction as the token count.
//
// To raise it deliberately: move the text that is read only for one kind of
// task into a skill first (see ADR-0091). If it must stay always-loaded,
// raise the number here in the same commit and say why in the commit body.
// Do not raise it just to make a failing run pass.
const CEILING_BYTES = 68_500;

type LoadedFile = { file: string; bytes: number };

const hasPathsFrontmatter = (content: string): boolean => {
  if (!content.startsWith("---\n")) return false;
  const end = content.indexOf("\n---", 4);
  if (end === -1) return false;
  return /^paths:/m.test(content.slice(4, end));
};

const importedRuleNames = (claudeMd: string): string[] => {
  const names = new Set<string>();
  for (const match of claudeMd.matchAll(
    /@~\/\.claude\/rules\/([\w.-]+)\.md/g,
  )) {
    names.add(match[1]);
  }
  return [...names];
};

const collectAlwaysLoaded = (): LoadedFile[] => {
  const claudeMdPath = join(claudeDir, "CLAUDE.md");
  const claudeMd = readFileSync(claudeMdPath, "utf-8");
  const files: LoadedFile[] = [
    { file: "CLAUDE.md", bytes: Buffer.byteLength(claudeMd, "utf-8") },
  ];
  for (const name of importedRuleNames(claudeMd)) {
    const content = readFileSync(
      join(claudeDir, "rules", `${name}.md`),
      "utf-8",
    );
    if (hasPathsFrontmatter(content)) continue;
    files.push({
      file: `rules/${name}.md`,
      bytes: Buffer.byteLength(content, "utf-8"),
    });
  }
  return files;
};

test("always-loaded instructions stay within the byte ceiling", () => {
  const files = collectAlwaysLoaded();
  const total = files.reduce((sum, f) => sum + f.bytes, 0);
  const breakdown = [...files]
    .sort((a, b) => b.bytes - a.bytes)
    .map((f) => `  ${String(f.bytes).padStart(6)}  ${f.file}`)
    .join("\n");
  ok(
    total <= CEILING_BYTES,
    `always-loaded instructions are ${total} bytes, ceiling is ${CEILING_BYTES}\n${breakdown}`,
  );
});

test("the derived always-loaded set is non-empty and skips path-scoped rules", () => {
  const names = collectAlwaysLoaded().map((f) => f.file);
  ok(names.length > 1, "must find CLAUDE.md and at least one imported rule");
  ok(names.includes("CLAUDE.md"), "must include CLAUDE.md");
  ok(names.includes("rules/workflow.md"), "must include rules/workflow.md");
  ok(!names.includes("rules/adr.md"), "adr.md has paths: and is not imported");
  ok(
    !names.includes("rules/autonomous-lane.md"),
    "autonomous-lane.md has paths: and is not always loaded",
  );
});
