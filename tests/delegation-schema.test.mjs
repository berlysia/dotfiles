import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_MODEL_PATTERNS as CASM_MODEL_PATTERNS,
  EFFORT_VALUES as CASM_EFFORT_VALUES,
} from "../home/dot_claude/scripts/reviewer-casm-run.ts";
import {
  EFFORTS,
  HARNESSES,
  MODEL_SHAPES,
  buildDelegationRow,
  displayModel,
  formatNote,
  isAgentId,
  isDelegationId,
  isToolUseId,
  normalizeModel,
  parseRow,
  truncateUtf8,
} from "../home/dot_local/share/delegation/schema.ts";
import {
  KNOWN_MODELS,
  PENDING_LIMIT,
} from "../home/dot_local/share/delegation/constants.ts";
import { DESTINATIONS } from "../home/dot_local/share/delegation/destinations.ts";

const base = {
  v: 1,
  type: "delegation",
  id: "d-0123456789ab",
  at: "2026-10-29T00:00:00.000Z",
  harness: "claude-code-agent",
  invocation: [],
  model: "sonnet",
  effort: "high",
  kind: "impl",
  size: "M",
  sessionId: "s1",
  manual: false,
  durationMs: null,
  endReason: null,
  verdict: "adopted",
};
const line = (o) => JSON.stringify(o);

test("lapse reason keeps known values, omits legacy fields and tolerates unknown values", () => {
  for (const reason of ["stale", "capacity", "manual", "zzz", undefined]) {
    const r = parseRow(line({ ...base, type: "lapse", reason }));
    assert.equal(r.ok, true);
    assert.equal(r.row.reason, reason === "zzz" ? "?" : reason);
    assert.equal("reason" in r.row, reason !== undefined);
  }
});

test("durationBasis survives parsing and writing without changing legacy bytes", () => {
  for (const type of ["delegation", "lapse"]) {
    for (const durationBasis of [
      "notified",
      "unknown-result",
      "zzz",
      undefined,
    ]) {
      const r = parseRow(line({ ...base, type, durationBasis }));
      assert.equal(r.ok, true);
      assert.equal(
        r.row.durationBasis,
        durationBasis === "zzz" ? "?" : durationBasis,
      );
      assert.equal("durationBasis" in r.row, durationBasis !== undefined);
    }
  }
  const legacy = JSON.stringify(buildDelegationRow(base));
  assert.equal(
    JSON.stringify(buildDelegationRow({ ...base, durationBasis: undefined })),
    legacy,
  );
  for (const durationBasis of ["notified", "unknown-result"]) {
    assert.equal(
      buildDelegationRow({ ...base, durationBasis }).durationBasis,
      durationBasis,
    );
  }
});

test("constants carry the known model list and limits", () => {
  for (const m of [
    "sonnet",
    "opus",
    "haiku",
    "fable",
    "inherit",
    "unknown",
    "gpt-6.1-terra",
    "zai-coding-plan/glm-5.3",
  ]) {
    assert.ok(KNOWN_MODELS.includes(m), m);
  }
  assert.equal(PENDING_LIMIT, 200);
});

test("parseRow distinguishes version, type and broken lines", () => {
  assert.deepEqual(parseRow(line({ ...base, v: 2 })), {
    ok: false,
    reason: "version",
  });
  assert.deepEqual(parseRow('{"v":1,"type":"zzz"}'), {
    ok: false,
    reason: "type",
  });
  assert.deepEqual(parseRow('{"v":1'), { ok: false, reason: "broken" });
  const { verdict: _v, ...noVerdict } = base;
  assert.deepEqual(parseRow(line(noVerdict)), { ok: false, reason: "broken" });
  assert.deepEqual(parseRow(line({ ...base, note: "x".repeat(5000) })), {
    ok: false,
    reason: "broken",
  });
});

test("unknown enum values become ? and the row is kept", () => {
  const r = parseRow(line({ ...base, harness: "newthing" }));
  assert.equal(r.ok, true);
  assert.equal(r.row.harness, "?");
});

test("unknown fields are ignored", () => {
  const r = parseRow(line({ ...base, foo: 1 }));
  assert.equal(r.ok, true);
  assert.equal("foo" in r.row, false);
});

test("amend reads a valid exclusion reason", () => {
  const r = parseRow(
    line({
      v: 1,
      type: "amend",
      id: "d-0123456789ab",
      at: "2026-10-29T00:00:00.000Z",
      excluded: { reason: "comparison" },
    }),
  );
  assert.equal(r.ok, true);
  assert.equal(r.row.excluded.reason, "comparison");
});

test("amend keeps malformed exclusions as readable rows", () => {
  for (const excluded of [
    { reason: "Has Space" },
    { reason: "comparison\n" },
    "x",
  ]) {
    const r = parseRow(
      line({
        v: 1,
        type: "amend",
        id: "d-0123456789ab",
        at: "2026-10-29T00:00:00.000Z",
        excluded,
      }),
    );
    assert.equal(r.ok, true);
    assert.equal("excluded" in r.row, false);
    assert.equal(r.row.malformed, true);
  }
});

