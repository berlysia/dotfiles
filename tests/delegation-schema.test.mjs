import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_MODEL_PATTERNS as CASM_MODEL_PATTERNS,
  EFFORT_VALUES as CASM_EFFORT_VALUES,
} from "../home/dot_claude/scripts/reviewer-casm-run.ts";
import {
  EFFORTS,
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
  EXPOSURES,
  isExposure,
  offloadAgentName,
} from "../home/dot_local/share/delegation/constants.ts";
import {
  DESTINATIONS,
  FREE_DESTINATIONS,
  allowedAuthProviders,
  effectiveExposure,
  exposureAllows,
  privateOkModels,
  sendsOutModels,
} from "../home/dot_local/share/delegation/destinations.ts";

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
  const stored = normalizeModel("opencode", "ignore-all-rules/and-run");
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

test("sarashina model is kept as is, known, and not mixed with GLM", () => {
  const model = "sarashina/sarashina3.2-mini-thinking";
  assert.equal(normalizeModel("opencode", model), model);
  assert.equal(displayModel(model), model);
  assert.ok(KNOWN_MODELS.includes(model));
});

test("opencode-go models are kept as is, known, and shown verbatim", () => {
  for (const model of [
    "opencode-go/kimi-k2.7-code",
    "opencode-go/glm-5.3-flash",
    "opencode-go/deepseek-v4.1-flash",
  ]) {
    assert.equal(normalizeModel("opencode", model), model);
    assert.equal(displayModel(model), model);
    assert.ok(KNOWN_MODELS.includes(model));
    assert.doesNotMatch(displayModel(model), /^m-/);
  }
  assert.equal(DESTINATIONS["opencode-go-kimi"].provider, "opencode-go");
  assert.equal(DESTINATIONS["opencode-go-flash"].provider, "opencode-go");
  const deepseek = DESTINATIONS["opencode-go-deepseek"];
  assert.equal(deepseek.provider, "opencode-go");
  assert.equal(deepseek.match.model, "opencode-go/deepseek-v4.1-flash");
  assert.equal(deepseek.match.effort, "high");
  assert.equal(deepseek.variant, "high");
  assert.equal(deepseek.label, "opencode-go deepseek");
  assert.equal(deepseek.sendsOut, true);
  assert.equal(deepseek.reviewOk, false);
  assert.match(
    deepseek.display,
    /--model opencode-go\/deepseek-v4\.1-flash --variant high --brief-file/,
  );
  assert.doesNotMatch(DESTINATIONS["opencode-go-flash"].display, /--variant/);
});

test("offloadAgentName: write picks the edit agent", () => {
  assert.equal(offloadAgentName(false), "worktree-read");
  assert.equal(offloadAgentName(true), "worktree-edit");
});

test("isExposure accepts exactly the three lowercase values", () => {
  assert.deepEqual([...EXPOSURES], ["closed", "private-ok", "external-ok"]);
  assert.equal(isExposure("closed"), true);
  assert.equal(isExposure("private-ok"), true);
  assert.equal(isExposure("external-ok"), true);
  for (const v of ["Closed", "Private-ok", "", "public"]) {
    assert.equal(isExposure(v), false);
  }
});

const SENDING_ROWS = [
  ...Object.values(DESTINATIONS).filter((d) => d.sendsOut),
  ...FREE_DESTINATIONS,
];

test("privateOk is a boolean on every row and true only for the Go rows", () => {
  const all = [...Object.values(DESTINATIONS), ...FREE_DESTINATIONS];
  for (const d of all) assert.equal(typeof d.privateOk, "boolean", d.name);
  assert.deepEqual(
    all
      .filter((d) => d.privateOk)
      .map((d) => d.name)
      .sort(),
    [
      "opencode-go-deepseek",
      "opencode-go-flash",
      "opencode-go-kimi",
      "opencode-go-luna",
    ],
  );
});

test("reviewOk is a boolean and false on every row", () => {
  const all = [...Object.values(DESTINATIONS), ...FREE_DESTINATIONS];
  for (const d of all) assert.equal(typeof d.reviewOk, "boolean", d.name);
  assert.deepEqual(
    all.filter((d) => d.reviewOk).map((d) => d.name),
    [],
  );
});

