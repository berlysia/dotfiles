import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  CASM_HEADER_MAX_BYTES,
  CASM_REQUESTS,
  CASM_RUNS,
  casmReviewHeader,
  collectCasmReviewRuns,
  parseCasmRequests,
  parseCasmRuns,
  sealCasmRequest,
  type CasmReviewRequest,
} from "../../lib/workflow-casm.ts";

const ROOT = "/repo";
const WF_DIR = "/repo/.tmp/sessions/abcd1234";
const DOC = `${WF_DIR}/spec.md`;
const BASELINE = "2026-11-30T01:00:00.000Z";
const REQ_AT = "2026-11-30T01:00:01.000Z";
const STARTED = "2026-11-30T01:00:02.000Z";
const FINISHED = "2026-11-30T01:00:10.000Z";
const NONCE = "a".repeat(32);
const SHA = "b".repeat(64);
const SHA_OTHER = "c".repeat(64);

function makeReq(
  overrides: Partial<CasmReviewRequest> = {},
): CasmReviewRequest {
  return {
    wfDir: WF_DIR,
    session: "sess-1",
    doc: DOC,
    round: 1,
    reviewer: "logic-validator",
    baseline: BASELINE,
    nonce: NONCE,
    at: REQ_AT,
    ...overrides,
  };
}

function makeSession(overrides: Record<string, unknown> = {}) {
  const req = makeReq();
  return {
    schemaVersion: 1,
    handle: "codex:native-1",
    aliases: [
      "codex:casm-11111111-1111-4111-8111-111111111111",
      "codex:native-1",
    ],
    agent: "codex",
    nativeId: "native-1",
    status: "done",
    result: "指摘事項を確認した。\nverdict: pass",
    reason: null,
    cwd: ROOT,
    model: null,
    effort: "high",
    startedAt: STARTED,
    finishedAt: FINISHED,
    turns: [
      {
        status: "done",
        reason: null,
        startedAt: STARTED,
        finishedAt: FINISHED,
        promptSha256: SHA,
        promptFirstLine: casmReviewHeader(req),
      },
    ],
    board: {
      access: "none",
      id: null,
      tainted: false,
      written: 0,
      rejected: 0,
      reason: null,
    },
    mode: "read-only",
    worktree: null,
    ...overrides,
  };
}

