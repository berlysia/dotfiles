import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  MAX_CURRENT_AGE_MS,
  type UsageResponse,
} from "../ai-usage/history-types.ts";
import { FIVE_HOUR_AHEAD_PERCENT } from "./constants.ts";

const providers = {
  claude: "claude",
  codex: "codex",
  agy: "antigravity",
} as const;
type Candidate = { agent: string; lag: number; remaining: number };

// Split work in proportion to unused weekly budget accrued so far.
// If everyone is ahead of pace, share the remaining budget instead.
export function usageWeights(
  usage: UsageResponse,
  agents: readonly string[],
  now: number,
) {
  const choices: Candidate[] = [];
  for (const [agent, provider] of Object.entries(providers)) {
    if (!agents.includes(agent)) continue;
    const state = usage.providers[provider];
    if (state?.status !== "supported" || state.exhausted || state.refused)
      continue;
    const week = state.windows.find((w) => w.id === "seven_day");
    if (
      !week ||
      !week.durationMs ||
      !week.resetsAt ||
      week.resetsAt > now + week.durationMs
    )
      continue;
    if (
      state.windows.some(
        (w) =>
          w.limited ||
          !Number.isFinite(w.usedPercent) ||
          w.usedPercent < 0 ||
          w.usedPercent >=
            (w.id === "five_hour" ? FIVE_HOUR_AHEAD_PERCENT : 100) ||
          !Number.isFinite(w.sampledAt) ||
          w.sampledAt > now ||
          now - w.sampledAt > MAX_CURRENT_AGE_MS ||
          (w.resetsAt !== null && w.resetsAt <= now),
      )
    )
      continue;
    const remaining = 100 - week.usedPercent;
    choices.push({
      agent,
      remaining,
      lag: remaining - (100 * (week.resetsAt - now)) / week.durationMs,
    });
  }
  const behind = choices.some((c) => c.lag > 0);
  return choices
    .map((c) => ({
      agent: c.agent,
      weight: behind ? Math.max(0, c.lag) : c.remaining,
    }))
    .filter((c) => c.weight > 0);
}

export function chooseAgent(
  weights: ReturnType<typeof usageWeights>,
  draw: number,
) {
  let target = draw * weights.reduce((sum, c) => sum + c.weight, 0);
  for (const { agent, weight } of weights) {
    if (target < weight) return agent;
    target -= weight;
  }
  return null;
}

export function routerAgents(input: string): string[] {
  const request = JSON.parse(input);
  if (
    request?.v !== 1 ||
    !Array.isArray(request.agents) ||
    !request.agents.every((a: unknown) => typeof a === "string")
  ) {
    throw new Error("invalid casm router request");
  }
  return request.agents.filter((a: string) => Object.hasOwn(providers, a));
}

if (import.meta.main) {
  const agents = process.argv.slice(2);
  const router = agents.length === 1 && agents[0] === "--router";
  const allowed = router
    ? routerAgents(readFileSync(0, "utf8"))
    : agents.length
      ? agents
      : Object.keys(providers);
  const names = Object.entries(providers)
    .filter(([agent]) => allowed.includes(agent))
    .map(([, provider]) => provider);
  if (!names.length || allowed.some((a) => !Object.hasOwn(providers, a))) {
    throw new Error("usage: casm-usage [claude|codex|agy ...]");
  }
  const result = spawnSync(
    "ai-usage",
    ["current", ...names, "--json", "--timeout", "10"],
    {
      encoding: "utf8",
      timeout: 15000,
    },
  );
  if (result.error) throw result.error;
  if (result.stderr) process.stderr.write(result.stderr);
  if (!result.stdout.trim()) throw new Error("ai-usage returned no data");
  const usage: UsageResponse = JSON.parse(result.stdout);
  if (usage.v !== 1 || !usage.providers)
    throw new Error("invalid ai-usage response");
  const weights = usageWeights(usage, allowed, Date.now());
  const agent = chooseAgent(weights, Math.random());
  if (router) {
    console.log(JSON.stringify(agent ? { v: 1, agent } : { v: 1, wait: true }));
  } else {
    console.log(JSON.stringify({ agent, weights }));
    if (!agent) process.exitCode = 1;
  }
}