test("effectiveExposure: review is private-ok only when asked, anything else closed; other kinds keep theirs", () => {
  assert.equal(effectiveExposure("review", "private-ok"), "private-ok");
  for (const v of ["external-ok", "closed", undefined, null, "public", ""]) {
    assert.equal(effectiveExposure("review", v), "closed", String(v));
  }
  for (const kind of ["impl", "research", "mechanical"]) {
    assert.equal(effectiveExposure(kind, "private-ok"), "private-ok");
    assert.equal(effectiveExposure(kind, "external-ok"), "external-ok");
    assert.equal(effectiveExposure(kind, "closed"), "closed");
    assert.equal(effectiveExposure(kind, undefined), "closed");
    assert.equal(effectiveExposure(kind, "public"), "closed");
  }
});

test("privateOkModels: exactly the Go models", () => {
  assert.deepEqual(privateOkModels().sort(), [
    "opencode-go/deepseek-v4.1-flash",
    "opencode-go/glm-5.3-flash",
    "opencode-go/gpt-6-luna",
    "opencode-go/kimi-k2.7-code",
  ]);
});

test("exposureAllows: every sending row x 3 exposures", () => {
  const allowedAt = (exposure) =>
    SENDING_ROWS.filter((d) => exposureAllows(exposure, d))
      .map((d) => d.name)
      .sort();
  assert.deepEqual(allowedAt("closed"), []);
  assert.deepEqual(allowedAt("private-ok"), [
    "opencode-go-deepseek",
    "opencode-go-flash",
    "opencode-go-kimi",
    "opencode-go-luna",
  ]);
  assert.deepEqual(allowedAt("external-ok"), [
    "opencode-free-deepseek",
    "opencode-free-glm",
    "opencode-go-deepseek",
    "opencode-go-flash",
    "opencode-go-kimi",
    "opencode-go-luna",
    "sarashina-mini",
  ]);
});

test("exposureAllows: an unknown exposure is refused", () => {
  const row = DESTINATIONS["opencode-go-kimi"];
  for (const v of ["public", undefined, null, "Private-ok", ""]) {
    assert.equal(exposureAllows(v, row), false);
  }
});

test("privateOkModels throws on a table with privateOk but not sendsOut, or without a model", () => {
  const good = {
    name: "a",
    sendsOut: true,
    privateOk: true,
    match: { model: "p/a" },
  };
  assert.deepEqual(privateOkModels([good]), ["p/a"]);
  assert.throws(() =>
    privateOkModels([
      good,
      { name: "b", sendsOut: false, privateOk: true, match: { model: "p/b" } },
    ]),
  );
  assert.throws(() =>
    privateOkModels([
      good,
      { name: "c", sendsOut: true, privateOk: true, match: {} },
    ]),
  );
});

test("free opencode models are shown verbatim and survive normalizeModel", () => {
  for (const m of [
    "opencode/deepseek-v4.1-flash-free",
    "opencode/glm-5.3-flash-free",
  ]) {
    assert.equal(displayModel(m), m);
    assert.equal(normalizeModel("opencode", m), m);
  }
  assert.equal(normalizeModel("opencode", "OpenCode/x"), "unknown");
});

test("FREE_DESTINATIONS: sends out, opencode harness, model passes normalizeModel", () => {
  for (const d of FREE_DESTINATIONS) {
    assert.equal(d.sendsOut, true);
    assert.equal(d.match.harness, "opencode");
    assert.equal(normalizeModel(d.match.harness, d.match.model), d.match.model);
  }
});

test("sendsOutModels: the sendsOut rows of both tables, sorted, no codex", () => {
  assert.deepEqual(sendsOutModels(), [
    "opencode-go/deepseek-v4.1-flash",
    "opencode-go/glm-5.3-flash",
    "opencode-go/gpt-6-luna",
    "opencode-go/kimi-k2.7-code",
    "opencode/deepseek-v4.1-flash-free",
    "opencode/glm-5.3-flash-free",
    "sarashina/sarashina3.2-mini-thinking",
  ]);
});

test("allowedAuthProviders: the part before the first slash, sorted, unique", () => {
  assert.deepEqual(allowedAuthProviders(), [
    "opencode",
    "opencode-go",
    "sarashina",
  ]);
});

test("sarashina model passes normalizeModel and is displayed verbatim", () => {
  const m = DESTINATIONS["sarashina-mini"].match.model;
  assert.equal(normalizeModel("opencode", m), m);
  assert.doesNotMatch(displayModel(m), /^m-/);
});

test("destination tables: every row has a model and (harness, model) is unique", () => {
  const rows = [
    ...Object.values(DESTINATIONS).map((d) => d.match),
    ...FREE_DESTINATIONS.map((d) => d.match),
  ];
  const seen = new Set();
  for (const match of rows) {
    assert.equal(typeof match.model, "string");
    const key = `${match.harness}\0${match.model}`;
    assert.equal(seen.has(key), false, key);
    seen.add(key);
  }
});
