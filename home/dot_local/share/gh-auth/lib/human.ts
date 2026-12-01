import { closeSync, openSync } from "node:fs";

// Accident guard, not a boundary: an AI that clears its environment and runs
// with a terminal is taken for a human. Unlocking itself still needs the
// passphrase or the 1Password approval.

// is_human.sh's list, plus the variables the hooks use to spot an agent.
export const AI_ENV_NAMES = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "AI_AGENT",
  "ANTIGRAVITY_AGENT",
  "OPENCODE",
  "OPENCODE_SESSION_ID",
  "OPENCODE_TERMINAL",
] as const;

export function hasAiEnv(env: NodeJS.ProcessEnv): boolean {
  return AI_ENV_NAMES.some((name) => (env[name] ?? "") !== "");
}

export function canOpenTty(): boolean {
  try {
    closeSync(openSync("/dev/tty", "r+"));
    return true;
  } catch {
    return false;
  }
}

export function isHuman(
  env: NodeJS.ProcessEnv = process.env,
  ttyOpens: () => boolean = canOpenTty,
): boolean {
  return !hasAiEnv(env) && ttyOpens();
}
