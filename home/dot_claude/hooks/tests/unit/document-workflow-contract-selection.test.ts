import assert from "node:assert/strict";
import { it } from "node:test";
import {
  eligibleCandidates,
  launchRecoveryDecision,
  parseSelectionRequest,
  recheckSelection,
  validateSelectionResponse,
  type Candidate,
  type LaunchRecoveryFacts,
  type LaunchTarget,
  type SelectedResult,
  type SelectionRequest,
} from "../../../../dot_local/share/delegation/selection.ts";

function candidate(change: Partial<Candidate> = {}): Candidate {
  return {
    id: "codex-luna-max",
    via: "native",
    available: true,
    readOnly: true,
    canWrite: false,
    sendAllowed: true,
    evidence: true,
    costMicros: 200,
    ...change,
  };
}

function request(...candidates: Candidate[]): SelectionRequest {
  return { v: 1, operation: "read", candidates };
}

function selected(change: Partial<SelectedResult> = {}): SelectedResult {
  return {
    v: 1,
    status: "selected",
    id: "codex-luna-max",
    via: "native",
    provider: "codex",
    model: "gpt-6-luna",
    effort: "max",
    costKnown: true,
    costCompared: false,
    missingCost: false,
    ...change,
  };
}

function launch(change: Partial<LaunchTarget> = {}): LaunchTarget {
  return {
    id: "codex-luna-max",
    via: "native",
    provider: "codex",
    model: "gpt-6-luna",
    effort: "max",
    operation: "read",
    readOnly: true,
    canWrite: false,
    sendAllowed: true,
    ...change,
  };
}

it("contract XH-5: invalid requests", () => {
  const valid = request(candidate());
  assert.deepEqual(parseSelectionRequest(JSON.stringify(valid)), valid);
  assert.deepEqual(parseSelectionRequest(JSON.stringify(request())), request());
  const entry = valid.candidates[0];
  const invalid: unknown[] = [
    null,
    [],
    {},
    { ...valid, v: 2 },
    { ...valid, operation: "review" },
    { ...valid, command: "spawn" },
    { ...valid, candidates: {} },
    { ...valid, candidates: [entry, entry] },
    ...[
      { id: "unknown" },
      { via: "shell" },
      { available: "true" },
      { readOnly: 1 },
      { canWrite: "false" },
      { sendAllowed: undefined },
      { evidence: {} },
      { canWrite: true },
      { costMicros: -1 },
      { costMicros: 1.1 },
      { costMicros: Number.MAX_SAFE_INTEGER + 1 },
      { costMicros: "0" },
      { launch: "command" },
    ].map((change) => ({ ...valid, candidates: [{ ...entry, ...change }] })),
  ];
  for (const value of invalid)
    assert.equal(parseSelectionRequest(JSON.stringify(value)), null);
  for (const text of [
    "ordinary recommendation",
    `${JSON.stringify(valid)}\n${JSON.stringify(valid)}`,
    `{invalid:${"secret".repeat(12_000)}}`,
    `${" ".repeat(64 * 1024)}${JSON.stringify(valid)}`,
    `${"あ".repeat(22_000)}${JSON.stringify(valid)}`,
  ])
    assert.equal(parseSelectionRequest(text), null);
  for (const costMicros of [null, 0, Number.MAX_SAFE_INTEGER]) {
    const input = request(candidate({ costMicros }));
    assert.deepEqual(parseSelectionRequest(JSON.stringify(input)), input);
  }
  assert.notEqual(
    parseSelectionRequest(
      JSON.stringify(request(candidate(), candidate({ via: "casm" }))),
    ),
    null,
  );
});

it("contract XH-5: required capabilities", () => {
  const read = candidate();
  for (const field of ["available", "readOnly", "sendAllowed"] as const)
    for (const value of [false, null])
      assert.deepEqual(
        eligibleCandidates(
          request(candidate({ [field]: value })),
          "codex",
          "impl",
        ),
        [],
      );
  for (const canWrite of [true, null])
    assert.deepEqual(
      eligibleCandidates(request(candidate({ canWrite })), "codex", "impl"),
      [],
    );
  assert.deepEqual(eligibleCandidates(request(read), "codex", "review"), [
    read,
  ]);
  for (const evidence of [false, null]) {
    const noProof = candidate({ evidence });
    assert.deepEqual(
      eligibleCandidates(request(noProof), "codex", "review"),
      [],
    );
    assert.deepEqual(eligibleCandidates(request(noProof), "codex", "impl"), [
      noProof,
    ]);
  }
  const write = candidate({ readOnly: false, canWrite: true });
  const writing: SelectionRequest = { ...request(write), operation: "write" };
  assert.deepEqual(eligibleCandidates(writing, "codex", "impl"), [write]);
  assert.deepEqual(eligibleCandidates(writing, "codex", "review"), []);
  assert.deepEqual(
    eligibleCandidates({ ...writing, candidates: [read] }, "codex", "impl"),
    [],
  );
  const nativeSonnet = candidate({ id: "sonnet" });
  const casmSonnet = candidate({ id: "sonnet", via: "casm" });
  const casmCodex = candidate({ via: "casm" });
  const pool = request(read, nativeSonnet, casmSonnet, casmCodex);
  assert.deepEqual(eligibleCandidates(pool, "claude", "impl"), [
    nativeSonnet,
    casmCodex,
  ]);
  assert.deepEqual(eligibleCandidates(pool, "codex", "impl"), [
    read,
    casmCodex,
  ]);
});

