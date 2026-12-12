/**
 * Pure verification, sealing, and header-building helpers for casm-backed
 * independent Document Workflow reviews (spec K3, DW-25). Contains no file I/O
 * or child-process spawning; CLI state I/O and `casm` invocation live in
 * `cli/workflow.ts`.
 */
import { isAbsolute } from "node:path";
import { CASM_REQUESTS, CASM_RUNS } from "./workflow-casm-names.ts";
import { isRecordedAgentSlug } from "./workflow-review-core.ts";

export { CASM_REQUESTS, CASM_RUNS };

export const CASM_HEADER_MAX_BYTES = 2048;

export interface CasmReviewRequest {
  wfDir: string;
  session: string;
  doc: string;
  round: number;
  reviewer: string;
  baseline: string;
  nonce: string;
  at: string;
  promptSha256?: string;
}

export interface CasmRunRow {
  session: string;
  doc: string;
  round: number;
  reviewer: string;
  at: string;
  casmId: string;
  handle?: string;
}

export interface CasmLsProbeResult {
  sessions: unknown[];
  supportsContractV1: boolean;
}

interface ValidatedTurn {
  status: string | null;
  startedAt: string;
  finishedAt: string | null;
  promptFirstLine: string | null;
  promptSha256: string | null;
}

interface ValidatedSession {
  schemaVersion: number;
  handle: string;
  aliases: string[];
  agent: string | null;
  nativeId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  cwd: string;
  status: string;
  mode: string;
  result: string | null;
  board: { access: string } | null;
  turns: ValidatedTurn[];
}

const NONCE_REGEX = /^[0-9a-f]{32}$/;
const SHA256_REGEX = /^[0-9a-f]{64}$/;
const VERDICT_LINE_REGEX = /^verdict: (pass|needs-work|blocker)$/;
const CASM_HANDLE_ID_REGEX = /:casm-([0-9a-fA-F-]+)$/;

