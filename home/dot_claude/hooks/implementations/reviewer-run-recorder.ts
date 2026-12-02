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
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { resolve } from "node:path";
import { defineHook } from "cc-hooks-ts";
import {
  isRecordedAgentSlug,
  REVIEWER_SLUGS,
} from "../lib/workflow-review-core.ts";
import { getProjectRoot } from "../lib/project-root.ts";
import {
  buildLedgerLine,
  isReviewRoundOpen,
  isWorkflowDocName,
  parseMetadata,
  reasonLabel,
  type ReviewFailureReason,
} from "../lib/workflow-review-meta.ts";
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

/** Documents larger than this are not read for the open-round judgment. */
const MAX_DOC_BYTES = 1024 * 1024;

/**
 * Workflow documents directly in `wfDir` whose newest review round is not
 * stamped. Unreadable or oversized files count as not open: this only decides
 * whether a warning is shown, never what the ledger records.
 */
function listOpenDocs(wfDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(wfDir).filter(isWorkflowDocName).sort();
  } catch {
    return [];
  }
  const open: string[] = [];
  for (const name of names) {
    try {
      const path = resolve(wfDir, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > MAX_DOC_BYTES) continue;
      if (isReviewRoundOpen(readFileSync(path, "utf8"))) open.push(name);
    } catch {
      // fail-open: skip
    }
  }
  return open;
}

function buildWarning(
  reason: ReviewFailureReason,
  openDocs: string[],
  reviewer: string,
): string {
  const targets = openDocs.length > 0 ? openDocs : ["<doc>"];
  const commands = targets
    .map((doc) => `workflow-cli review-brief ${doc} ${reviewer}`)
    .join(" / ");
  const docs =
    openDocs.length > 0
      ? `未 stamp の round がある文書: ${openDocs.join(", ")}。`
      : "";
  return `[reviewer-run-recorder] この起動は文書に結び付かず、stamp に数えられない（${reasonLabel(reason)}）。${docs}review の依頼文は \`${commands}\` の出力を 1 行目から渡して作り直す。この起動が review でなければ無視してよい。`;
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

    const parsed = parseMetadata(
      typeof toolInput?.prompt === "string" ? toolInput.prompt : "",
      resolution.dir,
      subagentType,
    );
    const line = buildLedgerLine({
      session: context.input.session_id,
      subagentType,
      at: new Date().toISOString(),
      result: parsed,
    });
    // A subagent_type that cannot be written safely is neither recorded nor
    // reported: the launch is not one `stamp` could ever count.
    if (line === null) return context.success({});
    appendReviewerRun(resolution.dir, line);
    if (parsed.ok) return context.success({});
    const openDocs = listOpenDocs(resolution.dir);
    if (parsed.reason === "no-line" && openDocs.length === 0)
      return context.success({});
    return context.json({
      event: "PostToolUse",
      output: {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: buildWarning(
            parsed.reason,
            openDocs,
            subagentType.split(":").at(-1) ?? subagentType,
          ),
        },
      },
    });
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
