import assert from "node:assert/strict";
import test from "node:test";
import { INVISIBLE as HOOKS_INVISIBLE } from "../home/dot_claude/hooks/lib/invisible-chars.ts";
import { containsKeyLike as hooksContainsKeyLike } from "../home/dot_claude/hooks/lib/key-like.ts";
import {
  COMPACTION_EXTRA_PATTERNS as HOOKS_COMPACTION_EXTRA,
  sanitize as hooksSanitize,
} from "../home/dot_claude/hooks/lib/redact-secrets.ts";
import {
  computeContentHash,
  parseFrontmatter,
  serializeNote,
} from "../home/dot_local/share/agent-knowledge/core/frontmatter.ts";
import {
  extractWikiLinks,
  lintVaultNotes,
} from "../home/dot_local/share/agent-knowledge/core/lint.ts";
import { keyToRepoSlug } from "../home/dot_local/share/agent-knowledge/core/repo-key.ts";
import {
  INVISIBLE,
  containsKeyLike,
  detectSecret,
  findDisallowedInvisibleChar,
} from "../home/dot_local/share/agent-knowledge/core/security.ts";
import { KnowledgeError } from "../home/dot_local/share/agent-knowledge/core/types.ts";

const VALID_REPO = "github.com/my-org/service-api";
const VALID_SLUG = keyToRepoSlug(VALID_REPO);
const VALID_REL_PATH = `projects/${VALID_SLUG}/domain/auth-flow.md`;

function buildValidRaw(
  overrides: {
    id?: string;
    scope?: string;
    category?: string;
    status?: string;
    supersededBy?: string;
    retiredReason?: string;
    repo?: string;
    verifiedCommit?: string;
    paths?: string[];
    extraLines?: string[];
    body?: string;
    schemaLine?: string | null;
  } = {},
): string {
  const lines: string[] = ["---"];
  if (overrides.schemaLine !== null) {
    lines.push(overrides.schemaLine ?? "schema_version: 1");
  }
  lines.push(
    `id: ${overrides.id ?? "auth-flow"}`,
    `title: "Auth Flow Overview"`,
    `scope: ${overrides.scope ?? `project:${VALID_REPO}`}`,
    `category: ${overrides.category ?? "domain"}`,
    `status: ${overrides.status ?? "active"}`,
    "decay_profile: medium",
    "created: 2026-12-01",
    "updated: 2026-12-01",
    "verified_at: 2026-12-01",
  );
  if (overrides.supersededBy !== undefined) {
    lines.push(`superseded_by: ${overrides.supersededBy}`);
  }
  if (overrides.retiredReason !== undefined) {
    lines.push(`retired_reason: ${overrides.retiredReason}`);
  }
  lines.push("tags:", "  - auth", "  - security");
  lines.push(
    "related_targets:",
    `  - repo: ${overrides.repo ?? VALID_REPO}`,
    `    verified_commit: ${overrides.verifiedCommit ?? "1234abc"}`,
    "    paths:",
    ...(overrides.paths ?? ["src/auth.ts"]).map((p) => `      - ${p}`),
  );
  if (overrides.extraLines) {
    lines.push(...overrides.extraLines);
  }
  lines.push("---", overrides.body ?? "# Overview\n\nAuth details.\n");
  return lines.join("\n");
}

