/**
 * Delegation destinations. Imports types only, so the offload entry point can
 * read the tables without pulling in route.ts.
 */

import { isExposure, type Exposure } from "./constants.ts";
import type { Effort } from "./schema.ts";

export type DestinationName =
  | "codex-terra"
  | "codex-sol"
  | "codex-luna-max"
  | "sarashina-mini"
  | "opencode-go-kimi"
  | "opencode-go-flash"
  | "opencode-go-luna"
  | "opencode-go-deepseek";
export type Destination = {
  name: DestinationName;
  /** Which ai-usage window the destination draws on. */
  provider: "codex" | "sarashina" | "opencode-go";
  /** Records counted for the destination: every field given must equal. */
  match: { harness: string; model?: string; effort?: string };
  variant?: Effort;
  effortTrials?: readonly Effort[];
  /**
   * Fixed text, including the launch command: never built from records. For a
   * row that sends out it is the read-only form of offloadDisplay; route adds
   * --write per kind.
   */
  display: string;
  /** Extra constraint appended to the display of a row that sends out. */
  displayNote?: string;
  /** Fixed short name for review lines; never built from records. */
  label: string;
  /** Whether the brief and the working tree leave the machine. */
  sendsOut: boolean;
  /**
   * Whether the owner's own non-public content may go here (exposure
   * private-ok). Only the paid OpenCode Go rows; never a row that does not
   * send out.
   */
  privateOk: boolean;
  /**
   * Whether a review may be sent here (only at private-ok, see
   * effectiveExposure). A route-only constraint: the offload entry does not
   * know the kind.
   */
  reviewOk: boolean;
};

/**
 * Whether a row that sends out may receive a brief at this exposure. The one
 * predicate for route and the offload entry; any value other than the three
 * (a caller that skipped isExposure) is refused.
 */
export function exposureAllows(
  exposure: unknown,
  row: { sendsOut: boolean; privateOk: boolean },
): boolean {
  switch (exposure as Exposure) {
    case "external-ok":
      return row.sendsOut;
    case "private-ok":
      return row.sendsOut && row.privateOk;
    case "closed":
      return false;
    default:
      return false;
  }
}

/**
 * The exposure route works with: a review reads the workflow dir and goes out
 * only at private-ok (to the rows with reviewOk); anything else, including
 * external-ok and a value outside the three, is closed for it. Other kinds
 * keep the exposure they were given.
 */
export function effectiveExposure(kind: string, exposure: unknown): Exposure {
  if (kind === "review") return exposure === "private-ok" ? exposure : "closed";
  return isExposure(String(exposure)) ? (exposure as Exposure) : "closed";
}

/**
 * The launch text of a row that sends out, built from the table's model so it
 * cannot drift from sendsOutModels(), the set the entry accepts.
 */
export function offloadDisplay(
  d: {
    label: string;
    match: { model?: string };
    variant?: Effort;
    displayNote?: string;
  },
  write: boolean,
  exposure: Exposure = "external-ok",
): string {
  // A row that sends out is never launched at closed.
  if (exposure === "closed") {
    throw new Error(`launch text requested at closed: ${d.label}`);
  }
  if (d.match.model === undefined) {
    throw new Error(`sendsOut destination without a model: ${d.label}`);
  }
  const note = d.displayNote === undefined ? "" : `、${d.displayNote}`;
  const variant = d.variant === undefined ? "" : ` --variant ${d.variant}`;
  return `${d.label} (delegation offload --exposure ${exposure} --model ${d.match.model}${variant} --brief-file <絶対パス>${write ? " --write" : ""}。検査は sandbox_run で。メインループは差分を読み、検査を流し直す${note})`;
}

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
const SARASHINA_MODEL = "sarashina/sarashina3.2-mini-thinking";
const GO_KIMI_MODEL = "opencode-go/kimi-k2.7-code";
const GO_FLASH_MODEL = "opencode-go/glm-5.3-flash";
const GO_LUNA_MODEL = "opencode-go/gpt-6-luna";
const GO_DEEPSEEK_MODEL = "opencode-go/deepseek-v4.1-flash";
const FREE_DEEPSEEK_MODEL = "opencode/deepseek-v4.1-flash-free";
const FREE_GLM_MODEL = "opencode/glm-5.3-flash-free";

