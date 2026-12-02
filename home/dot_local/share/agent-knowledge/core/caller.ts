import { parseScope } from "./paths.ts";

/**
 * Channel-separated mutation authorization (pure core policy).
 *
 * Security boundary model (`plan-1.md` T4, `ADR-0032` / `ADR-0101` parity):
 * - `channel === "mcp"` statically denies `global` scope mutations and `retire`
 *   regardless of environment variables or TTY state (hard boundary for agents).
 * - `channel === "cli"` applies multi-layer fail-closed checks (TTY + blocked
 *   AI env vars + non-sandbox PID 1 + non-agent ancestor). Because a same-UID
 *   process could scrub env vars and allocate a PTY, the CLI check is
 *   explicitly documented as a misuse guard within the same-UID boundary.
 */

export const BLOCKED_AI_ENV_VARS = [
  "CASM_SELF",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_TRAJECTORY_ID",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "OPENCODE",
  "OPENCODE_SESSION_ID",
  "OPENCODE_TERMINAL",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "AI_AGENT",
] as const;

const BLOCKED_AI_ENV_SET = new Set<string>(BLOCKED_AI_ENV_VARS);
const BLOCKED_AI_ENV_PATTERN =
  /^(?:OPENCODE.*|CODEX_SANDBOX.*|CLAUDECODE|CLAUDE_CODE_.*|AI_AGENT)$/;

export const SANDBOX_PID1_NAMES = new Set(["exe", "bwrap", "sandbox"]);
export const AGENT_ANCESTOR_NAMES = new Set([
  "agy",
  "antigravity",
  "claude",
  "codex",
  "casm",
  "opencode",
]);

export type CallerChannel = "cli" | "mcp";

export type ProcChainEntry = {
  pid: number;
  comm: string;
  ppid: number;
};

export type ProcessChainInspection =
  | {
      ok: true;
      entries: readonly ProcChainEntry[];
      pid1Comm: string | null;
    }
  | {
      ok: false;
      reason: string;
    };

export type CallerFacts = {
  channel: CallerChannel;
  stdinIsTty: boolean;
  stdoutIsTty: boolean;
  envNames: readonly string[];
  processChain: ProcessChainInspection;
  platform: string;
};

export type MutationOp =
  | { kind: "write"; scope: string }
  | { kind: "supersedes"; scope: string; targetScope?: string }
  | { kind: "verify"; scope: string }
  | { kind: "retire" };

export type AuthDecision =
  | { ok: true }
  | { ok: false; code: string; reason: string };

function posixBasename(p: string): string {
  const stripped = p.replace(/\/+$/, "");
  if (stripped === "") return "";
  const idx = stripped.lastIndexOf("/");
  return idx === -1 ? stripped : stripped.slice(idx + 1);
}

function isAgentComm(comm: string): boolean {
  const base = posixBasename(comm).toLowerCase();
  return AGENT_ANCESTOR_NAMES.has(base) || base.startsWith("antigravity");
}

function isSandboxPid1Comm(comm: string): boolean {
  return SANDBOX_PID1_NAMES.has(posixBasename(comm).toLowerCase());
}

export function hasBlockedAiEnv(envNames: readonly string[]): boolean {
  for (const name of envNames) {
    if (BLOCKED_AI_ENV_SET.has(name) || BLOCKED_AI_ENV_PATTERN.test(name)) {
      return true;
    }
  }
  return false;
}

export function requiresHumanTerminal(op: MutationOp): boolean {
  if (op.kind === "retire") return true;
  if (parseScope(op.scope)?.kind === "global") return true;
  if (
    op.kind === "supersedes" &&
    op.targetScope !== undefined &&
    parseScope(op.targetScope)?.kind === "global"
  ) {
    return true;
  }
  return false;
}

export function authorizeMutation(
  facts: CallerFacts,
  op: MutationOp,
): AuthDecision {
  if (!requiresHumanTerminal(op)) {
    return { ok: true };
  }

  if (facts.channel === "mcp") {
    return {
      ok: false,
      code: "mcp-forbidden",
      reason:
        "Operation targeting global scope or retire is forbidden via MCP channel",
    };
  }

  if (!facts.stdinIsTty || !facts.stdoutIsTty) {
    return {
      ok: false,
      code: "human-tty-required",
      reason:
        "Interactive TTY on stdin and stdout is required for this operation",
    };
  }

  // Intentionally omit matched variable name so error text never coaches env stripping
  if (hasBlockedAiEnv(facts.envNames)) {
    return {
      ok: false,
      code: "agent-env-forbidden",
      reason: "Human-only operation refused inside an agent environment",
    };
  }

  if (!facts.processChain.ok) {
    return {
      ok: false,
      code: "process-inspect-failed",
      reason: `Cannot verify caller process chain (${facts.processChain.reason})`,
    };
  }

  let visitedPid1 = false;
  for (const entry of facts.processChain.entries) {
    if (entry.pid === 1) {
      visitedPid1 = true;
      if (isSandboxPid1Comm(entry.comm)) {
        return {
          ok: false,
          code: "sandbox-pid1-forbidden",
          reason: `Human-only operation refused under sandbox init (${posixBasename(entry.comm)})`,
        };
      }
    }
    if (isAgentComm(entry.comm)) {
      return {
        ok: false,
        code: "agent-ancestor-forbidden",
        reason: `Human-only operation refused under agent ancestor (${posixBasename(entry.comm)})`,
      };
    }
  }

  if (!visitedPid1 && facts.platform === "linux") {
    const pid1 = facts.processChain.pid1Comm;
    if (pid1 === null) {
      return {
        ok: false,
        code: "process-inspect-failed",
        reason: "Cannot inspect Linux PID 1",
      };
    }
    if (isSandboxPid1Comm(pid1)) {
      return {
        ok: false,
        code: "sandbox-pid1-forbidden",
        reason: `Human-only operation refused under sandbox init (${posixBasename(pid1)})`,
      };
    }
    if (isAgentComm(pid1)) {
      return {
        ok: false,
        code: "agent-ancestor-forbidden",
        reason: `Human-only operation refused under agent init (${posixBasename(pid1)})`,
      };
    }
  }

  return { ok: true };
}
