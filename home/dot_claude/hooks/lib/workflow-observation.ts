export type Snapshot =
  | { hash: string; mode: number; identity: string }
  | null
  | "unavailable";

export type Coverage =
  | "covered"
  | "off-plan"
  | "expired"
  | "unverified"
  | "inactive"
  | "denied"
  | "exempt";

export type EventProof = {
  id: string;
  source: "native" | "simulated" | "reported";
  response: "denied" | "failed" | "success";
  hashes: Record<string, string | null>;
};

export type ObservationTarget = {
  target: string;
  before: Snapshot;
  after: Snapshot;
  initial: Coverage;
  coverage: Coverage;
  diff: "included" | "excluded" | "unavailable";
};

export type ObservationChange =
  | "created"
  | "modified"
  | "deleted"
  | "unchanged"
  | "replaced"
  | "unavailable";

export type TargetObservation = {
  target: string;
  change: ObservationChange;
  initial: Coverage;
  coverage: Coverage;
  attribution: "attributed" | "unknown" | "conflict" | "unobserved";
  outcome:
    | "blocked"
    | "failed"
    | "changed"
    | "unchanged"
    | "conflict"
    | "unobserved";
  diff: ObservationTarget["diff"];
  detection: boolean;
};

function compare(before: Snapshot, after: Snapshot): ObservationChange {
  if (before === "unavailable" || after === "unavailable") return "unavailable";
  if (before === null) return after === null ? "unchanged" : "created";
  if (after === null) return "deleted";
  if (before.identity !== after.identity) return "replaced";
  return before.hash === after.hash && before.mode === after.mode
    ? "unchanged"
    : "modified";
}

function isChange(change: ObservationChange): boolean {
  return (
    change === "created" ||
    change === "modified" ||
    change === "deleted" ||
    change === "replaced"
  );
}

function matchesContent(target: ObservationTarget, event: EventProof): boolean {
  if (
    target.after === "unavailable" ||
    !Object.hasOwn(event.hashes, target.target)
  )
    return false;
  const expected = event.hashes[target.target];
  const actual = target.after === null ? null : target.after.hash;
  if (expected !== actual) return false;
  // A content hash cannot establish that this event changed only a file mode.
  if (
    target.before !== null &&
    target.before !== "unavailable" &&
    target.after !== null &&
    target.before.hash === target.after.hash &&
    target.before.mode !== target.after.mode
  )
    return false;
  return true;
}

function summarizeTarget(
  target: ObservationTarget,
  event: EventProof | null,
  duplicate: boolean,
): TargetObservation {
  const change = compare(target.before, target.after);
  const result: TargetObservation = {
    target: target.target,
    change,
    initial: target.initial,
    coverage: target.coverage,
    attribution: isChange(change) ? "unknown" : "unobserved",
    outcome: "unobserved",
    diff: target.diff,
    detection: false,
  };
  if (duplicate)
    return { ...result, attribution: "conflict", outcome: "conflict" };
  if (change === "unavailable") return result;
  if (event === null || event.id.length === 0 || event.source === "reported")
    return result;
  if (event.response === "denied") {
    return change === "unchanged"
      ? { ...result, attribution: "attributed", outcome: "blocked" }
      : { ...result, attribution: "conflict", outcome: "conflict" };
  }
  if (event.response === "failed") {
    return {
      ...result,
      attribution: change === "unchanged" ? "attributed" : "unknown",
      outcome: "failed",
    };
  }
  const attributed = change !== "replaced" && matchesContent(target, event);
  const violation =
    target.coverage === "off-plan" ||
    target.coverage === "expired" ||
    target.coverage === "denied";
  return {
    ...result,
    attribution: attributed ? "attributed" : "unknown",
    outcome: change === "unchanged" ? "unchanged" : "changed",
    detection:
      attributed && isChange(change) && violation && event.source === "native",
  };
}

/** Summarize normalized facts; this function does not establish event provenance. */
export function summarizeObservation(
  targets: ObservationTarget[],
  event: EventProof | null,
) {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const target of targets) {
    if (names.has(target.target)) duplicates.add(target.target);
    names.add(target.target);
  }
  const observations = targets.map((target) =>
    summarizeTarget(target, event, duplicates.has(target.target)),
  );
  const successful = observations.filter(
    (target) =>
      target.attribution === "attributed" &&
      (target.outcome === "changed" || target.outcome === "unchanged"),
  ).length;
  return {
    attempts: 1,
    targetCount: observations.length,
    source: event?.source ?? null,
    response: event?.response ?? null,
    eventId: event?.id || null,
    targets: observations,
    detections: observations.filter((target) => target.detection).length,
    blocked:
      event?.source === "native"
        ? observations.filter((target) => target.outcome === "blocked").length
        : 0,
    failed: observations.filter((target) => target.outcome === "failed").length,
    simulatedDetections:
      event?.source === "simulated"
        ? observations.filter(
            (target) =>
              target.attribution === "attributed" &&
              target.outcome === "changed" &&
              (target.coverage === "off-plan" ||
                target.coverage === "expired" ||
                target.coverage === "denied"),
          ).length
        : 0,
    simulatedBlocks:
      event?.source === "simulated"
        ? observations.filter((target) => target.outcome === "blocked").length
        : 0,
    unobserved: observations.filter((target) => target.outcome === "unobserved")
      .length,
    unknown: observations.filter((target) => target.attribution === "unknown")
      .length,
    conflicts: observations.filter((target) => target.outcome === "conflict")
      .length,
    partial: successful > 0 && successful < observations.length,
  };
}
