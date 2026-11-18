import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  cleanupSubagentWorktree,
  createWorktree,
  prepareDependencies,
  removeWorktree,
} from "./claude-worktree.ts";
import type { Deps } from "./claude-worktree-git.ts";
import type { CreateResult } from "./claude-worktree.ts";
import {
  createGit,
  defaultDeps,
  stripControlChars,
} from "./claude-worktree-git.ts";
import { linkSharedTmp } from "./shared-tmp.ts";

// Hook-level behaviour for the three events (spec K7 and its mapping table):
// parse the raw stdin JSON by hand, call the core, and turn the result into
// stdout / stderr / exit code. Entries only read stdin and write this result.
// Everything that reaches stderr passes through stripControlChars once, here,
// because it may carry git output and paths from the hook input.

export type HandlerResult = {
  stdout: string;
  stderr: string;
  exitCode: 0 | 1;
};

const SILENT_OK: HandlerResult = { stdout: "", stderr: "", exitCode: 0 };

function finish(
  exitCode: 0 | 1,
  stderrLines: readonly string[],
  stdout = "",
): HandlerResult {
  const stderr = stderrLines
    .map((line) => `${line.replace(/\r?\n/g, " ").trim()}\n`)
    .join("");
  return { stdout, stderr: stripControlChars(stderr), exitCode };
}

