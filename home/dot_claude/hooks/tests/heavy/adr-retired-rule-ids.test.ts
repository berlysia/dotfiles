// Retired ADR rule IDs stay retired: adr-authoring.md lists them on a
// `廃番:` line, and none of them may come back as a rule or as a row of the
// enforcement table (ADR-authoring: "消した ID を別の規則に使わない").
import { deepEqual, ok } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseEnforcementTable,
  parseRuleIds,
} from "../support/doc-structure-checks.ts";

const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);
const AUTHORING_PATH = ".skills/adr-session/references/adr-authoring.md";
const MIGRATION_PATH =
  ".skills/document-workflow-reference/references/record-migration.md";

function readRepoFile(path: string): string {
  return readFileSync(join(repoRoot, path), "utf-8");
}

function parseRetiredIds(text: string): string[] {
  const line = text.split("\n").find((l) => l.startsWith("廃番:"));
  if (line === undefined) return [];
  return [...line.matchAll(/ADR-[A-Z]\d+/g)].map((m) => m[0]);
}

test("retired rule IDs: listed, not redefined, not in the enforcement table", () => {
  const authoring = readRepoFile(AUTHORING_PATH);
  const retired = parseRetiredIds(authoring);
  ok(retired.length > 0, "expected a 廃番: line listing retired IDs");
  const defined = new Set(parseRuleIds(authoring));
  const tableIds = new Set(
    parseEnforcementTable(readRepoFile(MIGRATION_PATH)).map((row) => row.id),
  );
  deepEqual(
    retired.filter((id) => defined.has(id)),
    [],
    "retired IDs must not be defined as rules",
  );
  deepEqual(
    retired.filter((id) => tableIds.has(id)),
    [],
    "retired IDs must not be in the enforcement table",
  );
});