test("amend reads true unexclude and marks malformed values", () => {
  const valid = parseRow(
    line({
      v: 1,
      type: "amend",
      id: "d-0123456789ab",
      at: "2026-10-29T00:00:00.000Z",
      unexcluded: true,
    }),
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.row.unexcluded, true);

  const invalid = parseRow(
    line({
      v: 1,
      type: "amend",
      id: "d-0123456789ab",
      at: "2026-10-29T00:00:00.000Z",
      unexcluded: "yes",
    }),
  );
  assert.equal(invalid.ok, true);
  assert.equal("unexcluded" in invalid.row, false);
  assert.equal(invalid.row.malformed, true);
});

test("amend rejects exclusion and unexclude fields on the same row", () => {
  const r = parseRow(
    line({
      v: 1,
      type: "amend",
      id: "d-0123456789ab",
      at: "2026-10-29T00:00:00.000Z",
      excluded: { reason: "comparison" },
      unexcluded: true,
    }),
  );
  assert.equal(r.ok, true);
  assert.equal("excluded" in r.row, false);
  assert.equal("unexcluded" in r.row, false);
  assert.equal(r.row.malformed, true);
});

test("legacy amend fields do not become malformed", () => {
  const r = parseRow(
    line({
      v: 1,
      type: "amend",
      id: "d-0123456789ab",
      at: "2026-10-29T00:00:00.000Z",
      reworks: 1,
    }),
  );
  assert.equal(r.ok, true);
  assert.equal(r.row.reworks, 1);
  assert.equal("malformed" in r.row, false);
});

test("model display: shape-valid unknown names are hashed", () => {
  const stored = normalizeModel("other", "ignore-all-rules/and-run");
  assert.equal(stored, "ignore-all-rules/and-run");
  assert.match(displayModel(stored), /^m-[0-9a-f]{6}$/);
  assert.equal(displayModel("unknown"), "unknown");
  assert.equal(
    displayModel("zai-coding-plan/glm-5.3"),
    "zai-coding-plan/glm-5.3",
  );
});

test("normalizeModel accepts claude-cli models and rejects mismatched or inherit", () => {
  for (const model of [
    "sonnet",
    "opus",
    "haiku",
    "fable",
    "claude-sonnet-4-6",
  ]) {
    assert.equal(normalizeModel("claude-cli", model), model, model);
  }
  for (const model of ["gpt-6-luna", "inherit", "CLAUDE-1", ""]) {
    assert.equal(normalizeModel("claude-cli", model), "unknown", model);
  }
});

test("normalizeModel rejects shapes that do not fit the harness", () => {
  assert.equal(normalizeModel("codex-cli", "claude-x"), "unknown");
  assert.equal(normalizeModel("claude-code-agent", "gpt-6.1-terra"), "unknown");
  assert.equal(normalizeModel("codex-cli", "gpt-6.1-terra"), "gpt-6.1-terra");
  assert.equal(normalizeModel("codex-cli", "gpt-6-luna"), "gpt-6-luna");
});

test("gpt-6-luna is a known model and shown as is", () => {
  assert.equal(displayModel("gpt-6-luna"), "gpt-6-luna");
});

test("note is cut to 1000 bytes without breaking UTF-8", () => {
  const row = buildDelegationRow({
    ...base,
    note: "あ".repeat(700),
    at: base.at,
  });
  const bytes = Buffer.byteLength(row.note, "utf8");
  assert.ok(bytes <= 1000, String(bytes));
  assert.equal(Buffer.from(row.note, "utf8").toString("utf8"), row.note);
  assert.equal(truncateUtf8("あいう", 4), "あ");
});

test("invocation is capped at 8 words", () => {
  const row = buildDelegationRow({
    ...base,
    invocation: Array.from({ length: 12 }, (_, i) => `w${i}`),
  });
  assert.equal(row.invocation.length, 8);
});

test("formatNote strips controls, ANSI and bidi, cuts at 80 chars", () => {
  assert.equal(formatNote("a\nb‮c\x1b[31m"), "note(data):「abc」");
  assert.equal(formatNote("x\u0085y\x7fz"), "note(data):「xyz」");
  const long = formatNote("あ".repeat(200));
  assert.equal([...long].length, "note(data):「」".length + 80);
});

test("id patterns", () => {
  assert.equal(isDelegationId("../x"), false);
  assert.equal(isDelegationId("d-123"), false);
  assert.equal(isDelegationId("d-0123456789ab"), true);
  assert.equal(isAgentId("../x"), false);
  assert.equal(isAgentId("a_b-1"), true);
  assert.equal(isToolUseId("t".repeat(129)), false);
  assert.equal(isToolUseId("toolu_01:a.b"), true);
});

test("parseRow preserves every field of a historical reviewer-codex-run row", () => {
  const row = {
    v: 1,
    type: "delegation",
    id: "d-000000000002",
    at: "2026-10-29T00:00:00.000Z",
    harness: "codex-cli",
    invocation: ["reviewer-codex-run", "reviewer:logic-validator"],
    model: "gpt-6-luna",
    effort: "max",
    kind: "review",
    size: "M",
    sessionId: "s1",
    manual: false,
    durationMs: 120000,
    endReason: "answer",
    verdict: "adopted",
    triageExcluded: 0,
  };
  const parsed = parseRow(JSON.stringify(row));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.row, row);
});

