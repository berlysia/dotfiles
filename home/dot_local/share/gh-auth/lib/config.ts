import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// A GitHub access token lives 8 hours; the agents must stop at least 10
// minutes before it expires so a held token never outlives its validity.
export const MAX_AGENT_LIFETIME_MINUTES = 8 * 60 - 10;

export type GhAuthConfig = {
  agentLifetimeMinutes: number;
  companyOrgs: readonly string[];
  onePassword: { orgOauthRef: string };
  promptOnShellStart: boolean;
};

export type ConfigResult =
  | { ok: true; config: GhAuthConfig }
  | { ok: false; reason: string };

export function defaultConfigPath(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
  return path.join(base, "gh-auth", "config.json");
}

export function parseConfig(raw: unknown): ConfigResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "config is not an object" };
  }
  const r = raw as Record<string, unknown>;
  const minutes = r.agentLifetimeMinutes;
  if (
    typeof minutes !== "number" ||
    !Number.isInteger(minutes) ||
    minutes <= 0
  ) {
    return {
      ok: false,
      reason: "agentLifetimeMinutes must be a positive integer",
    };
  }
  if (minutes >= MAX_AGENT_LIFETIME_MINUTES) {
    return {
      ok: false,
      reason: `agentLifetimeMinutes must be below ${MAX_AGENT_LIFETIME_MINUTES}`,
    };
  }
  const orgs = r.companyOrgs;
  if (
    !Array.isArray(orgs) ||
    !orgs.every((o) => typeof o === "string" && o.length > 0)
  ) {
    return {
      ok: false,
      reason: "companyOrgs must be a list of non-empty strings",
    };
  }
  // Owners are compared lowercased; an uppercase entry would never match.
  if (orgs.some((o) => o !== o.toLowerCase())) {
    return { ok: false, reason: "companyOrgs must be lowercase" };
  }
  const op = r.onePassword;
  if (
    typeof op !== "object" ||
    op === null ||
    typeof (op as Record<string, unknown>).orgOauthRef !== "string"
  ) {
    return { ok: false, reason: "onePassword.orgOauthRef must be a string" };
  }
  if (typeof r.promptOnShellStart !== "boolean") {
    return { ok: false, reason: "promptOnShellStart must be a boolean" };
  }
  return {
    ok: true,
    config: {
      agentLifetimeMinutes: minutes,
      companyOrgs: orgs as string[],
      onePassword: { orgOauthRef: (op as { orgOauthRef: string }).orgOauthRef },
      promptOnShellStart: r.promptOnShellStart,
    },
  };
}

export function readConfig(file: string = defaultConfigPath()): ConfigResult {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, reason: `cannot read ${file}: ${code}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${file} is not valid JSON` };
  }
  return parseConfig(raw);
}