function parseObject(rawStdin: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdin);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quoteShell(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

export function formatWorktreeCreateFailure(
  failure: Extract<CreateResult, { ok: false }>,
): HandlerResult {
  const { reason, message, recovery, path } = failure;
  const command = recovery
    ? `; recovery: cd -- ${quoteShell(recovery.cwd)} && ${recovery.argv.map(quoteShell).join(" ")}`
    : "";
  return finish(1, [
    `worktree create failed (${reason}): ${message}${command}`,
    `worktree-create-failure: ${JSON.stringify({ v: 1, reason, message, recovery, path })}`,
  ]);
}

// WorktreeCreate: stdout is the worktree path on success and empty otherwise;
// exit 0 <=> success (I1). Every failure, including exceptions, exits 1. Once the
// worktree exists, preparing its dependencies can only add stderr lines: it never
// changes the path or the exit code (ADR-0033 K3).
export function handleWorktreeCreate(
  rawStdin: string,
  deps: Deps = defaultDeps(),
): HandlerResult {
  // The hook's time budget runs from here (K5).
  let startedAt: number;
  try {
    startedAt = deps.now();
  } catch (error) {
    return formatWorktreeCreateFailure({
      ok: false,
      reason: "git-failed",
      message: errorText(error),
      recovery: null,
      path: null,
    });
  }
  const input = parseObject(rawStdin);
  if (!input) {
    return formatWorktreeCreateFailure({
      ok: false,
      reason: "invalid-name",
      message: "WorktreeCreate: input is not a JSON object",
      recovery: null,
      path: null,
    });
  }
  const name = nonEmptyString(input["name"]);
  const cwd = nonEmptyString(input["cwd"]);
  if (name === null || cwd === null) {
    return formatWorktreeCreateFailure({
      ok: false,
      reason: "invalid-name",
      message: "WorktreeCreate: input needs string fields name and cwd",
      recovery: null,
      path: null,
    });
  }
  try {
    const result = createWorktree({ name, cwd }, deps);
    if (!result.ok) {
      return formatWorktreeCreateFailure(result);
    }
    const notices: string[] = [];
    try {
      const git = createGit(deps, startedAt);
      const common = git(
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        "read",
        cwd,
      );
      // Linking is best-effort: when git cannot answer (the hook's time budget
      // is spent), the worktree is still usable with a .tmp of its own.
      if (common.ok) {
        const commonDir = realpathSync(common.stdout);
        if (basename(commonDir) === ".git") {
          const sharedTmp = linkSharedTmp(
            result.path,
            dirname(commonDir),
            (path) => git(["check-ignore", "-q", path], "read", result.path).ok,
            join(commonDir, "info", "exclude"),
          );
          if (sharedTmp.kind === "warning")
            notices.push(`shared .tmp: ${sharedTmp.message}`);
        }
      }
    } catch (error) {
      notices.push(`shared .tmp: ${errorText(error)}`);
    }
    let preparation: string[];
    try {
      preparation = prepareDependencies(
        { name, path: result.path, reused: result.reused, startedAt },
        deps,
      );
    } catch (error) {
      preparation = [`dependency preparation failed: ${errorText(error)}`];
    }
    return finish(
      0,
      [...result.warnings, ...notices, ...preparation],
      `${result.path}\n`,
    );
  } catch (error) {
    return formatWorktreeCreateFailure({
      ok: false,
      reason: "git-failed",
      message: errorText(error),
      recovery: null,
      path: null,
    });
  }
}

// WorktreeRemove and SubagentStop share one entry and are told apart by
// hook_event_name. Input that cannot be classified does nothing and exits 0.
export function handleWorktreeCleanup(
  rawStdin: string,
  deps?: Deps,
): HandlerResult {
  const input = parseObject(rawStdin);
  if (!input) return SILENT_OK;
  switch (input["hook_event_name"]) {
    case "WorktreeRemove":
      return handleRemove(input, deps);
    case "SubagentStop":
      return handleSubagentStop(input, deps);
    default:
      return SILENT_OK;
  }
}

function handleRemove(
  input: Record<string, unknown>,
  deps?: Deps,
): HandlerResult {
  const worktreePath = nonEmptyString(input["worktree_path"]);
  if (worktreePath === null) {
    return finish(1, [
      "WorktreeRemove: input needs a string field worktree_path",
    ]);
  }
  // Claude Code always sends cwd; without it, fall back to the hook's own cwd.
  const cwd = nonEmptyString(input["cwd"]) ?? process.cwd();
  try {
    const result = removeWorktree({ worktreePath, cwd }, deps);
    if (!result.ok) {
      if (result.reason === "kept-work") {
        return finish(1, [
          `worktree kept (${result.detail}): ${worktreePath}; to clean up manually: git-worktree-cleanup ${quoteShell(worktreePath)}`,
        ]);
      }
      return finish(1, [
        `worktree remove refused (${result.reason}): ${result.message}`,
      ]);
    }
    const lines: string[] = [];
    if (result.snapshot) {
      const { ref, recovery, log } = result.snapshot;
      return finish(0, [
        `worktree snapshot ${ref}; restore: ${recovery.argv.map(quoteShell).join(" ")}; history: ${log.argv.map(quoteShell).join(" ")}`,
      ]);
    }
    if (result.keptBranch) {
      const { name, reason } = result.keptBranch;
      const resumable =
        reason === "tip-moved" ||
        reason === "reflog-not-single-creation" ||
        reason === "has-ignored";
      lines.push(
        `kept branch ${name}: ${reason}${resumable ? "; next create re-attaches it" : ""}`,
      );
      if (reason === "prunable" || reason === "remove-incomplete") {
        lines.push("to drop the stale registration, run: git worktree prune");
      }
    }
    return finish(0, lines);
  } catch (error) {
    return finish(1, [`worktree remove failed: ${errorText(error)}`]);
  }
}

// SubagentStop must never block the subagent's stop, so every path exits 0
// (an exit 2 here would keep the subagent running).
function handleSubagentStop(
  input: Record<string, unknown>,
  deps?: Deps,
): HandlerResult {
  const agentId = input["agent_id"];
  const cwd = nonEmptyString(input["cwd"]);
  if (typeof agentId !== "string" || cwd === null) {
    return finish(0, [
      "SubagentStop: agent_id or cwd is missing; nothing cleaned up",
    ]);
  }
  try {
    const result = cleanupSubagentWorktree({ agentId, cwd }, deps);
    switch (result.action) {
      case "none":
        return SILENT_OK;
      case "removed":
        return result.keptBranch
          ? finish(0, [
              `kept branch ${result.keptBranch.name}: ${result.keptBranch.reason}`,
            ])
          : SILENT_OK;
      case "kept":
        return finish(0, [
          `subagent worktree kept: ${result.detail}`,
          ...(result.note === undefined ? [] : [result.note]),
        ]);
    }
  } catch (error) {
    return finish(0, [`subagent worktree cleanup failed: ${errorText(error)}`]);
  }
}