export const DESTINATIONS: Record<DestinationName, Destination> = {
  "codex-terra": {
    name: "codex-terra",
    provider: "codex",
    match: { harness: "codex-cli", model: TERRA_MODEL, effort: HIGH_EFFORT },
    effortTrials: ["medium"],
    display: codexLaunchDisplay("codex Terra", TERRA_MODEL, HIGH_EFFORT),
    label: "codex Terra",
    sendsOut: false,
    privateOk: false,
    reviewOk: false,
  },
  "codex-sol": {
    name: "codex-sol",
    provider: "codex",
    match: { harness: "codex-cli", model: SOL_MODEL, effort: HIGH_EFFORT },
    effortTrials: ["medium"],
    display: codexLaunchDisplay("codex Sol", SOL_MODEL, HIGH_EFFORT),
    label: "codex Sol",
    sendsOut: false,
    privateOk: false,
    reviewOk: false,
  },
  "codex-luna-max": {
    name: "codex-luna-max",
    provider: "codex",
    match: { harness: "codex-cli", model: LUNA_MODEL, effort: MAX_EFFORT },
    effortTrials: ["xhigh", "high"],
    display: codexLaunchDisplay("codex Luna max", LUNA_MODEL, MAX_EFFORT),
    label: "codex Luna max",
    sendsOut: false,
    privateOk: false,
    reviewOk: false,
  },
  "sarashina-mini": {
    name: "sarashina-mini",
    provider: "sarashina",
    match: {
      harness: "opencode",
      model: SARASHINA_MODEL,
    },
    display: offloadDisplay(
      {
        label: "sarashina",
        match: { model: SARASHINA_MODEL },
        displayNote: "公開内容のみ",
      },
      false,
    ),
    displayNote: "公開内容のみ",
    label: "sarashina",
    sendsOut: true,
    privateOk: false,
    reviewOk: false,
  },
  "opencode-go-kimi": {
    name: "opencode-go-kimi",
    provider: "opencode-go",
    match: { harness: "opencode", model: GO_KIMI_MODEL },
    display: offloadDisplay(
      { label: "opencode-go kimi", match: { model: GO_KIMI_MODEL } },
      false,
    ),
    label: "opencode-go kimi",
    sendsOut: true,
    privateOk: true,
    reviewOk: false,
  },
  "opencode-go-flash": {
    name: "opencode-go-flash",
    provider: "opencode-go",
    match: { harness: "opencode", model: GO_FLASH_MODEL },
    display: offloadDisplay(
      { label: "opencode-go flash", match: { model: GO_FLASH_MODEL } },
      false,
    ),
    label: "opencode-go flash",
    sendsOut: true,
    privateOk: true,
    reviewOk: false,
  },
  "opencode-go-luna": {
    name: "opencode-go-luna",
    provider: "opencode-go",
    match: { harness: "opencode", model: GO_LUNA_MODEL },
    display: offloadDisplay(
      { label: "opencode-go luna", match: { model: GO_LUNA_MODEL } },
      false,
    ),
    label: "opencode-go luna",
    sendsOut: true,
    privateOk: true,
    reviewOk: false,
  },
  // An ordinary implementation destination; review eligibility is unchanged.
  "opencode-go-deepseek": {
    name: "opencode-go-deepseek",
    provider: "opencode-go",
    match: { harness: "opencode", model: GO_DEEPSEEK_MODEL, effort: "high" },
    variant: "high",
    display: offloadDisplay(
      {
        label: "opencode-go deepseek",
        match: { model: GO_DEEPSEEK_MODEL },
        variant: "high",
      },
      false,
    ),
    label: "opencode-go deepseek",
    sendsOut: true,
    privateOk: true,
    reviewOk: false,
  },
};

export type FreeDestinationName =
  | "opencode-free-deepseek"
  | "opencode-free-glm";
export type FreeDestination = {
  name: FreeDestinationName;
  match: { harness: "opencode"; model: string };
  display: string;
  displayNote?: string;
  label: string;
  sendsOut: true;
  privateOk: false;
  reviewOk: false;
};

export const FREE_DESTINATIONS: readonly FreeDestination[] = [
  {
    name: "opencode-free-deepseek",
    match: { harness: "opencode", model: FREE_DEEPSEEK_MODEL },
    display: offloadDisplay(
      {
        label: "opencode free deepseek",
        match: { model: FREE_DEEPSEEK_MODEL },
      },
      false,
    ),
    label: "opencode free deepseek",
    sendsOut: true,
    privateOk: false,
    reviewOk: false,
  },
  {
    name: "opencode-free-glm",
    match: { harness: "opencode", model: FREE_GLM_MODEL },
    display: offloadDisplay(
      {
        label: "opencode free glm",
        match: { model: FREE_GLM_MODEL },
      },
      false,
    ),
    label: "opencode free glm",
    sendsOut: true,
    privateOk: false,
    reviewOk: false,
  },
];

/**
 * Models the offload entry accepts: the `match.model` of every sendsOut row in
 * both tables. A sendsOut row without a model would widen the allowance to
 * every model, so it throws instead.
 */
export function sendsOutModels(): string[] {
  const models = new Set<string>();
  const rows: {
    name: string;
    sendsOut: boolean;
    model: string | undefined;
  }[] = [
    ...Object.values(DESTINATIONS).map((d) => ({
      name: d.name,
      sendsOut: d.sendsOut,
      model: d.match.model,
    })),
    ...FREE_DESTINATIONS.map((d) => ({
      name: d.name,
      sendsOut: d.sendsOut,
      model: d.match.model,
    })),
  ];
  for (const row of rows) {
    if (!row.sendsOut) continue;
    if (row.model === undefined) {
      throw new Error(`sendsOut destination without a model: ${row.name}`);
    }
    models.add(row.model);
  }
  return [...models].sort();
}

/**
 * Models the offload entry accepts at exposure private-ok. Takes the rows so a
 * malformed table can be tested: a privateOk row that does not send out, or has
 * no model, is a table error and throws.
 */
export function privateOkModels(
  rows: readonly {
    name: string;
    sendsOut: boolean;
    privateOk: boolean;
    match: { model?: string };
  }[] = [...Object.values(DESTINATIONS), ...FREE_DESTINATIONS],
): string[] {
  const models: string[] = [];
  for (const row of rows) {
    if (!row.privateOk) continue;
    if (!row.sendsOut) {
      throw new Error(
        `privateOk destination that does not send out: ${row.name}`,
      );
    }
    if (row.match.model === undefined) {
      throw new Error(`privateOk destination without a model: ${row.name}`);
    }
    models.push(row.match.model);
  }
  return models.sort();
}

/**
 * Providers whose stored credentials may exist when the offload entry
 * starts opencode: the part before the first slash of each accepted model.
 */
export function allowedAuthProviders(): string[] {
  const providers = new Set<string>();
  for (const model of sendsOutModels()) {
    providers.add(model.slice(0, model.indexOf("/")));
  }
  return [...providers].sort();
}
