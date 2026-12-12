/** In-memory facts about one invocation on one file; never an approval. */
export type QualityExecution =
  | { status: "exited"; exitCode: number | null }
  | { status: "unavailable" | "not-run" | "excluded" };

export interface QualityResultInput {
  kind: "format" | "lint";
  beforeHash: string | null;
  afterHash: string | null;
  execution: QualityExecution;
}

export interface QualityResult {
  kind: QualityResultInput["kind"];
  scope: "single-file";
  beforeHash: string | null;
  afterHash: string | null;
  execution: "succeeded" | "failed" | "unavailable" | "not-run" | "excluded";
  exitCode: number | null;
  version: "unchanged" | "changed" | "unknown";
  status:
    | "passed"
    | "failed"
    | "unavailable"
    | "recheck-required"
    | "unchecked";
}

export function evaluateQualityResult(
  input: QualityResultInput,
): QualityResult {
  const { kind, beforeHash, afterHash } = input;
  const version =
    beforeHash === null || afterHash === null
      ? "unknown"
      : beforeHash === afterHash
        ? "unchanged"
        : "changed";
  const execution =
    input.execution.status === "exited"
      ? input.execution.exitCode === 0
        ? "succeeded"
        : "failed"
      : input.execution.status;
  const status =
    execution === "not-run" || execution === "excluded"
      ? "unchecked"
      : execution === "unavailable" || execution === "failed"
        ? execution
        : version === "unchanged"
          ? "passed"
          : "recheck-required";
  return {
    kind,
    scope: "single-file",
    beforeHash,
    afterHash,
    execution,
    exitCode:
      input.execution.status === "exited" ? input.execution.exitCode : null,
    version,
    status,
  };
}
