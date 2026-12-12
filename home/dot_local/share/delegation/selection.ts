import {
  DESTINATIONS,
  allowedCandidate,
  candidateSpec,
  type CandidateId,
  type Via,
} from "./destinations.ts";

type Harness = "claude" | "codex";
type Fact = boolean | null;
export type Candidate = {
  id: CandidateId;
  via: Via;
  available: Fact;
  readOnly: Fact;
  canWrite: Fact;
  sendAllowed: Fact;
  evidence: Fact;
  costMicros: number | null;
};
export type SelectionRequest = {
  v: 1;
  operation: "read" | "write";
  candidates: Candidate[];
};
export type SelectedResult = {
  v: 1;
  status: "selected";
  id: CandidateId;
  via: Via;
  provider: "claude" | "codex";
  model: string;
  effort: string | null;
  costKnown: boolean;
  costCompared: boolean;
  missingCost: boolean;
};
export type SelectionResult =
  | SelectedResult
  | { v: 1; status: "wait"; reason: "unknown" | "quota" }
  | { v: 1; status: "no-candidate" };

const MAX_INPUT_BYTES = 64 * 1024;
const candidateKeys = [
  "id",
  "via",
  "available",
  "readOnly",
  "canWrite",
  "sendAllowed",
  "evidence",
  "costMicros",
] as const;
const factKeys = [
  "available",
  "readOnly",
  "canWrite",
  "sendAllowed",
  "evidence",
] as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function candidateId(value: unknown): value is CandidateId {
  return (
    typeof value === "string" &&
    (value === "sonnet" || Object.hasOwn(DESTINATIONS, value))
  );
}

function via(value: unknown): value is Via {
  return value === "native" || value === "casm";
}

function parseJson(text: string): unknown {
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // The caller reports a fixed validation error, never the supplied body.
    return null;
  }
}

function parseCandidate(value: unknown): Candidate | null {
  if (!record(value) || !exactKeys(value, candidateKeys)) return null;
  if (!candidateId(value.id) || !via(value.via)) return null;
  if (
    factKeys.some(
      (key) => value[key] !== null && typeof value[key] !== "boolean",
    )
  )
    return null;
  if (value.readOnly === true && value.canWrite === true) return null;
  if (
    value.costMicros !== null &&
    (typeof value.costMicros !== "number" ||
      !Number.isSafeInteger(value.costMicros) ||
      value.costMicros < 0)
  )
    return null;
  return value as Candidate;
}

/** Validates claims only; it does not establish their authority or freshness. */
export function parseSelectionRequest(text: string): SelectionRequest | null {
  const value = parseJson(text);
  if (!record(value) || !exactKeys(value, ["v", "operation", "candidates"]))
    return null;
  if (
    value.v !== 1 ||
    (value.operation !== "read" && value.operation !== "write") ||
    !Array.isArray(value.candidates)
  )
    return null;
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const entry of value.candidates) {
    const candidate = parseCandidate(entry);
    if (!candidate) return null;
    const key = `${candidate.id}:${candidate.via}`;
    if (seen.has(key)) return null;
    seen.add(key);
    candidates.push(candidate);
  }
  return { v: 1, operation: value.operation, candidates };
}

/** Runtime claims and the configured routes must both permit a candidate. */
export function eligibleCandidates(
  request: SelectionRequest,
  harness: Harness,
  kind: string,
  excluded?: ReadonlySet<string>,
): Candidate[] {
  if (kind === "review" && request.operation !== "read") return [];
  return request.candidates.filter(
    (candidate) =>
      allowedCandidate(harness, kind, candidate.id, candidate.via) &&
      !excluded?.has(candidate.id) &&
      !excluded?.has(candidateSpec(candidate.id).provider) &&
      candidate.available === true &&
      candidate.sendAllowed === true &&
      (request.operation === "read"
        ? candidate.readOnly === true && candidate.canWrite === false
        : candidate.canWrite === true && candidate.readOnly === false) &&
      (kind !== "review" || candidate.evidence === true),
  );
}