it("contract XH-5: selected responses", () => {
  const input = request(candidate());
  const result = selected();
  const validate = (value: unknown, excluded?: ReadonlySet<string>) =>
    validateSelectionResponse(
      JSON.stringify(value),
      input,
      "codex",
      "impl",
      excluded,
    );
  assert.deepEqual(validate(result), result);
  assert.equal(validate(result, new Set(["codex"])), null);
  assert.equal(validate(result, new Set(["codex-luna-max"])), null);
  for (const value of [
    { v: 1, status: "no-candidate" },
    { v: 1, status: "wait", reason: "unknown" },
    { ...result, v: 2 },
    { ...result, status: "recommend" },
    { ...result, id: "codex-terra" },
    { ...result, via: "casm" },
    { ...result, provider: "claude" },
    { ...result, model: "other-model" },
    { ...result, effort: "high" },
    { ...result, launch: "spawn" },
    { ...result, costKnown: false },
    { ...result, costCompared: "false" },
    { ...result, missingCost: null },
    { ...result, costCompared: true, missingCost: true },
  ])
    assert.equal(validate(value), null);
  assert.equal(
    validateSelectionResponse("codex Luna max", input, "codex", "impl"),
    null,
  );
  assert.equal(
    validateSelectionResponse(
      JSON.stringify(result),
      request(candidate({ sendAllowed: false })),
      "codex",
      "impl",
    ),
    null,
  );
  const missing = request(candidate({ costMicros: null }));
  const unknownCost = selected({ costKnown: false, missingCost: true });
  assert.deepEqual(
    validateSelectionResponse(
      JSON.stringify(unknownCost),
      missing,
      "codex",
      "impl",
    ),
    unknownCost,
  );
  assert.equal(
    validateSelectionResponse(
      JSON.stringify({ ...unknownCost, missingCost: false }),
      missing,
      "codex",
      "impl",
    ),
    null,
  );
});

it("contract XH-5: launch verification", () => {
  const original = request(candidate());
  const result = selected();
  const check = (fresh: SelectionRequest, args = launch()) =>
    recheckSelection(result, original, fresh, "codex", "review", args);
  assert.deepEqual(check(original), candidate());
  for (const change of [
    { available: null },
    { sendAllowed: false },
    { readOnly: false },
    { canWrite: null },
    { evidence: null },
    { via: "casm" as const },
  ])
    assert.equal(check(request(candidate(change))), null);
  for (const change of [
    { id: "codex-terra" as const },
    { via: "casm" as const },
    { provider: "claude" as const },
    { model: "substitute" },
    { effort: "high" },
    { operation: "write" as const },
    { readOnly: false },
    { canWrite: true },
    { sendAllowed: null },
  ])
    assert.equal(check(original, launch(change)), null);
  const write = candidate({ readOnly: false, canWrite: true });
  assert.equal(
    recheckSelection(
      result,
      original,
      { ...request(write), operation: "write" },
      "codex",
      "impl",
      launch({ operation: "write", readOnly: false, canWrite: true }),
    ),
    null,
  );
  assert.equal(
    recheckSelection(
      result,
      original,
      original,
      "codex",
      "review",
      launch(),
      new Set(["codex"]),
    ),
    null,
  );
  assert.deepEqual(
    check(request(candidate({ costMicros: null }))),
    candidate({ costMicros: null }),
  );
});

it("contract XH-5: launch recovery", () => {
  const lost: LaunchRecoveryFacts = {
    request: "sent",
    acceptance: "unknown",
    execution: "unknown",
    registered: true,
  };
  assert.equal(launchRecoveryDecision(lost), "stop");
  assert.equal(launchRecoveryDecision({ ...lost, registered: false }), "stop");
  for (const execution of ["running", "completed"] as const) {
    assert.equal(launchRecoveryDecision({ ...lost, execution }), "follow");
    assert.equal(
      launchRecoveryDecision({ ...lost, execution, registered: false }),
      "stop",
    );
    assert.equal(
      launchRecoveryDecision({ ...lost, execution, acceptance: "rejected" }),
      "stop",
    );
  }
  assert.equal(
    launchRecoveryDecision({ ...lost, acceptance: "accepted" }),
    "follow",
  );
  assert.equal(
    launchRecoveryDecision({ ...lost, acceptance: "rejected" }),
    "reselect",
  );
  assert.equal(
    launchRecoveryDecision({ ...lost, execution: "not-started" }),
    "reselect",
  );
  assert.equal(
    launchRecoveryDecision({
      ...lost,
      acceptance: "accepted",
      execution: "not-started",
    }),
    "stop",
  );
  assert.equal(
    launchRecoveryDecision({ ...lost, request: "not-sent" }),
    "reselect",
  );
  assert.equal(
    launchRecoveryDecision({
      ...lost,
      request: "not-sent",
      execution: "completed",
    }),
    "stop",
  );
});
