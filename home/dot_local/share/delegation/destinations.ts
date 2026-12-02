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
  /** Fixed text, including the launch command: never built from records. */
  display: string;
  /** Fixed short name for review lines; never built from records. */
  label: string;
};

export function effortTrialDisplay(
  d: Pick<Destination, "display">,
  effort: Effort,
): string {
  const matches = [...d.display.matchAll(/(?<=^|[\s(])--effort\s+[^ )\s]+/g)];
  if (matches.length !== 1) {
    throw new Error(`expected exactly one --effort setting in ${d.display}`);
  }
  return d.display.replace(/(?<=^|[\s(])(--effort\s+)[^ )\s]+/, `$1${effort}`);
}

function codexLaunchDisplay(
  label: string,
  model: string,
  effort: Effort,
): string {
  return `${label} (delegation launch --model ${model} --effort ${effort} --brief-file <絶対パス>)`;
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
    display: codexLaunchDisplay("codex Terra", TERRA_MODEL, HIGH_EFFORT),
    label: "codex Terra",
  },
  "codex-sol": {
    name: "codex-sol",
    provider: "codex",
    match: { harness: "codex-cli", model: SOL_MODEL, effort: HIGH_EFFORT },
    effortTrials: ["medium"],
    display: codexLaunchDisplay("codex Sol", SOL_MODEL, HIGH_EFFORT),
    label: "codex Sol",
  },
  "codex-luna-max": {
    name: "codex-luna-max",
    provider: "codex",
    match: { harness: "codex-cli", model: LUNA_MODEL, effort: MAX_EFFORT },
    effortTrials: ["xhigh", "high"],
    display: codexLaunchDisplay("codex Luna max", LUNA_MODEL, MAX_EFFORT),
    label: "codex Luna max",
  },
};
