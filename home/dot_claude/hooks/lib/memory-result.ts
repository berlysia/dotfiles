// A read result describes a data source. It cannot carry a prompt, grant or identity.
const statuses = {
  "no-route": "unavailable",
  "unknown-scope": "unavailable",
  "no-clone": "unavailable",
  deadline: "unavailable",
  "local-ahead": "unavailable",
  "git-failed": "unavailable",
  "store-unreadable": "unavailable",
  "invalid-data": "unavailable",
  protected: "suppressed",
  policy: "suppressed",
  seen: "suppressed",
  limit: "suppressed",
  "no-match": "empty",
  ok: "available",
} as const;

export type MemoryReason = keyof typeof statuses;
export type MemoryStatus = (typeof statuses)[MemoryReason] | "partial";
export type MemoryPhase = "session" | "pre" | "path" | "manual";
export type MemoryMethod = "hook" | "cli" | "none";
const scopes = {
  learnings: ["repo", "common", "shared"],
  "self-memory": ["personal"],
  "agent-board": ["board"],
} as const;
export type MemorySource = keyof typeof scopes;
export type MemoryScope = (typeof scopes)[MemorySource][number];

interface MemoryFacts {
  source: MemorySource;
  scope: MemoryScope;
  phase: MemoryPhase;
  method: MemoryMethod;
  reason: MemoryReason;
  external: boolean | null;
}
export interface MemoryResult extends MemoryFacts {
  v: 1;
  status: MemoryStatus;
  authority: "data";
}
export interface MemoryRead<T = string> {
  text: T;
  results: MemoryResult[];
}

// Project individual fields, even for structurally compatible objects with extra keys.
export function memoryResult(
  facts: MemoryFacts & { partial?: boolean },
): MemoryResult {
  const { source, scope, phase, method, reason, external } = facts;
  if (
    typeof source !== "string" ||
    !Object.hasOwn(scopes, source) ||
    !(scopes[source] as readonly string[]).includes(scope) ||
    !["session", "pre", "path", "manual"].includes(phase) ||
    !["hook", "cli", "none"].includes(method) ||
    (method === "none") !== (reason === "no-route") ||
    typeof reason !== "string" ||
    !Object.hasOwn(statuses, reason) ||
    (external !== null && typeof external !== "boolean")
  )
    throw new Error("invalid memory metadata");
  const status =
    facts.partial === true && (reason === "invalid-data" || reason === "limit")
      ? "partial"
      : statuses[reason];
  return {
    v: 1,
    source,
    scope,
    phase,
    method,
    status,
    reason,
    external,
    authority: "data",
  };
}

export function memoryJson(
  text: string,
  results: readonly MemoryResult[],
): string {
  return `${JSON.stringify({ text, results: results.map((r) => memoryResult({ ...r, partial: r.status === "partial" })) })}\n`;
}

// CLI and automatic injection read the same store and effective-view states.
// Never forward the raw parser error, repository key or destination.
export function learningReadFailure(reason: string): MemoryReason {
  return reason.startsWith("cannot read learnings file:") ||
    reason === "not a regular file" ||
    reason.includes("symlink") ||
    reason.endsWith("unreadable") ||
    reason.endsWith("escapes the store")
    ? "store-unreadable"
    : "invalid-data";
}
export function sharedReadReason(state: string): MemoryReason {
  switch (state) {
    case "ok":
      return "ok";
    case "cache-policy-mismatch":
    case "input-mismatch":
    case "not-routed":
      return "policy";
    case "cache-invalid":
    case "pending-invalid":
      return "invalid-data";
    default:
      return "store-unreadable";
  }
}