describe("workflow-casm pure helpers", () => {
  it("rejects identical or unresolved native identities while keeping casm IDs separate", () => {
    for (const [sessionId, entry, expected] of [
      ["codex:native-1", makeSession(), 0],
      ["codex:casm-11111111-1111-4111-8111-111111111111", makeSession(), 0],
      [
        "codex:native-1",
        makeSession({ handle: "codex:another", aliases: [] }),
        0,
      ],
      ["claude:native-1", makeSession({ model: "same-model" }), 1],
      ["codex:parent-1", makeSession({ model: "same-model" }), 1],
      ["native-1", makeSession(), 0],
      ["11111111-1111-4111-8111-111111111111", makeSession(), 1],
    ] as const) {
      const req = makeReq({ session: sessionId });
      assert.equal(
        collectCasmReviewRuns({
          probe: { sessions: [entry], supportsContractV1: true },
          requests: [req],
          doc: DOC,
          round: 1,
          sessionId,
          projectRootReal: ROOT,
        }).length,
        expected,
        sessionId,
      );
    }
  });
  it("requires the registered document, role, round and nonce as well as completed execution evidence", () => {
    const req = makeReq({ promptSha256: SHA });
    const valid = makeSession();
    const badRequests = [
      makeReq({ doc: "/other/spec.md" }),
      makeReq({ reviewer: "scope-justification-reviewer" }),
      makeReq({ round: 2 }),
      makeReq({ nonce: "d".repeat(32) }),
      makeReq({ session: "another-session" }),
    ];
    for (const request of badRequests) {
      assert.deepEqual(
        collectCasmReviewRuns({
          probe: { sessions: [valid], supportsContractV1: true },
          requests: [request],
          doc: DOC,
          round: 1,
          sessionId: req.session,
          projectRootReal: ROOT,
        }),
        [],
      );
    }
    for (const entry of [
      makeSession({ status: "failed" }),
      makeSession({ finishedAt: null }),
      makeSession({ finishedAt: BASELINE }),
      makeSession({ startedAt: FINISHED }),
      makeSession({ turns: [{ ...valid.turns[0], status: "running" }] }),
      makeSession({ turns: [{ ...valid.turns[0], finishedAt: null }] }),
      makeSession({ turns: [{ ...valid.turns[0], finishedAt: BASELINE }] }),
      makeSession({ result: null }),
    ]) {
      assert.deepEqual(
        collectCasmReviewRuns({
          probe: { sessions: [entry], supportsContractV1: true },
          requests: [req],
          doc: DOC,
          round: 1,
          sessionId: req.session,
          projectRootReal: ROOT,
        }),
        [],
      );
    }
  });
  it("exports ledger constants and builds deterministic single-source headers", () => {
    assert.equal(CASM_REQUESTS, "reviewer-requests.casm.jsonl");
    assert.equal(CASM_RUNS, "reviewer-runs.casm.jsonl");
    assert.equal(CASM_HEADER_MAX_BYTES, 2048);
    const header = casmReviewHeader({
      doc: DOC,
      round: 2,
      reviewer: "scope-justification-reviewer",
      nonce: NONCE,
    });
    assert.equal(
      header,
      `workflow-review: {"doc":"${DOC}","round":2,"reviewer":"scope-justification-reviewer","nonce":"${NONCE}"}`,
    );
  });

  it("parses and seals requests once across session and hash invariants", () => {
    const req = makeReq();
    const parsedReqs = parseCasmRequests(`${JSON.stringify(req)}\n`);
    assert.equal(parsedReqs.length, 1);

    const sealed1 = sealCasmRequest(parsedReqs, {
      wfDir: WF_DIR,
      session: "sess-1",
      doc: DOC,
      round: 1,
      reviewer: "logic-validator",
      nonce: NONCE,
      promptSha256: SHA,
    });
    assert.equal(sealed1.alreadySealed, false);
    assert.equal(sealed1.requests[0]?.promptSha256, SHA);

    const sealedIdempotent = sealCasmRequest(sealed1.requests, {
      wfDir: WF_DIR,
      session: "sess-1",
      doc: DOC,
      round: 1,
      reviewer: "logic-validator",
      nonce: NONCE,
      promptSha256: SHA,
    });
    assert.equal(sealedIdempotent.alreadySealed, true);

    assert.throws(
      () =>
        sealCasmRequest(sealed1.requests, {
          wfDir: WF_DIR,
          session: "sess-1",
          doc: DOC,
          round: 1,
          reviewer: "logic-validator",
          nonce: NONCE,
          promptSha256: SHA_OTHER,
        }),
      /different promptSha256/,
    );

    assert.throws(
      () =>
        sealCasmRequest(parsedReqs, {
          wfDir: WF_DIR,
          session: "other-session",
          doc: DOC,
          round: 1,
          reviewer: "logic-validator",
          nonce: NONCE,
          promptSha256: SHA,
        }),
      /not found/,
    );

    const runLine = JSON.stringify({
      session: "",
      doc: DOC,
      round: 1,
      reviewer: "logic-validator",
      at: STARTED,
      casmId: "uuid-1",
    });
    assert.equal(parseCasmRuns(`${runLine}\n`)[0]?.casmId, "uuid-1");
  });

  it("contract DW-25: collects verified casm v1 runs across all 9 checks while skipping legacy v0 and rejecting outdated CLI", () => {
    const digest = createHash("sha256").update("prompt", "utf8").digest("hex");
    const req = makeReq({ session: "", promptSha256: digest });
    const header = casmReviewHeader(req);
    const valid = makeSession({
      turns: [
        {
          status: "done",
          reason: null,
          startedAt: STARTED,
          finishedAt: FINISHED,
          promptSha256: digest,
          promptFirstLine: header,
        },
      ],
    });
    const v0Legacy = {
      schemaVersion: 0,
      handle: "codex:old",
      aliases: ["codex:casm-0000"],
      cwd: ROOT,
      status: "done",
      mode: "read-only",
      result: "verdict: pass",
      board: null,
      turns: [],
    };
    const malformed = { schemaVersion: 1, handle: 123, cwd: ROOT };

    const runs = collectCasmReviewRuns({
      probe: {
        sessions: [v0Legacy, malformed, valid],
        supportsContractV1: true,
      },
      requests: [req],
      doc: DOC,
      round: 1,
      sessionId: "later-claude-session",
      projectRootReal: ROOT,
    });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.session, "");
    assert.equal(runs[0]?.at, STARTED);
    assert.equal(runs[0]?.casmId, "11111111-1111-4111-8111-111111111111");

    // Empty [] on v1 returns empty array; on outdated CLI throws recovery hint.
    assert.deepEqual(
      collectCasmReviewRuns({
        probe: { sessions: [], supportsContractV1: true },
        requests: [req],
        doc: DOC,
        round: 1,
        sessionId: "",
        projectRootReal: ROOT,
      }),
      [],
    );
    assert.throws(
      () =>
        collectCasmReviewRuns({
          probe: { sessions: [], supportsContractV1: false },
          requests: [req],
          doc: DOC,
          round: 1,
          sessionId: "",
          projectRootReal: ROOT,
        }),
      /chezmoi apply --refresh-externals/,
    );
    assert.throws(
      () =>
        collectCasmReviewRuns({
          probe: {
            sessions: [{ handle: "codex:missing-schema-version" }],
            supportsContractV1: true,
          },
          requests: [req],
          doc: DOC,
          round: 1,
          sessionId: "",
          projectRootReal: ROOT,
        }),
      /chezmoi apply --refresh-externals/,
    );

    const badVariants = [
      makeSession({ cwd: "/other-repo", turns: valid.turns }),
      makeSession({ status: "running", turns: valid.turns }),
      makeSession({ turns: [...valid.turns, ...valid.turns] }),
      makeSession({ mode: "worktree", turns: valid.turns }),
      makeSession({ board: null, turns: valid.turns }),
      makeSession({
        board: {
          access: "rw",
          id: "b1",
          tainted: false,
          written: 0,
          rejected: 0,
          reason: null,
        },
        turns: valid.turns,
      }),
      makeSession({
        turns: [
          {
            ...valid.turns[0],
            startedAt: "2026-11-30T00:59:59.000Z",
          },
        ],
      }),
      makeSession({
        turns: [{ ...valid.turns[0], promptSha256: "f".repeat(64) }],
      }),
      makeSession({ result: "missing final verdict line", turns: valid.turns }),
      makeSession({
        result: "verdict: needs-work\ndetails\nverdict: pass\n",
        turns: valid.turns,
      }),
    ];
    for (const bad of badVariants) {
      assert.deepEqual(
        collectCasmReviewRuns({
          probe: { sessions: [bad], supportsContractV1: true },
          requests: [req],
          doc: DOC,
          round: 1,
          sessionId: "",
          projectRootReal: ROOT,
        }),
        [],
      );
    }

    // Duplicate header matches (> 1) are rejected.
    assert.deepEqual(
      collectCasmReviewRuns({
        probe: {
          sessions: [valid, { ...valid, handle: "codex:native-2" }],
          supportsContractV1: true,
        },
        requests: [req],
        doc: DOC,
        round: 1,
        sessionId: "",
        projectRootReal: ROOT,
      }),
      [],
    );
    // A running duplicate must stay in the candidate set until uniqueness is
    // checked; its missing completion must not make the completed copy unique.
    assert.deepEqual(
      collectCasmReviewRuns({
        probe: {
          sessions: [
            valid,
            makeSession({
              handle: "codex:running-copy",
              nativeId: "running-copy",
              status: "running",
              finishedAt: null,
              result: null,
              turns: [
                { ...valid.turns[0], status: "running", finishedAt: null },
              ],
            }),
          ],
          supportsContractV1: true,
        },
        requests: [req],
        doc: DOC,
        round: 1,
        sessionId: "",
        projectRootReal: ROOT,
      }),
      [],
    );
  });
});