const selectedKeys = [
  "v",
  "status",
  "id",
  "via",
  "provider",
  "model",
  "effort",
  "costKnown",
  "costCompared",
  "missingCost",
] as const;

/** A legacy recommendation, wait, or malformed response never yields a target. */
export function validateSelectionResponse(
  text: string,
  request: SelectionRequest,
  harness: Harness,
  kind: string,
  excluded: ReadonlySet<string> = new Set(),
): SelectedResult | null {
  const value = parseJson(text);
  if (!record(value) || !exactKeys(value, selectedKeys)) return null;
  if (
    value.v !== 1 ||
    value.status !== "selected" ||
    !candidateId(value.id) ||
    !via(value.via) ||
    typeof value.costKnown !== "boolean" ||
    typeof value.costCompared !== "boolean" ||
    typeof value.missingCost !== "boolean"
  )
    return null;
  const candidate = eligibleCandidates(request, harness, kind, excluded).find(
    (entry) => entry.id === value.id && entry.via === value.via,
  );
  if (!candidate) return null;
  const spec = candidateSpec(candidate.id);
  if (
    value.provider !== spec.provider ||
    value.model !== spec.model ||
    value.effort !== spec.effort ||
    value.costKnown !== (candidate.costMicros !== null) ||
    (!value.costKnown && !value.missingCost) ||
    (value.costCompared && (!value.costKnown || value.missingCost))
  )
    return null;
  return value as SelectedResult;
}

export type LaunchTarget = {
  id: CandidateId;
  via: Via;
  provider: "claude" | "codex";
  model: string;
  effort: string | null;
  operation: "read" | "write";
  readOnly: Fact;
  canWrite: Fact;
  sendAllowed: Fact;
};

/** Supply newly collected facts and the actual launch arguments, not old claims. */
export function recheckSelection(
  selected: SelectedResult,
  originalRequest: SelectionRequest,
  refreshedRequest: SelectionRequest,
  harness: Harness,
  kind: string,
  launch: LaunchTarget,
  excluded: ReadonlySet<string> = new Set(),
): Candidate | null {
  if (
    originalRequest.operation !== refreshedRequest.operation ||
    !validateSelectionResponse(
      JSON.stringify(selected),
      originalRequest,
      harness,
      kind,
      excluded,
    )
  )
    return null;
  // Costs can change between selection and launch; only capabilities authorize it.
  const candidate = eligibleCandidates(
    refreshedRequest,
    harness,
    kind,
    excluded,
  ).find((entry) => entry.id === selected.id && entry.via === selected.via);
  if (!candidate || selected.v !== 1 || selected.status !== "selected")
    return null;
  const spec = candidateSpec(candidate.id);
  if (
    selected.provider !== spec.provider ||
    selected.model !== spec.model ||
    selected.effort !== spec.effort ||
    launch.id !== candidate.id ||
    launch.via !== candidate.via ||
    launch.provider !== spec.provider ||
    launch.model !== spec.model ||
    launch.effort !== spec.effort ||
    launch.operation !== refreshedRequest.operation ||
    launch.readOnly !== candidate.readOnly ||
    launch.canWrite !== candidate.canWrite ||
    launch.sendAllowed !== candidate.sendAllowed
  )
    return null;
  return candidate;
}

export type LaunchRecoveryFacts = {
  request: "not-sent" | "sent";
  acceptance: "unknown" | "rejected" | "accepted";
  execution: "unknown" | "not-started" | "running" | "completed";
  registered: boolean;
};

/** Missing history means unknown; only a confirmed non-launch permits retry. */
export function launchRecoveryDecision(
  facts: LaunchRecoveryFacts,
): "reselect" | "follow" | "stop" {
  const active =
    facts.execution === "running" || facts.execution === "completed";
  if (facts.request === "not-sent")
    return facts.acceptance === "unknown" && !active ? "reselect" : "stop";
  if (facts.acceptance === "rejected") return active ? "stop" : "reselect";
  if (facts.execution === "not-started")
    return facts.acceptance === "accepted" ? "stop" : "reselect";
  if (facts.acceptance === "accepted" || active)
    return facts.registered ? "follow" : "stop";
  return "stop";
}
