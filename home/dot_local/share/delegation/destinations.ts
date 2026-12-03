/**
 * Delegation destinations. Imports types only, so callers can read the tables
 * without pulling in route.ts.
 */

import type { Effort } from "./schema.ts";

export type DestinationName = "codex-terra" | "codex-sol" | "codex-luna-max";
export type Destination = {
  name: DestinationName;
  /** Which ai-usage window the destination draws on. */
  provider: "codex";
  /** Records counted for the destination: every field given must equal. */
  match: { harness: string; model?: string; effort?: string };
  variant?: Effort;
  effortTrials?: readonly Effort[];
  /** Fixed short name for summaries. */
  label: string;
  /** Fixed name base for launch displays. */
  displayBase: string;
};

export function destinationDisplay(
  d: Destination,
  kind: string,
  effort: Effort = d.match.effort as Effort,
): string {
  const prefix = `${d.displayBase} ${effort}`;
  return kind === "review"
    ? `${prefix} (bun ~/.claude/scripts/reviewer-casm-run.ts --agent codex --model ${d.match.model} --effort ${effort} --reviewer <reviewer> --doc <文書名> --wf-dir <wfDir> --root <projectRoot> --brief <brief ファイル>)`
    : `${prefix} (delegation launch --model ${d.match.model} --effort ${effort} --brief-file <絶対パス>)`;
}

const TERRA_MODEL = "gpt-6.1-terra",
  SOL_MODEL = "gpt-6.1-sol",
  LUNA_MODEL = "gpt-6-luna";
const HIGH_EFFORT = "high",
  MAX_EFFORT = "max";
export const DESTINATIONS: Record<DestinationName, Destination> = {
  "codex-terra": {
    name: "codex-terra",
    provider: "codex",
    match: { harness: "codex-cli", model: TERRA_MODEL, effort: HIGH_EFFORT },
    effortTrials: ["medium"],
    label: "codex Terra",
    displayBase: "codex Terra",
  },
  "codex-sol": {
    name: "codex-sol",
    provider: "codex",
    match: { harness: "codex-cli", model: SOL_MODEL, effort: HIGH_EFFORT },
    effortTrials: ["medium"],
    label: "codex Sol",
    displayBase: "codex Sol",
  },
  "codex-luna-max": {
    name: "codex-luna-max",
    provider: "codex",
    match: { harness: "codex-cli", model: LUNA_MODEL, effort: MAX_EFFORT },
    effortTrials: ["xhigh", "high"],
    label: "codex Luna max",
    displayBase: "codex Luna",
  },
};
