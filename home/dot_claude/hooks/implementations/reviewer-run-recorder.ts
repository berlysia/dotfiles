#!/usr/bin/env -S bun run --silent

/**
 * PostToolUse(Agent) ledger for spec K5's `workflow-cli stamp` reviewer
 * verification: records that a reviewer subagent actually ran this session,
 * so `stamp` can refuse to write a verdict when the model claims reviews
 * happened but the Agent tool was never invoked with that subagent_type.
 *
 * Only reviewer-named subagents are recorded
 * (`isRecordedAgentSlug`, derived from the same rosters
 * `workflow-review-core.ts` uses — no third copy of the reviewer set, spec K5
 * architecture-strategist finding). Explore / general-purpose / any other
 * subagent_type is ignored.
 */

import {
  closeSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { defineHook } from "cc-hooks-ts";
import {
  isRecordedAgentSlug,
  REVIEWER_SLUGS,
} from "../lib/workflow-review-core.ts";
import { getProjectRoot } from "../lib/project-root.ts";
import { resolveWorkflowDir } from "../lib/workflow-resolve.ts";
import "../types/tool-schemas.ts";

const LEDGER_FILENAME = "reviewer-runs.log";

/**
 * The reviewer slug set and the "is this launch ledgered" rule live in
 * `workflow-review-core.ts` so this hook cannot drift from the rosters it
 * exists to ledger runs for. A recorded `subagent_type` is normalized to its
 * last `:`-separated segment before lookup, so a plugin-namespaced run of a
 * same-named agent (e.g. `some-plugin:review:security-vulnerability-analyzer`)
 * is still counted — an accepted behaviour, not a plugin-agent allowance.
 * Re-exported for the existing tests.
 */
export { REVIEWER_SLUGS };

function metadata(
  prompt: string,
  wfDir: string,
  slug: string,
): { suffix: string; reason?: string } {
  const lines = prompt.split("\n");
  const matches = lines.filter((line) => line.startsWith("workflow-review: "));
  if (matches.length === 0) return { suffix: "" };
  const index = lines[0] === "executor: codex" ? 5 : 0;
  if (matches.length > 1 || !lines[index]?.startsWith("workflow-review: "))
    return { suffix: "", reason: "multiple lines" };
  let value: { doc?: string; round?: number; reviewer?: string };
  try {
    value = JSON.parse(lines[index].slice("workflow-review: ".length));
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error();
  } catch {
    return { suffix: "", reason: "invalid json" };
  }
  if (!Number.isInteger(value.round) || (value.round ?? 0) < 1)
    return { suffix: "", reason: "invalid round" };
  if (
    typeof value.reviewer !== "string" ||
    value.reviewer.split(":").at(-1) !== slug.split(":").at(-1)
  )
    return { suffix: "", reason: "reviewer mismatch" };
  if (typeof value.doc !== "string" || dirname(value.doc) !== wfDir)
    return { suffix: "", reason: "doc outside wfDir" };
  const name = basename(value.doc);
  if (/[\t\r\n]/.test(name) || name === ".md" || !name.endsWith(".md"))
    return { suffix: "", reason: "doc outside wfDir" };
  return { suffix: `\t${name}\t${value.round}` };
}

const hook = defineHook({
  trigger: { PostToolUse: true },
  run: async (context) => {
    if (context.input.tool_name !== "Agent") {
      return context.success({});
    }

    const toolInput = context.input.tool_input as
      | { subagent_type?: unknown; prompt?: unknown }
      | undefined;
    const subagentType = toolInput?.subagent_type;
    if (typeof subagentType !== "string" || subagentType.length === 0) {
      return context.success({});
    }
    if (!isRecordedAgentSlug(subagentType)) {
      return context.success({});
    }

    const cwd = getProjectRoot();
    const resolution = resolveWorkflowDir({
      cwd,
      sessionId: context.input.session_id,
    });
    if (resolution.source === "unresolvable") {
      return context.success({});
    }

    const parsed = metadata(
      typeof toolInput?.prompt === "string" ? toolInput.prompt : "",
      resolution.dir,
      subagentType,
    );
    appendReviewerRun(
      resolution.dir,
      `${context.input.session_id}\t${subagentType}\t${new Date().toISOString()}${parsed.suffix}`,
    );
    if (parsed.reason)
      return context.json({
        event: "PostToolUse",
        output: {
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: `workflow-review: ${parsed.reason}; this run was recorded without a document, so stamp will not count it. Relaunch the reviewer with the workflow-review line printed by \`workflow-cli round\` or \`stamp\`, placed on line 1 (line 6 after an executor: codex request).`,
          },
        },
      });
    return context.success({});
  },
});

/**
 * Append one line to `<wfDir>/reviewer-runs.log` with a single write on an
 * O_APPEND descriptor. Reviewers launched in one message run this hook as
 * concurrent processes; O_APPEND makes each line land intact, where a
 * read-modify-write of the whole file would let one process overwrite
 * another's line. The ledger is not capped: it is per-session, `stamp` reads
 * only the lines at or after the round baseline, and trimming would need the
 * rewrite this avoids. O_NOFOLLOW refuses a symlinked ledger path (mirrors
 * `workflow-bash-sync.ts`'s tripwire baseline hardening). Best-effort
 * throughout: a ledger write failure must not surface to the model or block
 * the Agent call it is recording.
 */
function appendReviewerRun(wfDir: string, line: string): void {
  try {
    mkdirSync(wfDir, { recursive: true });
  } catch {
    // best-effort; fall through and let the open() below fail if it must
  }

  try {
    const fd = openSync(
      resolve(wfDir, LEDGER_FILENAME),
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_APPEND |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, `${line}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best-effort
  }
}

export default hook;

if (import.meta.main) {
  const { runHook } = await import("cc-hooks-ts");
  await runHook(hook);
}
