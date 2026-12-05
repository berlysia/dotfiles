/**
 * casm's router and recorder protocol (casm project stage 2). casm runs
 * `delegation casm-route` / `delegation casm-record` with one JSON line on
 * stdin and reads the first stdout line; this file holds the pure parts.
 */
import type { RouteChoice } from "./route.ts";
import { EFFORTS, KINDS, SIZES, VERDICTS } from "./schema.ts";
import type { Effort } from "./schema.ts";

type Kind = (typeof KINDS)[number];
type Size = (typeof SIZES)[number];
type Verdict = (typeof VERDICTS)[number];
const AGENT_RE = /^[a-z][a-z0-9-]{0,19}$/;
const WORD_RE = /^[A-Za-z0-9._:/#-]{1,80}$/;
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);

function object(text: string): Record<string, unknown> | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "expected one JSON object";
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return "expected one JSON object";
  const record = value as Record<string, unknown>;
  if (record.v !== 1) return "expected v: 1";
  return record;
}

export type RouteRequest = { kind: Kind; size: Size; agents: string[] };
export function parseRouteRequest(text: string): RouteRequest | string {
  const value = object(text);
  if (typeof value === "string") return value;
  if (!oneOf(KINDS, value.kind))
    return `kind must be one of ${KINDS.join(", ")}`;
  if (!oneOf(SIZES, value.size))
    return `size must be one of ${SIZES.join(", ")}`;
  const agents = value.agents;
  if (
    !Array.isArray(agents) ||
    agents.length === 0 ||
    agents.some((a) => typeof a !== "string" || !AGENT_RE.test(a))
  )
    return "agents must be a non-empty list of agent names";
  return { kind: value.kind, size: value.size, agents: agents as string[] };
}

// Agents in the order route considers them (Claude's own model, then codex).
const ROUTE_ORDER = ["claude", "codex"];
export function toCasmRoute(choice: RouteChoice, agents: string[]): object {
  if (choice.wait) return { v: 1, wait: true, until: choice.until };
  const wanted =
    choice.dest === "sonnet"
      ? { agent: "claude", model: "sonnet", effort: null }
      : {
          agent: "codex",
          model: choice.destination?.match.model ?? null,
          effort: choice.destination?.match.effort ?? null,
        };
  if (agents.includes(wanted.agent)) return { v: 1, ...wanted };
  const fallback = ROUTE_ORDER.find((a) => agents.includes(a)) ?? agents[0]!;
  return { v: 1, agent: fallback, model: null, effort: null };
}

const HARNESS_OF: Record<string, "claude-cli" | "codex-cli" | "agy-cli"> = {
  claude: "claude-cli",
  codex: "codex-cli",
  agy: "agy-cli",
};
/** null fields mean the outcome is not recorded (no harness, or not routed by kind and size). */
export type RecordRequest = {
  harness: "claude-cli" | "codex-cli" | "agy-cli" | null;
  model: string;
  effort: Effort;
  kind: Kind | null;
  size: Size | null;
  verdict: Verdict;
};
export function parseRecordRequest(text: string): RecordRequest | string {
  const value = object(text);
  if (typeof value === "string") return value;
  if (!oneOf(VERDICTS, value.verdict))
    return `verdict must be one of ${VERDICTS.join(", ")}`;
  const given = (v: unknown) => v !== undefined && v !== null;
  if (given(value.kind) && !oneOf(KINDS, value.kind))
    return `kind must be one of ${KINDS.join(", ")}`;
  if (given(value.size) && !oneOf(SIZES, value.size))
    return `size must be one of ${SIZES.join(", ")}`;
  if (typeof value.agent !== "string" || !AGENT_RE.test(value.agent))
    return "agent must be an agent name";
  return {
    harness: HARNESS_OF[value.agent] ?? null,
    model:
      typeof value.model === "string" && WORD_RE.test(value.model)
        ? value.model
        : "unknown",
    effort: oneOf(EFFORTS, value.effort) ? value.effort : "unknown",
    kind: oneOf(KINDS, value.kind) ? value.kind : null,
    size: oneOf(SIZES, value.size) ? value.size : null,
    verdict: value.verdict,
  };
}