test("contract AK-3: lint rejects schema, scope-path mismatch, cycle, symlinks, invisible chars, secrets, and oversized docs", () => {
  // Valid active note passes
  const clean = lintVaultNotes([
    { relPath: VALID_REL_PATH, raw: buildValidRaw() },
  ]);
  assert.deepEqual(clean.issues, []);

  // pitfall category rejected
  const pitfall = lintVaultNotes([
    {
      relPath: `projects/${VALID_SLUG}/pitfalls/auth-flow.md`,
      raw: buildValidRaw({ category: "pitfall" }),
    },
  ]);
  assert.ok(pitfall.issues.some((i) => i.code === "invalid-category"));

  // related_targets[].repo short alias rejected
  const shortAlias = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({ repo: "short-alias" }),
    },
  ]);
  assert.ok(shortAlias.issues.some((i) => i.code === "invalid-target-repo"));

  // draft allowed ONLY in 95_thinking/ with category: thinking
  const okDraft = lintVaultNotes([
    {
      relPath: "95_thinking/cache-idea.md",
      raw: buildValidRaw({
        id: "cache-idea",
        category: "thinking",
        status: "draft",
      }),
    },
  ]);
  assert.deepEqual(okDraft.issues, []);

  const badDraft = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({ category: "domain", status: "draft" }),
    },
  ]);
  assert.ok(badDraft.issues.some((i) => i.code === "invalid-status-category"));

  // Non-thinking note placed under 95_thinking/ rejected
  const wrongThinkingDir = lintVaultNotes([
    {
      relPath: "95_thinking/auth-flow.md",
      raw: buildValidRaw({ category: "domain", status: "active" }),
    },
  ]);
  assert.ok(
    wrongThinkingDir.issues.some((i) => i.code === "invalid-thinking-dir-note"),
  );

  // Cyclic superseded_by & broken superseded_by
  const cycleVault = lintVaultNotes([
    {
      relPath: `99_archive/projects/${VALID_SLUG}/domain/doc-a.md`,
      raw: buildValidRaw({
        id: "doc-a",
        status: "superseded",
        supersededBy: "doc-b",
      }),
    },
    {
      relPath: `99_archive/projects/${VALID_SLUG}/domain/doc-b.md`,
      raw: buildValidRaw({
        id: "doc-b",
        status: "superseded",
        supersededBy: "doc-a",
      }),
    },
    {
      relPath: `99_archive/projects/${VALID_SLUG}/domain/doc-c.md`,
      raw: buildValidRaw({
        id: "doc-c",
        status: "superseded",
        supersededBy: "missing-target",
      }),
    },
  ]);
  assert.ok(cycleVault.issues.some((i) => i.code === "cyclic-superseded-by"));
  assert.ok(cycleVault.issues.some((i) => i.code === "broken-superseded-by"));

  // Duplicate IDs across active and archive
  const dupVault = lintVaultNotes([
    { relPath: VALID_REL_PATH, raw: buildValidRaw() },
    {
      relPath: `99_archive/groups/core/domain/auth-flow.md`,
      raw: buildValidRaw({
        scope: "group:core",
        status: "retired",
        retiredReason: "old version",
      }),
    },
  ]);
  assert.equal(
    dupVault.issues.filter((i) => i.code === "duplicate-id").length,
    2,
  );

  // Invisible char, secret, key-like, oversized block (>8192 bytes or >150 lines), oversized body (>65536 bytes)
  const badInvisible = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({ body: "contains zero\u200bwidth\n" }),
    },
  ]);
  assert.ok(badInvisible.issues.some((i) => i.code === "invisible-char"));

  const badSecret = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({
        body: `token is ${["ghp", "1234567890abcdefghij1234"].join("_")}\n`,
      }),
    },
  ]);
  assert.ok(badSecret.issues.some((i) => i.code === "secret-pattern"));

  const badKeyLike = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({ body: "AbCdEfGhIjKlMnOpQrStUvWxYz012345\n" }),
    },
  ]);
  assert.ok(badKeyLike.issues.some((i) => i.code === "key-like-token"));

  const bigCodeBytes = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({
        body: `\`\`\`txt\n${"a".repeat(8200)}\n\`\`\`\n`,
      }),
    },
  ]);
  assert.ok(bigCodeBytes.issues.some((i) => i.code === "oversized-code-block"));

  const bigCodeLines = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({
        body: `\`\`\`txt\n${Array.from({ length: 151 }, () => "line").join("\n")}\n\`\`\`\n`,
      }),
    },
  ]);
  assert.ok(bigCodeLines.issues.some((i) => i.code === "oversized-code-block"));

  const bigBody = lintVaultNotes([
    {
      relPath: VALID_REL_PATH,
      raw: buildValidRaw({ body: "x ".repeat(33_000) }),
    },
  ]);
  assert.ok(bigBody.issues.some((i) => i.code === "body-too-large"));
});