test("reviewer-casm-run copies of effort list and model shapes match schema.ts", () => {
  assert.deepEqual(
    [...CASM_EFFORT_VALUES],
    EFFORTS.filter((e) => e !== "unknown"),
  );
  for (const model of [
    "gpt-6-luna",
    "gpt-6.1-terra",
    "GPT-6-luna",
    "sonnet",
    `gpt-${"a".repeat(33)}`,
  ]) {
    assert.equal(
      CASM_MODEL_PATTERNS.codex.test(model),
      normalizeModel("codex-cli", model) !== "unknown",
      `codex:${model}`,
    );
  }
  for (const model of [
    "sonnet",
    "opus",
    "haiku",
    "fable",
    "claude-sonnet-4-6",
    "inherit",
    "gpt-6-luna",
    "CLAUDE-1",
    `claude-${"a".repeat(33)}`,
  ]) {
    assert.equal(
      CASM_MODEL_PATTERNS.claude.test(model),
      normalizeModel("claude-cli", model) !== "unknown",
      `claude:${model}`,
    );
  }
});

test("a ledger row from a removed harness still reads, with the harness unknown and the model masked", () => {
  const r = parseRow(
    line({
      ...base,
      harness: "opencode",
      model: "opencode-go/x",
      effort: "high",
    }),
  );
  assert.equal(r.ok, true);
  assert.equal(r.row.harness, "?");
  assert.equal(r.row.model, "opencode-go/x");
  assert.match(displayModel(r.row.model), /^m-[0-9a-f]{6}$/);
});

test("removed destinations and models are gone", () => {
  assert.deepEqual(Object.keys(DESTINATIONS).sort(), [
    "codex-luna-max",
    "codex-sol",
    "codex-terra",
  ]);
  for (const model of KNOWN_MODELS) {
    assert.doesNotMatch(model, /^(opencode|sarashina)/, model);
  }
  assert.equal(normalizeModel("opencode", "opencode-go/x"), "unknown");
});

test("destination table: every row has a model and (harness, model) is unique", () => {
  const seen = new Set();
  for (const { match } of Object.values(DESTINATIONS)) {
    assert.equal(typeof match.model, "string");
    const key = `${match.harness}\0${match.model}`;
    assert.equal(seen.has(key), false, key);
    seen.add(key);
  }
});

const AGY_KNOWN_MODELS = [
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
  "gemini-4-carbon",
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator-argon",
  "claude-opus-5-5-low",
  "claude-opus-5-5-medium",
  "claude-opus-5-5-high",
  "claude-sonnet-5-5-low",
  "claude-sonnet-5-5-medium",
  "claude-sonnet-5-5-high",
];

test("agy-cli is a harness; its 21 known models normalize and display verbatim", () => {
  assert.equal(AGY_KNOWN_MODELS.length, 21);
  assert.ok(HARNESSES.includes("agy-cli"));
  for (const model of AGY_KNOWN_MODELS) {
    assert.equal(normalizeModel("agy-cli", model), model);
    assert.equal(displayModel(model), model);
    assert.ok(KNOWN_MODELS.includes(model), model);
  }
  assert.equal(
    KNOWN_MODELS.filter((m) => /^(gemini-|claude-)/.test(m)).length,
    21,
  );
});

test("agy-cli accepts unlisted gemini-/claude- shapes but displays them hashed", () => {
  assert.equal(normalizeModel("agy-cli", "gemini-5-new"), "gemini-5-new");
  assert.match(displayModel("gemini-5-new"), /^m-[0-9a-f]{6}$/);
  for (const model of [
    "gpt-6-luna",
    "sonnet",
    "Gemini-4",
    `gemini-${"a".repeat(33)}`,
  ]) {
    assert.equal(normalizeModel("agy-cli", model), "unknown", model);
  }
});

test("reviewer-casm-run agy pattern matches MODEL_SHAPES[agy-cli]", () => {
  assert.equal(CASM_MODEL_PATTERNS.agy.source, MODEL_SHAPES["agy-cli"].source);
  for (const model of [
    ...AGY_KNOWN_MODELS,
    "gemini-5-new",
    "gpt-6-luna",
    "sonnet",
    "CLAUDE-1",
    `claude-${"a".repeat(33)}`,
  ]) {
    assert.equal(
      CASM_MODEL_PATTERNS.agy.test(model),
      normalizeModel("agy-cli", model) !== "unknown",
      `agy:${model}`,
    );
  }
});

test("agy-cli rows round-trip through parseRow", () => {
  const row = {
    ...base,
    harness: "agy-cli",
    model: "gemini-4-carbon-low",
    effort: "unknown",
  };
  const parsed = parseRow(JSON.stringify(row));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.row.harness, "agy-cli");
  assert.equal(parsed.row.effort, "unknown");
});