/** Single source of truth for the casm review line 1 header shared between request creation and sync verification. */
export function casmReviewHeader(r: {
  doc: string;
  round: number;
  reviewer: string;
  nonce: string;
}): string {
  return `workflow-review: ${JSON.stringify({
    doc: r.doc,
    round: r.round,
    reviewer: r.reviewer,
    nonce: r.nonce,
  })}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function parseCasmRequests(text: string | null): CasmReviewRequest[] {
  if (text === null || text.trim() === "") return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (!isObject(value)) throw new Error("invalid casm reviewer request");
      if (
        typeof value.wfDir !== "string" ||
        !isAbsolute(value.wfDir) ||
        typeof value.session !== "string" ||
        typeof value.doc !== "string" ||
        !isAbsolute(value.doc) ||
        typeof value.round !== "number" ||
        !Number.isSafeInteger(value.round) ||
        value.round < 1 ||
        typeof value.reviewer !== "string" ||
        !isRecordedAgentSlug(value.reviewer) ||
        !isFiniteDate(value.baseline) ||
        typeof value.nonce !== "string" ||
        !NONCE_REGEX.test(value.nonce) ||
        !isFiniteDate(value.at) ||
        (value.promptSha256 !== undefined &&
          (typeof value.promptSha256 !== "string" ||
            !SHA256_REGEX.test(value.promptSha256)))
      ) {
        throw new Error("invalid casm reviewer request");
      }
      return {
        wfDir: value.wfDir,
        session: value.session,
        doc: value.doc,
        round: value.round,
        reviewer: value.reviewer,
        baseline: value.baseline,
        nonce: value.nonce,
        at: value.at,
        ...(typeof value.promptSha256 === "string"
          ? { promptSha256: value.promptSha256 }
          : {}),
      };
    });
}

export function parseCasmRuns(text: string | null): CasmRunRow[] {
  if (text === null || text.trim() === "") return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (!isObject(value)) throw new Error("invalid casm reviewer row");
      if (
        typeof value.session !== "string" ||
        typeof value.doc !== "string" ||
        !isAbsolute(value.doc) ||
        typeof value.round !== "number" ||
        !Number.isSafeInteger(value.round) ||
        value.round < 1 ||
        typeof value.reviewer !== "string" ||
        !isRecordedAgentSlug(value.reviewer) ||
        !isFiniteDate(value.at) ||
        typeof value.casmId !== "string" ||
        value.casmId.length === 0 ||
        (value.handle !== undefined && typeof value.handle !== "string")
      ) {
        throw new Error("invalid casm reviewer row");
      }
      return {
        session: value.session,
        doc: value.doc,
        round: value.round,
        reviewer: value.reviewer,
        at: value.at,
        casmId: value.casmId,
        ...(typeof value.handle === "string" ? { handle: value.handle } : {}),
      };
    });
}

export function sealCasmRequest(
  requests: readonly CasmReviewRequest[],
  target: {
    wfDir: string;
    session: string;
    doc: string;
    round: number;
    reviewer: string;
    nonce: string;
    promptSha256: string;
  },
): { requests: CasmReviewRequest[]; alreadySealed: boolean } {
  if (!NONCE_REGEX.test(target.nonce)) {
    throw new Error("invalid --seal-nonce (expected 32 hex chars)");
  }
  if (!SHA256_REGEX.test(target.promptSha256)) {
    throw new Error(
      "invalid --prompt-sha256 (expected 64 lowercase hex chars)",
    );
  }
  const idx = requests.findIndex(
    (row) =>
      row.wfDir === target.wfDir &&
      row.session === target.session &&
      row.doc === target.doc &&
      row.round === target.round &&
      row.reviewer === target.reviewer &&
      row.nonce === target.nonce,
  );
  if (idx === -1) {
    throw new Error(
      `matching casm review request not found for nonce ${target.nonce}`,
    );
  }
  const existing = requests[idx];
  if (existing === undefined) {
    throw new Error(
      `matching casm review request not found for nonce ${target.nonce}`,
    );
  }
  if (existing.promptSha256 !== undefined) {
    if (existing.promptSha256 === target.promptSha256) {
      return { requests: [...requests], alreadySealed: true };
    }
    throw new Error(
      `nonce ${target.nonce} is already sealed with a different promptSha256`,
    );
  }
  const next = [...requests];
  next[idx] = { ...existing, promptSha256: target.promptSha256 };
  return { requests: next, alreadySealed: false };
}

function validateTurn(raw: unknown): ValidatedTurn | null {
  if (!isObject(raw)) return null;
  if (!isFiniteDate(raw.startedAt)) return null;
  if (raw.promptFirstLine !== null && typeof raw.promptFirstLine !== "string") {
    return null;
  }
  if (
    raw.promptSha256 !== null &&
    (typeof raw.promptSha256 !== "string" ||
      !SHA256_REGEX.test(raw.promptSha256))
  ) {
    return null;
  }
  return {
    status: typeof raw.status === "string" ? raw.status : null,
    startedAt: raw.startedAt,
    finishedAt: isFiniteDate(raw.finishedAt) ? raw.finishedAt : null,
    promptFirstLine: raw.promptFirstLine,
    promptSha256: raw.promptSha256,
  };
}

function validateSession(raw: unknown): ValidatedSession | null {
  if (!isObject(raw)) return null;
  if (
    typeof raw.schemaVersion !== "number" ||
    !Number.isSafeInteger(raw.schemaVersion) ||
    raw.schemaVersion < 1
  ) {
    return null;
  }
  if (
    typeof raw.handle !== "string" ||
    raw.handle.length === 0 ||
    typeof raw.cwd !== "string" ||
    typeof raw.status !== "string" ||
    typeof raw.mode !== "string" ||
    !Array.isArray(raw.turns)
  ) {
    return null;
  }
  if (raw.result !== null && typeof raw.result !== "string") return null;
  let board: { access: string } | null = null;
  if (raw.board !== null) {
    if (!isObject(raw.board) || typeof raw.board.access !== "string") {
      return null;
    }
    board = { access: raw.board.access };
  }
  const aliases = Array.isArray(raw.aliases)
    ? raw.aliases.filter((a): a is string => typeof a === "string")
    : [];
  const turns: ValidatedTurn[] = [];
  for (const item of raw.turns) {
    const turn = validateTurn(item);
    if (turn === null) return null;
    turns.push(turn);
  }
  return {
    schemaVersion: raw.schemaVersion,
    handle: raw.handle,
    aliases,
    agent: typeof raw.agent === "string" ? raw.agent : null,
    nativeId: typeof raw.nativeId === "string" ? raw.nativeId : null,
    startedAt: isFiniteDate(raw.startedAt) ? raw.startedAt : null,
    finishedAt: isFiniteDate(raw.finishedAt) ? raw.finishedAt : null,
    cwd: raw.cwd,
    status: raw.status,
    mode: raw.mode,
    result: raw.result,
    board,
    turns,
  };
}

function extractCasmId(session: ValidatedSession): string {
  for (const candidate of [...session.aliases, session.handle]) {
    const match = CASM_HANDLE_ID_REGEX.exec(candidate);
    if (match?.[1]) return match[1];
  }
  return session.handle;
}

function isParentSession(entry: ValidatedSession, parent: string): boolean {
  // A bare workflow ID has no provider namespace. Equal native IDs cannot prove
  // independence, whereas a casm UUID belongs to a separate identity system.
  const identity = /^(claude|codex):(.+)$/.exec(parent);
  if (!identity) return parent !== "" && entry.nativeId === parent;
  return (
    entry.handle === parent ||
    entry.aliases.includes(parent) ||
    (entry.agent === identity[1] && entry.nativeId === identity[2])
  );
}

/** Single validator for casm/codex review answers (shared between runner and sync). */
export function validateReviewAnswer(answer: string): string | null {
  const lines = answer
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trimEnd());
  if (!lines.some((line) => line.length > 0)) return "empty-answer";
  const verdicts = new Set(lines.filter((line) => line.startsWith("verdict:")));
  if (verdicts.size > 1) return "multiple-verdicts";
  const last = lines.filter(Boolean).at(-1) ?? "";
  return verdicts.size === 1 &&
    verdicts.has(last) &&
    VERDICT_LINE_REGEX.test(last)
    ? null
    : "no-verdict";
}

export function collectCasmReviewRuns(options: {
  probe: CasmLsProbeResult;
  requests: readonly CasmReviewRequest[];
  doc: string;
  round: number;
  sessionId: string;
  projectRootReal: string;
  normalizePath?: (p: string) => string;
}): CasmRunRow[] {
  const outdatedMsg =
    "casm CLI does not support contract v1 (schemaVersion missing); run `chezmoi apply --refresh-externals` to update.";
  if (!options.probe.supportsContractV1) {
    throw new Error(outdatedMsg);
  }
  for (const entry of options.probe.sessions) {
    if (
      isObject(entry) &&
      !Object.prototype.hasOwnProperty.call(entry, "schemaVersion")
    ) {
      throw new Error(outdatedMsg);
    }
  }

  const normalize = options.normalizePath ?? ((p: string) => p);
  const candidates: ValidatedSession[] = [];
  for (const raw of options.probe.sessions) {
    // Skip legacy v0 records safely when mixed in history.
    if (isObject(raw) && raw.schemaVersion === 0) continue;
    const validated = validateSession(raw);
    if (validated !== null) candidates.push(validated);
  }

  const scopedRequests = options.requests.filter(
    (row) =>
      normalize(row.doc) === normalize(options.doc) &&
      row.round === options.round &&
      (row.session === options.sessionId || row.session === ""),
  );

  const runs: CasmRunRow[] = [];
  for (const req of scopedRequests) {
    const expectedHeader = casmReviewHeader(req);
    const matches = candidates.filter(
      (entry) =>
        normalize(entry.cwd) === options.projectRootReal &&
        entry.turns[0]?.promptFirstLine === expectedHeader,
    );
    if (matches.length !== 1) continue;
    const entry = matches[0];
    if (entry === undefined) continue;
    if (isParentSession(entry, options.sessionId)) continue;
    if (entry.status !== "done" || entry.turns.length !== 1) continue;
    if (entry.mode !== "read-only") continue;
    if (entry.board === null || entry.board.access !== "none") continue;
    const turn0 = entry.turns[0];
    if (turn0 === undefined) continue;
    const startedMs = Date.parse(turn0.startedAt);
    const reqMs = Date.parse(req.at);
    const baseMs = Date.parse(req.baseline);
    if (
      entry.startedAt === null ||
      entry.finishedAt === null ||
      turn0.status !== "done" ||
      turn0.finishedAt === null ||
      Date.parse(entry.startedAt) > startedMs ||
      Date.parse(entry.finishedAt) < Date.parse(turn0.finishedAt) ||
      Date.parse(turn0.finishedAt) < startedMs ||
      !Number.isFinite(startedMs) ||
      !Number.isFinite(reqMs) ||
      !Number.isFinite(baseMs) ||
      startedMs < Math.max(reqMs, baseMs)
    ) {
      continue;
    }
    if (
      req.promptSha256 !== undefined &&
      turn0.promptSha256 !== req.promptSha256
    ) {
      continue;
    }
    if (entry.result === null || validateReviewAnswer(entry.result) !== null) {
      continue;
    }
    const casmId = extractCasmId(entry);
    if (!casmId) continue;

    runs.push({
      session: req.session,
      doc: req.doc,
      round: req.round,
      reviewer: req.reviewer,
      at: turn0.startedAt,
      casmId,
      handle: entry.handle,
    });
  }
  return runs;
}