test("frontmatter strict subset rejects unsupported YAML and preserves extraScalars", () => {
  // schema_version: 2 rejected
  assert.throws(
    () => parseFrontmatter(buildValidRaw({ schemaLine: "schema_version: 2" })),
    KnowledgeError,
  );
  // schema_version omitted -> defaults to 1, unknown scalars preserved across roundtrip
  const omittedSchemaRaw = buildValidRaw({
    schemaLine: null,
    extraLines: [
      'owner_team: "core"',
      "review_priority: 2",
      "legacy_flag: true",
      "optional_note: null",
      'numeric_string: "007"',
    ],
  });
  const parsed = parseFrontmatter(omittedSchemaRaw);
  assert.equal(parsed.frontmatter.schema_version, 1);
  assert.deepEqual(parsed.frontmatter.extraScalars, [
    ["owner_team", "core"],
    ["review_priority", 2],
    ["legacy_flag", true],
    ["optional_note", null],
    ["numeric_string", "007"],
  ]);

  const reserialized = serializeNote(parsed.frontmatter, parsed.body);
  assert.ok(reserialized.includes("schema_version: 1"));
  assert.ok(reserialized.includes("owner_team: core"));
  const roundTripped = parseFrontmatter(reserialized);
  assert.deepEqual(roundTripped.frontmatter, parsed.frontmatter);
  assert.equal(roundTripped.body, parsed.body);

  // CRLF normalized cleanly
  const crlf = buildValidRaw().replace(/\n/g, "\r\n");
  assert.equal(computeContentHash(crlf), computeContentHash(buildValidRaw()));
  assert.equal(parseFrontmatter(crlf).frontmatter.id, "auth-flow");

  // Unknown nested YAML, tabs, duplicate keys, anchors, merge keys all fail closed
  const malformedCases = [
    buildValidRaw({ extraLines: ["nested_map:", "  child: 1"] }),
    buildValidRaw({ extraLines: ["\tindented: 1"] }),
    buildValidRaw({ extraLines: ["id: duplicate-id"] }),
    buildValidRaw({ extraLines: ["anchor: &a foo"] }),
    buildValidRaw({ extraLines: ["alias: *a"] }),
    buildValidRaw({ extraLines: ["<<: *base"] }),
    buildValidRaw({ extraLines: ["flow_map: { a: 1 }"] }),
    buildValidRaw({ extraLines: ["block_scalar: |"] }),
  ];
  for (const malformed of malformedCases) {
    assert.throws(() => parseFrontmatter(malformed), KnowledgeError);
  }
});

test("wikilinks skip inline code and fenced code blocks", () => {
  const body = [
    "See [[valid-target]] and `[[ignored-inline]]`.",
    "```md",
    "[[ignored-fenced]]",
    "```",
    "And [[missing-target]].",
  ].join("\n");
  assert.deepEqual(extractWikiLinks(body), ["valid-target", "missing-target"]);

  const vault = lintVaultNotes([
    { relPath: VALID_REL_PATH, raw: buildValidRaw({ body }) },
    {
      relPath: `projects/${VALID_SLUG}/domain/valid-target.md`,
      raw: buildValidRaw({ id: "valid-target", body: "Target.\n" }),
    },
  ]);
  const broken = vault.issues.filter((i) => i.code === "broken-wikilink");
  assert.equal(broken.length, 1);
  assert.match(broken[0]?.message ?? "", /missing-target/);
});

test("security parity matches dotfiles invisible-chars, redact-secrets, and key-like libraries", () => {
  const samples = [
    "normal clean text 123",
    "zero\u200bwidth",
    "bidi\u202eoverride",
    "control\u0007bell",
    "tab\tand\nnewline",
    ["ghp", "1234567890abcdefghij1234"].join("_"),
    ["AKIA", "1234567890ABCDEF"].join(""),
    ["sk", "ant", "abcdefghijklmnopqrstuvwxyz12"].join("-"),
    ["api", "key=supersecretvalue12345"].join("_"),
    "AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ];

  for (const sample of samples) {
    // Invisible chars parity (strip newlines/tabs mismatch check)
    const hookStripped = sample.replace(HOOKS_INVISIBLE, (ch) =>
      ch === "\n" || ch === "\t" ? ch : "",
    );
    const expectedHasInvisible = hookStripped !== sample;
    assert.equal(
      findDisallowedInvisibleChar(sample, { allowNewlines: true }) !== null,
      expectedHasInvisible,
      `INVISIBLE mismatch on ${JSON.stringify(sample)}`,
    );

    // key-like parity
    assert.equal(
      containsKeyLike(sample),
      hooksContainsKeyLike(sample),
      `containsKeyLike mismatch on ${sample}`,
    );

    // redact-secrets parity
    const hookHit =
      hooksSanitize(sample, HOOKS_COMPACTION_EXTRA).hits > 0 ||
      hooksContainsKeyLike(sample);
    assert.equal(
      detectSecret(sample) !== null,
      hookHit,
      `detectSecret mismatch on ${sample}`,
    );
  }
  assert.equal(INVISIBLE.source.length > 0, true);
});
