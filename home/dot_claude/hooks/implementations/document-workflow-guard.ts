#!/usr/bin/env -S bun run --silent

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { defineHook } from "cc-hooks-ts";
import { hasPrefilledAnswer } from "../lib/ask-user-question-input.ts";
import {
  parserGiveUpMark,
  parserGiveUpReasonSince,
} from "../lib/bash-parser.ts";
import { getCommandFromToolInput } from "../lib/command-parsing.ts";
import { createDenyResponse } from "../lib/context-helpers.ts";
import {
  GUARDED_HOME_PATHS,
  isDeliveryPolicyQuestion,
  judgeDeliveryPolicyBash,
  namesDeliveryPolicyPath,
  passwdHome,
} from "../lib/delivery-policy.ts";
import { prepareDenyInput } from "../lib/deny-input.ts";
import {
  createStartIndex,
  type OracleMatcher,
  type TextMatcher,
} from "../lib/linear-match.ts";
import { GUARDED_TOOLS } from "../lib/guarded-tools.ts";
import {
  hasParentSegment,
  isUnderRoot,
  resolveWithMissingTail as resolvePhysical,
} from "../lib/path-containment.ts";
import { getProjectRoot } from "../lib/project-root.ts";
import { expandTilde } from "../lib/path-utils.ts";
import { sanitizeForDisplay } from "../lib/sanitize-display.ts";
import { spellWorktreeTmp } from "../lib/shared-tmp.ts";
import { collectTempRoots } from "../lib/temp-roots.ts";
import {
  appendOffPlanLog,
  DELEGATION_USES_LOG,
  recordDelegatedOffPlanWrite,
  recordDelegationUse,
} from "../lib/workflow-audit-log.ts";
import {
  AGY_APPROVAL_CONSUMED,
  APPROVALS_LOG,
  isApprovalLikeQuestion,
  isApprovalShapedPrompt,
} from "../lib/workflow-approval.ts";
import { CASM_REQUESTS, CASM_RUNS } from "../lib/workflow-casm-names.ts";
import { resolveWithMissingTail } from "../lib/workflow-fs.ts";
import { LENIENT_APPROVED_LINE } from "../lib/workflow-marker.ts";
import { resolveWorkflowPaths } from "../lib/workflow-paths.ts";
import { resolveWorkflowDir } from "../lib/workflow-resolve.ts";
import {
  classifyExemption,
  evaluateTarget,
  formatGateDiagnosis,
  implementationPhaseBasis,
  isWorkflowActive,
  readWorkflowState,
  type TargetEvaluation,
} from "../lib/workflow-gate.ts";
import "../types/tool-schemas.ts";

// Tools that schedule a prompt to fire later. A set of which kind of branch
// the guard takes, not of which tools it is registered for (GUARDED_TOOLS), so
// it lives here.
const SCHEDULING_TOOLS = new Set(["CronCreate", "ScheduleWakeup"]);

/**
 * Appended to every deny so a blocked throwaway write learns where it can go.
 * Literal paths outside the project are already allowed; what was missing was
 * the pointer (session 115e2d54 hit three denies in a row). The destinations
 * are narrowed on purpose -- the model acts on this text, and "anywhere
 * outside the project" would include $HOME and other repositories.
 *
 * Kept in step with the matching rule in rules/workflow.md (CRITICAL section).
 * Not passed through sanitizeForDisplay: that strips the backticks. Why this
 * is a hint rather than an in-project `.tmp/` exemption:
 * docs/decisions/0018-workflow-gate-no-in-project-scratch-exemption.md.
 */
const SCRATCH_HINT =
  "hint: if this is throwaway work, put it only under the session scratchpad or a fresh `mktemp -d` directory — never in other repositories, $HOME, or dotfiles. Run `mktemp -d` first, then write the printed path literally in the next command: targets are read as literal text, so shell variables are not expanded and `cd` is not followed.";

function withScratchHint(reason: string): string {
  return `${reason}\n${SCRATCH_HINT}`;
}

const ASK_PREFILLED_DENY =
  "承認の質問の回答はユーザーが選ぶものであり、`answers` / `annotations` をモデルが入力することはできない。`workflow-cli ask-approval` の出力をそのまま AskUserQuestion に渡す";

const DELIVERY_POLICY_ASK_DENY =
  "Delivery policy の質問の回答はユーザーが選ぶものであり、`answers` / `annotations` をモデルが入力することはできない。`~/.local/bin/delivery-policy ask` の出力をそのまま AskUserQuestion に渡す";

interface WriteAnalysis {
  isWriteLike: boolean;
  targets: string[];
}

const hook = defineHook({
  trigger: { PreToolUse: true },
  run: async (context) => {
    // Taken outside the try: the catch below allows the call on an internal
    // error, and must not do so for a command the parser stopped analysing.
    const giveUpMark = parserGiveUpMark();
    try {
      const { tool_name, tool_input } = context.input;
      if (!GUARDED_TOOLS.has(tool_name)) {
        return context.success({});
      }

      // AskUserQuestion is handled on its own and always returns: the answer
      // to an approval question is the user's, so a model-supplied `answers`
      // or `annotations` on one is refused (spec K4). Decided from the input
      // alone, before any workflow state is read.
      if (tool_name === "AskUserQuestion") {
        try {
          const questions = (tool_input as { questions?: unknown } | null)
            ?.questions;
          if (
            isApprovalLikeQuestion(questions) &&
            hasPrefilledAnswer(tool_input)
          ) {
            return context.json(createDenyResponse(ASK_PREFILLED_DENY));
          }
          if (
            isDeliveryPolicyQuestion(questions) &&
            hasPrefilledAnswer(tool_input)
          ) {
            return context.json(createDenyResponse(DELIVERY_POLICY_ASK_DENY));
          }
          return context.success({});
        } catch {
          // Reading the input itself failed. Treat a present answers /
          // annotations as the thing to refuse, so a model cannot push the
          // check into an exception and get `answers` through.
          try {
            if (hasPrefilledAnswer(tool_input)) {
              return context.json(createDenyResponse(ASK_PREFILLED_DENY));
            }
            return context.json({
              event: "PreToolUse",
              output: {
                systemMessage:
                  "[document-workflow-guard] could not read the AskUserQuestion input to check it for pre-filled answers; allowing the call because it carries no answers.",
              },
            });
          } catch {
            return context.json(createDenyResponse(ASK_PREFILLED_DENY));
          }
        }
      }

      // Issue J: a fired scheduled prompt reaches approval-recorder looking
      // like a typed one (`source` is absent for both in Claude Code
      // 2.1.287), so the only place to refuse it is when it is scheduled.
      // Decided on the prompt text alone, before any workflow state is read,
      // and fail-closed: the outer catch below fails open.
      if (SCHEDULING_TOOLS.has(tool_name)) {
        try {
          const prompt =
            typeof tool_input === "object" && tool_input !== null
              ? (tool_input as { prompt?: unknown }).prompt
              : undefined;
          if (isApprovalShapedPrompt(prompt)) {
            return context.json(
              createDenyResponse(
                "承認はユーザーが行うものであり、予約プロンプトでは記録しない（課題 J）。`承認` / `approve` のみのプロンプトは予約できない。承認が必要な場合は `workflow-cli ask-approval` の出力で AskUserQuestion を出すか、ユーザーに会話で `approve` と入力してもらう",
              ),
            );
          }
          return context.success({});
        } catch {
          return context.json(
            createDenyResponse(
              "予約プロンプトを検査できなかったため予約を停止した（課題 J）。承認はユーザーが行うものであり、承認が必要な場合は `workflow-cli ask-approval` の出力で AskUserQuestion を出すか、ユーザーに会話で `approve` と入力してもらう",
            ),
          );
        }
      }

      const cwd = getToolCwd();
      const projectRoot = getProjectRoot();

      // The delivery-policy ledger and the code that decides on it are
      // protected whatever the workflow state is, and before the workflow
      // dir is resolved: an unresolvable dir returns below without enforcing.
      const deliveryPolicyReason = checkDeliveryPolicyAccess(
        tool_name,
        tool_input,
        cwd,
      );
      if (deliveryPolicyReason !== null) {
        return context.json(createDenyResponse(deliveryPolicyReason));
      }

      const resolution = resolveWorkflowDir({
        cwd: projectRoot,
        sessionId: context.input.session_id,
      });
      // The `unresolvable` early return is deliberately not silent here, unlike
      // the other four hooks that share this shape. Two reasons: (1) fs
      // failures (ELOOP/EACCES on the containment check) land here because
      // `workflow-fs.ts` folds them into the predicate's `false`, so this is
      // the only place K10's exception visibility can reach them -- nothing
      // throws. (2) `resolution.reason` already names which check failed, and
      // `workflow-resolve.ts`'s docstring requires that a message built from it
      // name the check, not a guessed cause.
      if (resolution.source === "unresolvable") {
        return context.json({
          event: "PreToolUse",
          output: {
            systemMessage:
              resolution.reason === "invalid-session-id"
                ? "[document-workflow-guard] the session id is malformed, so no workflow directory could be derived; the gate is not enforcing for this call."
                : "[document-workflow-guard] could not verify that the derived workflow directory is a strict descendant of <project root>/.tmp/sessions; the gate is not enforcing for this call.",
          },
        });
      }
      const wfDir = resolution.dir;

      // K9: approval is a human utterance recorded by approval-recorder. A
      // tool write that makes a document read as approved, or touches a
      // ledger, is refused whatever phase the workflow is in -- the gate
      // would still hold (K8), but the document would mislead both the
      // human and the model into thinking it was approved (#221).
      const approvalWriteReason = checkApprovalWrite(
        tool_name,
        tool_input,
        cwd,
        projectRoot,
        wfDir,
      );
      if (approvalWriteReason !== null) {
        return context.json(createDenyResponse(approvalWriteReason));
      }

      if (tool_name === "Bash") {
        const rawCmd =
          typeof tool_input === "object" &&
          tool_input !== null &&
          typeof (tool_input as { command?: unknown }).command === "string"
            ? (tool_input as { command: string }).command
            : null;
        if (rawCmd !== null) {
          const approveReason = await workflowApproveDenyReason(rawCmd);
          if (approveReason !== null) {
            return context.json(createDenyResponse(approveReason));
          }
        }
      }

      const exemptionOf = (path: string) =>
        classifyExemption(resolve(cwd, expandTilde(path)), projectRoot, wfDir);

      const wfPaths = resolveWorkflowPaths(wfDir);
      if (!isWorkflowActive(wfPaths, readWorkflowState(wfPaths.state))) {
        return context.success({});
      }

      const warnOnly = process.env.DOCUMENT_WORKFLOW_WARN_ONLY === "1";
      const twoLayer = existsSync(wfPaths.spec);
      const wfDirLabel = sanitizeForDisplay(resolution.relative);
      const docLabel = `${wfDirLabel}/${twoLayer ? "spec.md" : "plan.md"}`;
      const emptyTargetDenyReason = sanitizeForDisplay(
        "Document workflow gate: this command was classified as write-like but the guard could not determine which files it writes, so it was refused conservatively. Re-run with the target paths written explicitly.",
      );

      if (tool_name === "Bash") {
        const command = getCommandFromToolInput("Bash", tool_input) || "";
        // K3's interpreter-write check only fires while the design gate is
        // closed (spec K3): once implementation phase is active, a Write/Edit
        // to an owned target already goes through the normal (non-conservative)
        // per-target check below, so hard-blocking every interpreter
        // invocation regardless of approval would add friction without
        // preventing anything the gate still protects.
        //
        // The check opens only on a plan the user approved: an inline
        // script's targets are not matched against the Scope or the protected
        // paths, so delegation alone must not lift it.
        const gateClosed =
          implementationPhaseBasis(wfDir, wfPaths, twoLayer, projectRoot) !==
          "approved";
        const analysis = await analyzeBashWrite(
          command,
          cwd,
          wfDir,
          gateClosed,
        );
        // The fragments of a command the parser stopped analysing are
        // incomplete, so they cannot show that it writes nothing.
        const giveUpReason = parserGiveUpReasonSince(giveUpMark);
        if (giveUpReason !== null) {
          if (warnOnly) {
            console.error(
              "[document-workflow-guard][would-block] Bash: parser limits",
            );
            return context.success({});
          }
          return context.json(createDenyResponse(giveUpReason));
        }
        const ledgerReason = await bashLedgerWriteReason(
          command,
          analysis.targets,
          cwd,
          projectRoot,
        );
        if (ledgerReason !== null) {
          return context.json(createDenyResponse(ledgerReason));
        }
        const casmDeny = await casmGateDenyReason(
          command,
          gateClosed,
          cwd,
          projectRoot,
        );
        if (casmDeny !== null) {
          if (warnOnly) {
            console.error(
              `[document-workflow-guard][would-block] Bash: ${casmDeny}`,
            );
            return context.success({});
          }
          return context.json(createDenyResponse(casmDeny));
        }
        if (!analysis.isWriteLike) {
          return context.success({});
        }

        const targetCount = analysis.targets.length;
        if (
          targetCount > 0 &&
          analysis.targets.every((t) => exemptionOf(t) === "workflow-document")
        ) {
          return context.success({});
        }
        if (
          targetCount > 0 &&
          analysis.targets.every((t) => exemptionOf(t) === "outside-project")
        ) {
          return context.success({});
        }

        // Classified as write-like with zero targets means "could not tell
        // what it writes", not "writes nothing" (research.md §10.14).
        let reasonForThisCall = emptyTargetDenyReason;
        if (analysis.targets.length > 0) {
          const evaluations = analysis.targets.map((target) =>
            evaluateTarget({
              wfDir,
              target: resolve(cwd, expandTilde(target)),
              projectRoot,
              label: target,
            }),
          );
          const blockedIndex = evaluations.findIndex(isBlocked);
          if (blockedIndex === -1) {
            const delegatedOffPlan: DelegatedOffPlan[] = [];
            evaluations.forEach((evaluation, i) => {
              if (evaluation.kind !== "no-plan-owner") return;
              const target = analysis.targets[i] ?? "";
              console.error(
                `[document-workflow-guard][off-plan] Bash target \`${target}\` is not listed in any plan-N.md Files section; allowed under implementation-phase relaxation. Recorded in \`${wfDirLabel}/off-plan-writes.log\`.`,
              );
              appendOffPlanLog(wfDir, "Bash", target);
              if (evaluation.phaseBasis === "delegated-only") {
                delegatedOffPlan.push({
                  target: resolve(cwd, expandTilde(target)),
                  label: target,
                  specHash: evaluation.specHash,
                });
              }
            });
            // The first-use notice comes first so the off-plan one cannot bury it.
            const notices = [
              delegationNotice(wfDir, wfDirLabel, evaluations),
              delegatedOffPlanNotice(wfDir, wfDirLabel, delegatedOffPlan),
            ].filter((notice): notice is string => notice !== null);
            return notices.length === 0
              ? context.success({})
              : context.json({
                  event: "PreToolUse",
                  output: { systemMessage: notices.join("\n") },
                });
          }
          const blocked = evaluations[blockedIndex];
          if (blocked && isBlocked(blocked)) {
            reasonForThisCall = formatGateDiagnosis(
              blocked.diagnosis,
              sanitizeForDisplay(analysis.targets[blockedIndex] ?? ""),
              docLabel,
            );
          }
        }

        if (warnOnly) {
          console.error(
            `[document-workflow-guard][would-block] Bash: ${command}`,
          );
          return context.success({});
        }
        const { individualCommands } = await prepareDenyInput(command);
        const interpreterHeredoc = individualCommands.some((part) => {
          const main = extractMainCommand(splitShellWords(part));
          return (
            main &&
            INTERPRETER_NAMES.has(main.name.toLowerCase()) &&
            HEREDOC_MARKER_REGEX.test(part)
          );
        });
        const hint = interpreterHeredoc
          ? " interpreter heredoc bodies are scanned for redirections; write the script to a file in the scratchpad and run it."
          : "";
        return context.json(
          createDenyResponse(withScratchHint(reasonForThisCall) + hint),
        );
      }

      const targetPath = getTargetFilePath(tool_name, tool_input);
      if (!targetPath) {
        return context.success({});
      }

      if (exemptionOf(targetPath) !== null) {
        return context.success({});
      }

      const evaluation = evaluateTarget({
        wfDir,
        target: resolve(cwd, expandTilde(targetPath)),
        projectRoot,
        label: targetPath,
      });
      if (evaluation.kind === "allow" || evaluation.kind === "inactive") {
        const notice = delegationNotice(wfDir, wfDirLabel, [evaluation]);
        return notice === null
          ? context.success({})
          : context.json({
              event: "PreToolUse",
              output: { systemMessage: notice },
            });
      }
      if (evaluation.kind === "no-plan-owner" && evaluation.relaxable) {
        console.error(
          `[document-workflow-guard][off-plan] ${tool_name} target \`${targetPath}\` is not listed in any plan-N.md Files section; allowed under implementation-phase relaxation. Recorded in \`${wfDirLabel}/off-plan-writes.log\`.`,
        );
        appendOffPlanLog(wfDir, tool_name, targetPath);
        const notice = delegatedOffPlanNotice(
          wfDir,
          wfDirLabel,
          evaluation.phaseBasis === "delegated-only"
            ? [
                {
                  target: resolve(cwd, expandTilde(targetPath)),
                  label: targetPath,
                  specHash: evaluation.specHash,
                },
              ]
            : [],
        );
        return notice === null
          ? context.success({})
          : context.json({
              event: "PreToolUse",
              output: { systemMessage: notice },
            });
      }

      if (warnOnly) {
        console.error(
          `[document-workflow-guard][would-block] ${tool_name}: ${targetPath}`,
        );
        return context.success({});
      }

      return context.json(
        createDenyResponse(
          withScratchHint(
            formatGateDiagnosis(
              evaluation.diagnosis,
              sanitizeForDisplay(targetPath),
              docLabel,
            ),
          ),
        ),
      );
    } catch (error) {
      const giveUpReason = parserGiveUpReasonSince(giveUpMark);
      if (
        giveUpReason !== null &&
        process.env.DOCUMENT_WORKFLOW_WARN_ONLY !== "1"
      ) {
        return context.json(createDenyResponse(giveUpReason));
      }
      // fail-open is preserved (matching what runHook already does when a
      // throw escapes to it: convert to exit 1). What changes is that the
      // call is no longer allowed silently. context.success() would discard
      // systemMessage, so context.json is used instead (research.md §10.3).
      //
      // console.error is kept alongside. Today an escaping exception reaches
      // runHook and prints a stack trace to stderr; catching it here and
      // returning context.json would otherwise lose that. Root-causing a
      // fail-open gate needs exactly this trail, so it is not trimmed to a
      // 256-character single line. PreToolUse exits 0, so stderr does not
      // reach the model here -- this does not add a model-input surface.
      console.error("[document-workflow-guard] internal error:", error);
      return context.json({
        event: "PreToolUse",
        output: {
          systemMessage: `[document-workflow-guard] internal error, allowing the call: ${sanitizeForDisplay(String(error))}`,
        },
      });
    }
  },
});

/**
 * The cwd at tool-call time, used to resolve relative paths in tool input.
 * The workflow dir and the inside/outside-project boundary are anchored on
 * getProjectRoot() instead.
 */
function getToolCwd(): string {
  return process.env.CLAUDE_TEST_CWD || process.cwd();
}

/** A target the gate does not let through, even under off-plan relaxation. */
function isBlocked(
  evaluation: TargetEvaluation,
): evaluation is Extract<TargetEvaluation, { kind: "deny" | "no-plan-owner" }> {
  return (
    evaluation.kind === "deny" ||
    (evaluation.kind === "no-plan-owner" && !evaluation.relaxable)
  );
}

/**
 * A write that clears by the spec's delegation is one the user did not
 * approve plan by plan. Say so the first time each plan-N.md version is used
 * under a spec.md version, with how to take the delegation back. null when
 * there is nothing new to say.
 */
function delegationNotice(
  wfDir: string,
  wfDirLabel: string,
  evaluations: readonly TargetEvaluation[],
): string | null {
  const used: string[] = [];
  let unrecorded = false;
  for (const evaluation of evaluations) {
    if (evaluation.kind !== "allow" || evaluation.basis !== "delegated") {
      continue;
    }
    const record = recordDelegationUse(wfDir, evaluation);
    if (!record.first) continue;
    if (!record.written) unrecorded = true;
    used.push(
      `${evaluation.planName} (hash=${evaluation.planHash.slice(0, 12)})`,
    );
  }
  if (used.length === 0) return null;
  const logLabel = `${wfDirLabel}/${DELEGATION_USES_LOG}`;
  const recordLabel = unrecorded
    ? `記録できなかった（${logLabel} に書けない。この通知は書き込みのたびに出る）`
    : `記録: ${logLabel}`;
  return `[document-workflow-guard] 委任で通した最初の書き込み: ${used.join(", ")}。この plan はユーザーが個別に承認していない（spec.md の委任による）。取り消すには ${wfDirLabel}/spec.md の \`- Approval Status:\` の行を pending に戻す。${recordLabel}`;
}

interface DelegatedOffPlan {
  /** Absolute path: the key for "already said", independent of the tool's cwd. */
  target: string;
  /** The target as the tool call named it, for display. */
  label: string;
  specHash: string;
}

/**
 * Under delegation alone, a write no plan-N.md lists rests on no plan the
 * user saw. Say so once per target under a spec.md version; every such write
 * is still in off-plan-writes.log.
 */
function delegatedOffPlanNotice(
  wfDir: string,
  wfDirLabel: string,
  writes: readonly DelegatedOffPlan[],
): string | null {
  const fresh = writes.filter(
    ({ target, specHash }) =>
      recordDelegatedOffPlanWrite(wfDir, { target, specHash }).first,
  );
  if (fresh.length === 0) return null;
  return `[document-workflow-guard] いずれの plan-N.md にもないファイルへの書き込みを、委任のみの実装フェーズで通した: ${fresh.map(({ label }) => sanitizeForDisplay(label)).join(", ")}（spec.md の Scope 内）。ユーザーが承認した plan に基づかない書き込みである。同一ファイルへの以後の書き込みは通知しない。記録: ${wfDirLabel}/off-plan-writes.log`;
}

function getTargetFilePath(
  tool_name: string,
  tool_input: unknown,
): string | null {
  if (!isRecord(tool_input)) {
    return null;
  }

  if (
    (tool_name === "Write" ||
      tool_name === "Edit" ||
      tool_name === "MultiEdit") &&
    typeof tool_input.file_path === "string"
  ) {
    return tool_input.file_path;
  }

  if (
    tool_name === "NotebookEdit" &&
    typeof tool_input.notebook_path === "string"
  ) {
    return tool_input.notebook_path;
  }

  return null;
}

async function analyzeBashWrite(
  command: string,
  cwd: string,
  wfDir: string,
  gateClosed: boolean,
): Promise<WriteAnalysis> {
  // Data-only heredoc bodies are emptied so their text is not read as write
  // targets (spec K3); interpreter and shell bodies are kept.
  const { individualCommands: commands } = await prepareDenyInput(command);

  const targets: string[] = [];
  let isWriteLike = false;

  for (const cmd of commands) {
    const analysis = analyzeSingleCommand(cmd, cwd, wfDir, gateClosed);
    if (analysis.isWriteLike) {
      isWriteLike = true;
      targets.push(...analysis.targets);
    }
  }

  return {
    isWriteLike,
    targets: dedupe(targets),
  };
}

/**
 * Interpreter names whose inline-script invocation forms (`-c`/`-e`/`-p`/`-`
 * / heredoc) are checked for a write indicator (plan-2 T3, spec K3). ruby and
 * php are intentionally excluded from this set -- narrowing the trigger
 * surface to the interpreters actually observed running inline write scripts
 * in this workflow keeps the false-positive rate on ordinary read-only Bash
 * usage low.
 */
const INTERPRETER_NAMES = new Set(["python", "python3", "node", "bun", "deno"]);

const WRITE_MODE_QUOTES = /['"][wa]\+?b?['"]/;

/**
 * Linear equivalent of `open\([^)]*['"][wa]\+?b?['"]`: an `open(` followed by a
 * write-mode string literal before the next `)`. The literal itself has no
 * `)`, so it only has to start before the first `)` at or after the `(`.
 * The oracle is test-only (the super-linear original); see linear-match.ts.
 */
export function openWithWriteMode(): OracleMatcher {
  return {
    oracle: /open\([^)]*['"][wa]\+?b?['"]/,
    test(text) {
      let at = text.indexOf("open(");
      if (at === -1) return false;
      const modes = createStartIndex(text, WRITE_MODE_QUOTES);
      const closers = createStartIndex(text, /\)/);
      for (; at !== -1; at = text.indexOf("open(", at + 1)) {
        const argsStart = at + "open(".length;
        if (
          modes.firstAtOrAfter(argsStart) < closers.firstAtOrAfter(argsStart)
        ) {
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * Linear equivalent of `Path\([^)]*\)\.open\(`: the first `)` after a `Path(`
 * is followed directly by `.open(`.
 * The oracle is test-only (the super-linear original); see linear-match.ts.
 */
export function pathOpen(): OracleMatcher {
  return {
    oracle: /Path\([^)]*\)\.open\(/,
    test(text) {
      let at = text.indexOf("Path(");
      if (at === -1) return false;
      const closers = createStartIndex(text, /\)/);
      for (; at !== -1; at = text.indexOf("Path(", at + 1)) {
        const closer = closers.firstAtOrAfter(at + "Path(".length);
        if (closer !== Infinity && text.startsWith(".open(", closer + 1)) {
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * Substring/pattern indicators that a script body performs a filesystem (or
 * process-spawning) write. Deliberately narrower than "contains .write(":
 * `sys.stdout.write(...)` / `process.stdout.write(...)` are common in
 * read-only scripts and must not trip this classifier (spec K3 read-only
 * allow case). Exported for the differential test
 * (linear-match-equivalence.test.ts). Do not add a regex of the form
 * `X\s+.*Y` / `X.*Y` / `X[^)]*Y` here; use a linear matcher (see Issue #219).
 */
export const INTERPRETER_WRITE_INDICATOR_PATTERNS: ReadonlyArray<TextMatcher> =
  [
    openWithWriteMode(), // open(path, 'w'|'a'|'wb'|'ab'|'w+'|'a+')
    pathOpen(),
    /write_text\s*\(/,
    /write_bytes\s*\(/,
    /writeFileSync\s*\(/,
    /\bwriteFile\s*\(/,
    /appendFile\s*\(/,
    /createWriteStream\s*\(/,
    /fs\.promises/,
    /Bun\.write/,
    /Deno\.write/,
    /os\.remove/,
    /os\.rename/,
    /os\.system/,
    /subprocess/,
    /shutil\./,
    /child_process/,
    /execSync/,
  ];

const HEREDOC_MARKER_REGEX = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/;

/**
 * Extract the inline script text this interpreter invocation will execute,
 * from a `-c`/`-e`/`-p` argument and/or a heredoc body embedded in the raw
 * command string. Returns null when this invocation is not one of those
 * script-carrying forms (e.g. `python3 script.py`, which is out of scope for
 * this narrow, conservative check).
 */
function extractInterpreterScriptText(
  rawCommand: string,
  args: string[],
): string | null {
  let scriptText = "";
  let triggered = false;

  const flagIndex = args.findIndex(
    (arg) => arg === "-c" || arg === "-e" || arg === "-p",
  );
  if (flagIndex !== -1) {
    triggered = true;
    const inline = args[flagIndex + 1];
    if (inline !== undefined) {
      scriptText += `${inline}\n`;
    }
  }
  if (args.some((arg) => arg === "-" || arg === "eval")) {
    triggered = true;
  }

  const heredocMatch = rawCommand.match(HEREDOC_MARKER_REGEX);
  if (heredocMatch?.[0]) {
    triggered = true;
    const markerEnd =
      rawCommand.indexOf(heredocMatch[0]) + heredocMatch[0].length;
    scriptText += `${rawCommand.slice(markerEnd)}\n`;
  }

  return triggered ? scriptText : null;
}

function hasInterpreterWriteIndicator(scriptText: string): boolean {
  return INTERPRETER_WRITE_INDICATOR_PATTERNS.some((re) => re.test(scriptText));
}

function extractQuotedStringLiterals(scriptText: string): string[] {
  const literals: string[] = [];
  const re = /'([^']*)'|"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(scriptText)) !== null) {
    const value = match[1] !== undefined ? match[1] : match[2];
    if (value !== undefined) {
      literals.push(value);
    }
  }
  return literals;
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

/**
 * `/tmp` and any of `$CLAUDE_JOB_DIR` / `$DOCUMENT_WORKFLOW_DIR` that happen
 * to be set to an absolute path. Checked against literals that are
 * themselves absolute (spec K3).
 */
function absoluteInterpreterScratchRoots(): string[] {
  const roots: string[] = collectTempRoots("", realpathSync);
  for (const envVar of ["CLAUDE_JOB_DIR", "DOCUMENT_WORKFLOW_DIR"]) {
    const value = process.env[envVar]?.trim();
    if (value && value.startsWith("/")) {
      roots.push(stripTrailingSlash(expandTilde(value)));
    }
  }
  return roots;
}

/**
 * `.tmp` and any of `$CLAUDE_JOB_DIR` / `$DOCUMENT_WORKFLOW_DIR` that happen
 * to be set to a relative path. Checked against literals that are themselves
 * relative -- as the literal's own written text, NOT resolved against `cwd`.
 *
 * This split (absolute-vs-absolute, relative-vs-relative-text) is
 * deliberate: resolving every literal against `cwd` before comparing to
 * `/tmp` would make the check vacuous whenever the project itself happens to
 * be checked out under `/tmp` (true of every mkdtemp-based test fixture in
 * this suite) -- a relative literal like `src/x.ts` would then trivially
 * read as "under /tmp" and never be denied. Comparing the literal's own text
 * against the relative roots sidesteps that, and matches how `.tmp/` reads
 * in spec K3 to begin with: a project-root-relative prefix, not an absolute
 * path fragment.
 */
function relativeInterpreterScratchRoots(): string[] {
  const roots: string[] = [".tmp"];
  for (const envVar of ["CLAUDE_JOB_DIR", "DOCUMENT_WORKFLOW_DIR"]) {
    const value = process.env[envVar]?.trim();
    if (value && !value.startsWith("/")) {
      roots.push(stripTrailingSlash(value));
    }
  }
  return roots;
}

/**
 * A path literal is "provably scratch" only when it is not itself inside
 * wfDir, and either (a) it is absolute and falls under an absolute scratch
 * root, or (b) it is relative and its own text falls under a relative
 * scratch root prefix.
 *
 * The wfDir exclusion is checked first via `resolve(cwd, literal)` -- safe
 * here (unlike the broad roots above) because wfDir is one specific,
 * narrow directory rather than something every fixture might coincidentally
 * sit inside of. wfDir is generally a descendant of `.tmp/`, so without this
 * exclusion a script writing straight into plan.md/spec.md would read as
 * "scratch" and be silently allowed, bypassing the Write/Edit path that
 * triggers `plan-review-automation`. Denying it here routes the model back
 * to Write/Edit (or a plain heredoc redirect), which does trigger review.
 */
function isPathWithinInterpreterScratch(
  literal: string,
  cwd: string,
  wfDir: string,
): boolean {
  if (hasParentSegment(literal)) {
    return false;
  }
  const resolvedAgainstCwd = resolve(cwd, literal);
  if (isUnderRoot(resolvedAgainstCwd, wfDir)) {
    return false;
  }
  if (literal.startsWith("/")) {
    return absoluteInterpreterScratchRoots().some((root) =>
      isUnderRoot(literal, root),
    );
  }
  return relativeInterpreterScratchRoots().some((root) =>
    isUnderRoot(literal, root),
  );
}

/**
 * True when this interpreter invocation should be conservatively denied:
 * its script text contains a write indicator AND at least one of {no
 * path-like literal is present, a path-like literal resolves outside every
 * scratch root, a path literal contains ".."} holds. Path-like means the
 * literal contains "/" -- a bare mode flag ('w') or file content ('h') never
 * qualifies, so only literals that plausibly denote a path drive this
 * decision (spec K3, plan-2 T3).
 */
function isInterpreterWriteDenyWorthy(
  rawCommand: string,
  args: string[],
  cwd: string,
  wfDir: string,
): boolean {
  const scriptText = extractInterpreterScriptText(rawCommand, args);
  if (scriptText === null || !hasInterpreterWriteIndicator(scriptText)) {
    return false;
  }
  const pathLikeLiterals = extractQuotedStringLiterals(scriptText).filter(
    (lit) => lit.includes("/"),
  );
  if (pathLikeLiterals.length === 0) {
    return true;
  }
  return pathLikeLiterals.some(
    (lit) => !isPathWithinInterpreterScratch(lit, cwd, wfDir),
  );
}

/**
 * `round`/`stamp`/`triage`, the three `workflow-cli` subcommands that write
 * to a workflow document (spec K5). `status` is deliberately excluded — it
 * only reads.
 */
const WORKFLOW_CLI_WRITE_SUBCOMMANDS = new Set(["round", "stamp", "triage"]);
const WORKFLOW_DOC_FILENAME_REGEX = /^(plan-[0-9]+\.md|spec\.md)$/;

/**
 * True for the `workflow-cli` wrapper by name, or a direct
 * `bun .../cli/workflow.ts` invocation of the same script (spec K5's
 * `home/dot_local/bin/executable_workflow-cli` wrapper execs the latter).
 */
function isWorkflowCliInvocation(lowerName: string, args: string[]): boolean {
  if (lowerName === "workflow-cli") {
    return true;
  }
  if (lowerName === "bun") {
    return args.some(
      (arg) => arg === "cli/workflow.ts" || arg.endsWith("/cli/workflow.ts"),
    );
  }
  return false;
}

/**
 * Find `round|stamp|triage <doc>` in the command's args and, if `<doc>` is a
 * bare `plan-N.md`/`spec.md` filename, resolve it against `wfDir` (not cwd —
 * that is the CLI's own argument convention, spec K5). Returns null when no
 * write subcommand is present or its doc argument is not a bare workflow
 * document filename.
 */
function extractWorkflowCliDocTarget(
  args: string[],
  wfDir: string,
): string | null {
  const subIndex = args.findIndex((arg) =>
    WORKFLOW_CLI_WRITE_SUBCOMMANDS.has(arg),
  );
  if (subIndex === -1) {
    return null;
  }
  const docArg = args[subIndex + 1];
  if (!docArg || !WORKFLOW_DOC_FILENAME_REGEX.test(docArg)) {
    return null;
  }
  return resolve(wfDir, docArg);
}

function analyzeSingleCommand(
  command: string,
  cwd: string,
  wfDir: string,
  gateClosed: boolean,
): WriteAnalysis {
  const words = splitShellWords(command);
  if (words.length === 0) {
    return { isWriteLike: false, targets: [] };
  }

  const redirectionTargets = extractRedirectionTargets(words);
  const main = extractMainCommand(words);
  if (!main) {
    if (redirectionTargets.length > 0) {
      return { isWriteLike: true, targets: redirectionTargets };
    }
    return { isWriteLike: false, targets: [] };
  }

  const { name, args } = main;
  const lower = name.toLowerCase();
  const commandTargets: string[] = [];
  let isWriteLike = redirectionTargets.length > 0;

  if (lower === "tee") {
    const files = args.filter((arg) => !arg.startsWith("-"));
    if (files.length > 0) {
      isWriteLike = true;
      commandTargets.push(...files);
    }
  } else if (["touch", "mkdir", "rm", "rmdir", "truncate"].includes(lower)) {
    const files = args.filter((arg) => !arg.startsWith("-"));
    if (files.length > 0) {
      isWriteLike = true;
      commandTargets.push(...files);
    }
  } else if (["cp", "mv", "install", "ln"].includes(lower)) {
    const positional = args.filter((arg) => !arg.startsWith("-"));
    if (positional.length >= 2) {
      isWriteLike = true;
      commandTargets.push(positional[positional.length - 1] || "");
    }
  } else if (lower === "sed" || lower === "perl") {
    if (args.some((arg) => arg === "-i" || arg.startsWith("-i"))) {
      const positional = args.filter((arg) => !arg.startsWith("-"));
      const last = positional[positional.length - 1];
      if (last) {
        isWriteLike = true;
        commandTargets.push(last);
      }
    }
  } else if (isWorkflowCliInvocation(lower, args)) {
    // spec K5: `workflow-cli round|stamp|triage <plan-N.md|spec.md>` writes
    // are always a wfDir document write, resolved against wfDir (not cwd) —
    // the CLI's own argument convention takes a bare doc filename. This
    // makes the classification explicit (classifyExemption then allows it, same
    // as a direct Write/Edit to the doc would) rather than leaving the call
    // unclassified and falling through by accident.
    const docTarget = extractWorkflowCliDocTarget(args, wfDir);
    if (docTarget) {
      isWriteLike = true;
      commandTargets.push(docTarget);
    }
  } else if (
    gateClosed &&
    INTERPRETER_NAMES.has(lower) &&
    isInterpreterWriteDenyWorthy(command, args, cwd, wfDir)
  ) {
    // Deliberately no target push: this routes through the existing
    // "write-like with no extractable target" conservative-deny path
    // (spec K3) rather than the normal per-target plan-ownership check.
    isWriteLike = true;
  }

  if (!isWriteLike) {
    return { isWriteLike: false, targets: [] };
  }

  return {
    isWriteLike: true,
    targets: dedupe([...redirectionTargets, ...commandTargets]).filter(
      (target) => target.length > 0,
    ),
  };
}

function extractMainCommand(
  words: string[],
): { name: string; args: string[] } | null {
  let index = 0;
  while (index < words.length) {
    const token = words[index];
    if (!token) {
      index += 1;
      continue;
    }
    if (isVariableAssignment(token)) {
      index += 1;
      continue;
    }
    return {
      name: token,
      args: words.slice(index + 1),
    };
  }
  return null;
}

function isVariableAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function extractRedirectionTargets(words: string[]): string[] {
  const targets: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const token = words[i];
    if (!token) {
      continue;
    }

    if (isRedirectionToken(token)) {
      const next = words[i + 1];
      if (
        next &&
        !next.startsWith("&") &&
        !isStderrRedirection(token) &&
        next !== "/dev/null"
      ) {
        targets.push(next);
      }
      continue;
    }

    const inline = token.match(/^(\d*)(>>?|>\|)(.+)$/);
    if (inline?.[3] && !inline[3].startsWith("&")) {
      if (inline[1] !== "2" && inline[3] !== "/dev/null") {
        targets.push(inline[3]);
      }
    }
  }

  return targets;
}

function isRedirectionToken(token: string): boolean {
  return /^(?:\d*>>?|\d*>\|)$/.test(token);
}

function isStderrRedirection(token: string): boolean {
  return /^2(>>?|>\|)$/.test(token);
}

function splitShellWords(command: string): string[] {
  const matches = command.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return matches.map((word) => stripQuotes(word));
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

export default hook;

const DELIVERY_POLICY_WRITE_TOOLS = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

/**
 * Why a call must be refused for touching the delivery-policy ledger, the
 * code that decides on it, or the config that code runs under, or null.
 * Fails closed: a call the guard cannot judge is refused, and the outer
 * catch-all of this hook would otherwise allow it.
 */
function checkDeliveryPolicyAccess(
  toolName: string,
  toolInput: unknown,
  cwd: string,
): string | null {
  try {
    if (toolName === "Bash") {
      // A Bash input that is not an object has neither a command nor a
      // flag to read, so it cannot be judged at all; the throw lands in
      // the catch below and refuses the call (the real PreToolUse input
      // is always an object).
      if (!isRecord(toolInput)) {
        throw new Error("Bash tool_input is not an object");
      }
      const command = getCommandFromToolInput("Bash", toolInput) || "";
      if (!namesDeliveryPolicyPath(command)) return null;
      // Only the JSON boolean true counts as background; a truthy-looking
      // string or number still faces the 2-minute foreground cutoff.
      const runInBackground = toolInput.run_in_background === true;
      return firstReason(deliveryPolicyHomes(), (home) =>
        judgeDeliveryPolicyBash(command, home, runInBackground),
      );
    }
    if (!DELIVERY_POLICY_WRITE_TOOLS.has(toolName)) return null;
    return firstReason(deliveryPolicyHomes(), (home) =>
      judgeDeliveryPolicyWrite(toolName, toolInput, cwd, home),
    );
  } catch (error) {
    return `Could not judge whether this call touches the delivery-policy ledger or its code (${sanitizeForDisplay(String(error))}); refused.`;
  }
}

/**
 * Both the environment's HOME and the passwd home are judged: the deny side
 * only widens. With neither known the call cannot be judged and is refused.
 */
function deliveryPolicyHomes(): string[] {
  const candidates = [process.env.HOME, passwdHome()];
  const homes = [
    ...new Set(
      candidates.filter(
        (h): h is string =>
          typeof h === "string" && h.startsWith("/") && h.length > 1,
      ),
    ),
  ];
  if (homes.length === 0)
    throw new Error("no home directory could be determined");
  return homes;
}

function firstReason(
  homes: readonly string[],
  judge: (home: string) => string | null,
): string | null {
  for (const home of homes) {
    const reason = judge(home);
    if (reason !== null) return reason;
  }
  return null;
}

function isGuardedHomeTarget(candidate: string, guarded: string): boolean {
  const lower = candidate.toLowerCase();
  const root = guarded.toLowerCase();
  return lower === root || lower.startsWith(`${root}/`);
}

/**
 * Write / Edit / MultiEdit / NotebookEdit into GUARDED_HOME_PATHS. The
 * target is judged lexically and by realpath (symlinks followed, the missing
 * tail kept), and `~` is expanded against the passwd home as well as the
 * environment's, so neither a symlink nor a changed HOME moves a write out
 * of the list. A path that cannot be resolved (a dangling or looping
 * symlink) is refused: that is the shape of a symlink planted to point at
 * a guarded file that does not exist yet.
 */
export function judgeDeliveryPolicyWrite(
  toolName: string,
  toolInput: unknown,
  cwd: string,
  home: string,
): string | null {
  if (!DELIVERY_POLICY_WRITE_TOOLS.has(toolName) || !isRecord(toolInput)) {
    return null;
  }
  const filePath =
    toolName === "NotebookEdit" ? toolInput.notebook_path : toolInput.file_path;
  if (typeof filePath !== "string") return null;

  const guarded = new Set<string>();
  for (const entry of GUARDED_HOME_PATHS) {
    const lexical = join(home, entry.replace(/\/$/, ""));
    guarded.add(lexical);
    const real = resolvePhysical(lexical);
    if (real !== null) guarded.add(real);
  }

  const expansions = new Set([
    filePath.startsWith("~/") ? join(home, filePath.slice(2)) : filePath,
    expandTilde(filePath),
  ]);
  for (const expanded of expansions) {
    const absolute = resolve(cwd, expanded);
    const real = resolvePhysical(absolute);
    if (real === null) {
      return `The target ${sanitizeForDisplay(filePath)} cannot be resolved (a dangling or looping symlink?), so it cannot be shown to stay outside the delivery-policy ledger and code; refused.`;
    }
    for (const candidate of [absolute, real]) {
      for (const root of guarded) {
        if (isGuardedHomeTarget(candidate, root)) {
          return `${sanitizeForDisplay(filePath)} is part of the delivery-policy ledger, its code, or the config that code runs under. Tool writes to it are refused; the ledger is written only by delivery-policy-recorder from the user's answer, and the code is delivered by chezmoi apply from the source repository.`;
        }
      }
    }
  }
  return null;
}

function countApprovedLines(content: string): number {
  return content.match(LENIENT_APPROVED_LINE)?.length ?? 0;
}

/** Paths compare without case: macOS's filesystem ignores it and Node's realpath keeps what was typed. */
function isUnder(path: string, dir: string): boolean {
  return path.toLowerCase().startsWith(`${dir.toLowerCase()}/`);
}

/**
 * Why a Write / Edit / MultiEdit must be refused as an approval write, or
 * null. Approved Approval lines are counted in their lenient form, so a
 * hyphen-less `Approval Status: approved` (which the gate's strict form
 * ignores but a reader would not) is caught, and an old text that merely
 * quotes such a line does not let the real line be flipped. Paths compare
 * as realpaths so a symlinked or aliased path into the workflow dir is
 * judged the same way.
 */
function checkApprovalWrite(
  toolName: string,
  toolInput: unknown,
  cwd: string,
  projectRoot: string,
  wfDir: string,
): string | null {
  // Fail closed: this check runs inside the guard's catch-all, which allows
  // the call on an exception. A write the guard cannot judge is refused.
  try {
    return judgeApprovalWrite(toolName, toolInput, cwd, projectRoot, wfDir);
  } catch (error) {
    return `Could not judge whether this write sets approval or touches a ledger (${sanitizeForDisplay(String(error))}); refused.`;
  }
}

function judgeApprovalWrite(
  toolName: string,
  toolInput: unknown,
  cwd: string,
  projectRoot: string,
  wfDir: string,
): string | null {
  if (!isRecord(toolInput)) return null;
  if (toolName !== "Write" && toolName !== "Edit" && toolName !== "MultiEdit")
    return null;
  const filePath = toolInput.file_path;
  if (typeof filePath !== "string") return null;
  const target = spellWorktreeTmp(
    resolve(cwd, expandTilde(filePath)),
    projectRoot,
  );
  const realTarget = resolveWithMissingTail(target) ?? target;
  const ledgerReason = ledgerWriteReason(realTarget, projectRoot);
  if (ledgerReason !== null) return ledgerReason;

  const realWfDir = resolveWithMissingTail(wfDir) ?? wfDir;
  if (!isUnder(realTarget, realWfDir) || !/\.md$/i.test(realTarget))
    return null;
  let oldContent: string | null = null;
  try {
    oldContent = existsSync(target) ? readFileSync(target, "utf-8") : null;
  } catch {
    oldContent = null; // unreadable: judge as if new, so an approved write is refused
  }
  const newContent = contentAfterWrite(toolName, toolInput, oldContent);
  if (newContent === null) return null;
  if (countApprovedLines(newContent) <= countApprovedLines(oldContent ?? ""))
    return null;
  return `Approval is recorded only from the user's own action, by approval-recorder (the user writes \`approve ${basename(target)}\` in the conversation) or approval-answer-recorder (the user answers the AskUserQuestion from \`workflow-cli ask-approval\`): run \`workflow-cli ask-approval\` and pass its output to AskUserQuestion, or ask the user to write it. Writes that set \`Approval Status: approved\` are refused; setting it back to pending (revoking) is allowed.`;
}

/** Ledger file names under `.tmp/sessions/` that only their own writers may touch. */
const LEDGER_NAMES = [
  APPROVALS_LOG,
  AGY_APPROVAL_CONSUMED,
  "test-evidence.log",
  "reviewer-runs.log",
  "reviewer-runs.codex.jsonl",
  CASM_RUNS,
  CASM_REQUESTS,
  DELEGATION_USES_LOG,
];

const CASM_VALUE_FLAGS = new Set([
  "--board",
  "--cwd",
  "--model",
  "--effort",
  "--timeout",
]);
const DELEGATION_LAUNCH_READONLY_VALUE_FLAGS = new Set([
  "--agent",
  "--model",
  "--effort",
  "--brief-file",
  "--dir",
  "--board",
  "--out",
  "--timeout",
  "--stall-sec",
  "--session",
]);
const INLINE_SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash"]);
type GateToken = { kind: "word" | "redirect"; value: string };
type GateCommandAnalysis = {
  cmd: string;
  args: string[];
  envKeys: string[];
  hasEnvMod: boolean;
  hasWriteRedirection: boolean;
  envSplitScripts: string[];
};
type GateContext = Pick<
  GateCommandAnalysis,
  "envKeys" | "hasEnvMod" | "hasWriteRedirection"
>;

function tokenizeShellForGate(command: string): GateToken[] {
  const tokens: GateToken[] = [];
  let word = "",
    active = false,
    plainDigits = true;
  const flush = () => {
    if (active) tokens.push({ kind: "word", value: word });
    word = "";
    active = false;
    plainDigits = true;
  };
  const ops = [
    "&>>",
    "<<<",
    "<<-",
    "&>",
    ">>",
    ">|",
    ">&",
    "<>",
    "<<",
    "<&",
    ">",
    "<",
  ];
  for (let i = 0; i < command.length;) {
    const c = command[i];
    if (c === undefined) break;
    if (/\s/.test(c)) {
      flush();
      i++;
      continue;
    }
    const op = ops.find((value) => command.startsWith(value, i));
    if (op) {
      if (active && plainDigits && /^\d+$/.test(word)) {
        word = "";
        active = false;
      } else {
        flush();
      }
      tokens.push({ kind: "redirect", value: op });
      i += op.length;
      continue;
    }
    if (c === "\\") {
      active = true;
      plainDigits = false;
      word += command[i + 1] ?? "";
      i += 2;
      continue;
    }
    const ansi = c === "$" && command[i + 1] === "'";
    const locale = c === "$" && command[i + 1] === '"';
    if (c === "'" || c === '"' || ansi || locale) {
      active = true;
      plainDigits = false;
      const quote = ansi ? "'" : locale ? '"' : c;
      i += ansi || locale ? 2 : 1;
      while (i < command.length && command[i] !== quote) {
        if (command[i] !== "\\" || (quote === "'" && !ansi)) {
          word += command[i++];
          continue;
        }
        i++;
        const e = command[i++] ?? "";
        if (!ansi) {
          if (quote === '"' && !["$", "`", '"', "\\", "\n"].includes(e)) {
            word += "\\";
          }
          if (e !== "\n") word += e;
          continue;
        }
        const simple: Record<string, number> = {
          a: 7,
          b: 8,
          e: 27,
          E: 27,
          f: 12,
          n: 10,
          r: 13,
          t: 9,
          v: 11,
        };
        const simpleCode = simple[e];
        if (simpleCode !== undefined) {
          word += String.fromCodePoint(simpleCode);
          continue;
        }
        if (e === "c" && i < command.length) {
          word += String.fromCodePoint(command.charCodeAt(i++) & 31);
          continue;
        }
        const limit =
          e === "x"
            ? 2
            : e === "u"
              ? 4
              : e === "U"
                ? 8
                : /[0-7]/.test(e)
                  ? 3
                  : 0;
        if (limit) {
          let digits = /[0-7]/.test(e) && !["x", "u", "U"].includes(e) ? e : "";
          const pattern = digits ? /[0-7]/ : /[0-9a-fA-F]/;
          while (digits.length < limit) {
            const nextChar = command[i];
            if (nextChar === undefined || !pattern.test(nextChar)) break;
            digits += nextChar;
            i++;
          }
          const value = Number.parseInt(
            digits,
            pattern.source === "[0-7]" ? 8 : 16,
          );
          if (Number.isFinite(value) && value <= 0x10ffff) {
            word += String.fromCodePoint(value);
          } else {
            word += e + digits;
          }
          continue;
        }
        word += ["\\", "'", '"'].includes(e) ? e : `\\${e}`;
      }
      if (i < command.length) i++;
      continue;
    }
    active = true;
    if (!/\d/.test(c)) plainDigits = false;
    word += c;
    i++;
  }
  flush();
  return tokens;
}

function stripRedirectionsForGate(tokens: GateToken[]): {
  words: string[];
  hasWriteRedirection: boolean;
} {
  const words: string[] = [];
  let hasWriteRedirection = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (token.kind === "word") {
      words.push(token.value);
      continue;
    }
    const nextToken = tokens[i + 1];
    const target = nextToken?.kind === "word" ? nextToken.value : undefined;
    if (nextToken?.kind === "word") i += 1;
    if (
      [">", ">>", ">|", "&>", "&>>", "<>"].includes(token.value) ||
      (token.value === ">&" &&
        (target === undefined || !/^(?:\d+|-)$/.test(target)))
    ) {
      hasWriteRedirection = true;
    }
  }
  return { words, hasWriteRedirection };
}

function parseCommandWithEnv(
  words: string[],
): Omit<GateCommandAnalysis, "hasWriteRedirection"> | null {
  const envKeys: string[] = [];
  const envSplitScripts: string[] = [];
  let index = 0;
  let hasEnvMod = false;
  const assignment = (value: string) => {
    envKeys.push(value.slice(0, value.indexOf("=")));
    hasEnvMod = true;
  };
  const result = (cmd: string) => ({
    cmd,
    args: words.slice(index + 1),
    envKeys,
    hasEnvMod,
    envSplitScripts,
  });
  const sudoValues = new Set([
    "-u",
    "-g",
    "-C",
    "-D",
    "-h",
    "-p",
    "-r",
    "-t",
    "-T",
    "-U",
    "-R",
    "--user",
    "--group",
    "--close-from",
    "--chdir",
    "--host",
    "--prompt",
    "--role",
    "--type",
    "--command-timeout",
    "--other-user",
    "--chroot",
  ]);
  while (index < words.length) {
    const token = words[index];
    if (token === undefined) {
      index++;
      continue;
    }
    if (isVariableAssignment(token)) {
      assignment(token);
      index++;
      continue;
    }
    const name = basename(token);
    if (
      ![
        "env",
        "command",
        "exec",
        "nohup",
        "builtin",
        "timeout",
        "sudo",
      ].includes(name)
    ) {
      return result(token);
    }
    if (name === "command") {
      let j = index + 1;
      while (j < words.length) {
        const flag = words[j];
        if (flag === undefined || !flag.startsWith("-") || flag === "--") break;
        if (/^-[^-]*[vV]/.test(flag)) return result(token);
        j++;
      }
      index = words[j] === "--" ? j + 1 : j;
      continue;
    }
    index++;
    if (name === "builtin") {
      if (words[index] === "--") index++;
      continue;
    }
    if (name === "sudo") hasEnvMod = true;
    while (index < words.length) {
      const arg = words[index];
      if (arg === undefined) break;
      if (arg === "--") {
        index++;
        break;
      }
      if ((name === "env" || name === "sudo") && isVariableAssignment(arg)) {
        assignment(arg);
        index++;
        continue;
      }
      if (name === "env" && (arg === "-S" || arg === "--split-string")) {
        hasEnvMod = true;
        envSplitScripts.push(words[index + 1] ?? "");
        index += 2;
        continue;
      }
      if (name === "env" && arg.startsWith("--split-string=")) {
        hasEnvMod = true;
        envSplitScripts.push(arg.slice(15));
        index++;
        continue;
      }
      if (
        (name === "env" && ["-u", "--unset", "-C", "--chdir"].includes(arg)) ||
        (name === "sudo" && sudoValues.has(arg)) ||
        (name === "timeout" &&
          ["-k", "--kill-after", "-s", "--signal"].includes(arg)) ||
        (name === "exec" && arg === "-a")
      ) {
        if (name === "env" || name === "exec") hasEnvMod = true;
        index += 2;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") break;
      if (name === "env" || (name === "exec" && /^-[^-]*c/.test(arg))) {
        hasEnvMod = true;
      }
      index++;
    }
    if (name === "timeout" && index < words.length) index++;
  }
  return envSplitScripts.length
    ? { cmd: "", args: [], envKeys, hasEnvMod, envSplitScripts }
    : null;
}

function analyzeGateSegment(segment: string): GateCommandAnalysis | null {
  const { words, hasWriteRedirection } = stripRedirectionsForGate(
    tokenizeShellForGate(segment),
  );
  const parsed = parseCommandWithEnv(words);
  return parsed === null ? null : { ...parsed, hasWriteRedirection };
}

function extractInlineShellScript(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && !arg.startsWith("--")) {
      return args[i + 1] ?? "";
    }
  }
  return null;
}

function casmInvocationArgs(cmd: string, args: string[]): string[] | null {
  const name = basename(cmd);
  if (name === "casm") return args;
  if (/^node(?:\d+(?:\.\d+)*)?$/.test(name)) {
    const scriptIdx = args.findIndex((arg) => !arg.startsWith("-"));
    if (scriptIdx !== -1) {
      const script = args[scriptIdx] ?? "";
      if (script === "casm/src/cli.ts" || script.endsWith("/casm/src/cli.ts")) {
        return args.slice(scriptIdx + 1);
      }
    }
  }
  return null;
}

function casmSegmentDenyReason(
  analysis: GateCommandAnalysis,
  context: GateContext,
): string | null {
  const casmArgs = casmInvocationArgs(analysis.cmd, analysis.args);
  const envKeys = context.envKeys;
  if (casmArgs === null) return null;
  if (envKeys.includes("CASM_SRC") || envKeys.includes("PATH")) {
    return "Document workflow gate: overriding CASM_SRC or PATH on casm is refused while the gate is closed.";
  }
  const sepIdx = casmArgs.indexOf("--");
  const beforeSep = sepIdx === -1 ? casmArgs : casmArgs.slice(0, sepIdx);
  const subcommand = beforeSep[0];
  if (subcommand === "resume") {
    return "Document workflow gate: casm resume is refused while the gate is closed.";
  }
  if (subcommand !== "spawn") return null;

  let hasReadOnly = false;
  let hasWriteFlag = false;
  for (let i = 1; i < beforeSep.length; i += 1) {
    const tok = beforeSep[i];
    if (tok === undefined) continue;
    if (CASM_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (
      tok.startsWith("--board=") ||
      tok.startsWith("--cwd=") ||
      tok.startsWith("--model=") ||
      tok.startsWith("--effort=") ||
      tok.startsWith("--timeout=")
    ) {
      continue;
    }
    if (tok === "--read-only") {
      hasReadOnly = true;
    } else if (tok === "--in-place" || tok === "--write") {
      hasWriteFlag = true;
    }
  }
  if (!hasReadOnly || hasWriteFlag) {
    return "Document workflow gate: casm spawn requires standalone --read-only (without --in-place or --write) before -- while the gate is closed.";
  }
  return null;
}

function delegationLaunchArgs(cmd: string, args: string[]): string[] | null {
  const name = basename(cmd);
  if (name === "delegation") {
    return args[0] === "launch" ? args.slice(1) : null;
  }
  if (name !== "bun") return null;
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-")) i += 1;
  if (args[i] === "run") {
    i += 1;
    while (i < args.length && (args[i] ?? "").startsWith("-")) i += 1;
  }
  const rawScript = args[i];
  if (rawScript === undefined) return null;
  const script = expandTilde(rawScript);
  if (
    (script === "delegation/main.ts" ||
      script.endsWith("/delegation/main.ts")) &&
    args[i + 1] === "launch"
  ) {
    return args.slice(i + 2);
  }
  return null;
}

function delegationLaunchDenyReason(
  analysis: GateCommandAnalysis,
  context: GateContext,
  cwd: string,
  projectRoot: string,
): string | null {
  const launchArgs = delegationLaunchArgs(analysis.cmd, analysis.args);
  if (launchArgs === null) return null;
  if (context.envKeys.length > 0 || context.hasEnvMod) {
    return "Document workflow gate: environment variable overrides on delegation launch are refused while the gate is closed.";
  }
  const outValues: string[] = [];
  for (let i = 0; i < launchArgs.length; i += 1) {
    const tok = launchArgs[i];
    if (tok === undefined) continue;
    if (tok === "-h" || tok === "--help") continue;
    if (DELEGATION_LAUNCH_READONLY_VALUE_FLAGS.has(tok)) {
      const value = launchArgs[i + 1];
      if (value === undefined) {
        return "Document workflow gate: malformed delegation launch arguments are refused while the gate is closed.";
      }
      if (tok === "--out") outValues.push(value);
      i += 1;
      continue;
    }
    return "Document workflow gate: delegation launch is restricted to read-only flags while the gate is closed.";
  }
  const resolvedRoot = resolveWithMissingTail(projectRoot) ?? projectRoot;
  const resolvedTmp = resolveWithMissingTail(join(projectRoot, ".tmp"));
  for (const outVal of outValues) {
    const expandedOut = resolve(cwd, expandTilde(outVal));
    const resolvedOut = resolveWithMissingTail(expandedOut) ?? expandedOut;
    if (
      isUnderRoot(resolvedOut, resolvedRoot) &&
      (resolvedTmp === null || !isUnderRoot(resolvedOut, resolvedTmp))
    ) {
      return "Document workflow gate: delegation launch --out inside project root (outside .tmp/) is refused while the gate is closed.";
    }
  }
  return null;
}

/**
 * DW-16: While the design gate is closed, refuse any `casm resume`, any
 * `casm spawn` that lacks standalone `--read-only` before `--` (or overrides
 * `CASM_SRC` / `PATH`), and any `delegation launch` that uses write flags,
 * unknown tokens, env overrides, or `--out` under projectRoot outside `.tmp/`.
 * Runs before `!analysis.isWriteLike` and `outside-project` exemptions so
 * redirect-free or `/tmp`-redirected casm calls are caught.
 */
const CODEX_INFO_FLAGS = new Set(["--help", "-h", "--version", "-V"]);
function codexSegmentDenyReason(
  analysis: GateCommandAnalysis,
  context: GateContext,
): string | null {
  if (basename(analysis.cmd).toLowerCase() !== "codex") return null;
  const firstArg = analysis.args[0];
  if (
    context.envKeys.length === 0 &&
    !context.hasEnvMod &&
    !context.hasWriteRedirection &&
    analysis.args.length === 1 &&
    firstArg !== undefined &&
    CODEX_INFO_FLAGS.has(firstArg)
  ) {
    return null;
  }
  return "Document workflow gate: raw codex is refused. Use delegation launch --model <model> --effort <effort> --brief-file <abs-path> for read-only work, or wait until approval.";
}

async function casmGateDenyReason(
  command: string,
  gateClosed: boolean,
  cwd: string,
  projectRoot: string,
  depth = 0,
  inherited: GateContext = {
    envKeys: [],
    hasEnvMod: false,
    hasWriteRedirection: false,
  },
): Promise<string | null> {
  if (!gateClosed) return null;
  const { individualCommands } = await prepareDenyInput(command);
  for (const segment of individualCommands) {
    const analysis = analyzeGateSegment(segment);
    if (analysis === null) continue;
    const context: GateContext = {
      envKeys: [...inherited.envKeys, ...analysis.envKeys],
      hasEnvMod: inherited.hasEnvMod || analysis.hasEnvMod,
      hasWriteRedirection:
        inherited.hasWriteRedirection || analysis.hasWriteRedirection,
    };
    const reason =
      casmSegmentDenyReason(analysis, context) ??
      delegationLaunchDenyReason(analysis, context, cwd, projectRoot) ??
      codexSegmentDenyReason(analysis, context);
    if (reason !== null) return reason;
    const scripts = [...analysis.envSplitScripts];
    const base = basename(analysis.cmd);
    if (INLINE_SHELL_NAMES.has(base)) {
      const script = extractInlineShellScript(analysis.args);
      if (script !== null) scripts.push(script);
    }
    if (base === "eval") {
      const script = analysis.args.join(" ").trim();
      if (script) scripts.push(script);
    }
    for (const script of scripts) {
      if (depth >= 2)
        return "Document workflow gate: nested inline shell exceeding depth 2 is refused while the gate is closed.";
      const nested = await casmGateDenyReason(
        script,
        gateClosed,
        cwd,
        projectRoot,
        depth + 1,
        context,
      );
      if (nested !== null) return nested;
    }
  }
  return null;
}

/**
 * Why a Bash command must be refused for writing a session ledger, or null.
 * Applies in every phase: the approved-phase relaxation lets Bash writes
 * through, and an appended approvals.log line would approve a document
 * without the user. A write-like command, or an interpreter invocation
 * (whose inline-script targets are not parsed once the gate opens), that
 * An interpreter invocation whose own command segment names a ledger file is
 * refused even when its targets cannot be told. The name is looked for only
 * in that segment, after data heredoc bodies are emptied, so a commit message
 * or PR body that merely mentions a ledger is not refused.
 */
async function bashLedgerWriteReason(
  command: string,
  targets: readonly string[],
  cwd: string,
  projectRoot: string,
): Promise<string | null> {
  for (const target of targets) {
    const spelled = spellWorktreeTmp(
      resolve(cwd, expandTilde(target)),
      projectRoot,
    );
    const reason = ledgerWriteReason(
      resolveWithMissingTail(spelled) ?? spelled,
      projectRoot,
    );
    if (reason !== null) return reason;
  }
  if (!LEDGER_NAMES.some((name) => command.toLowerCase().includes(name)))
    return null;
  const { individualCommands } = await prepareDenyInput(command);
  for (const segment of individualCommands) {
    if (!invokesInterpreter(segment)) continue;
    const lower = segment.toLowerCase();
    const named = LEDGER_NAMES.find((name) => lower.includes(name));
    if (named !== undefined)
      return `${named} is a session ledger written only by its own recorder; an interpreter command that names it is refused. Read it with a read-only command instead.`;
  }
  return null;
}

/** Whether a single command runs one of INTERPRETER_NAMES, directly or through env. */
function invokesInterpreter(segment: string): boolean {
  const words = segment.trim().split(/\s+/);
  let index = 0;
  while (
    index < words.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "") ||
      basename(words[index] ?? "") === "env")
  )
    index += 1;
  const program = basename(words[index] ?? "").replace(/[0-9.]+$/, "");
  return INTERPRETER_NAMES.has(program) || INTERPRETER_NAMES.has(`${program}3`);
}

/** Why a write to `realTarget` must be refused as a session ledger write, or null. */
async function workflowApproveDenyReason(
  command: string,
  depth = 0,
): Promise<string | null> {
  if (depth > 2 || !command.includes("workflow-approve")) {
    return null;
  }
  const prep = await prepareDenyInput(command);
  const segments =
    prep.individualCommands.length > 0 ? prep.individualCommands : [command];

  for (const segment of segments) {
    const words = splitShellWords(segment);
    const parsed = parseCommandWithEnv(words);
    if (parsed !== null && parsed.cmd.length > 0) {
      const base = basename(parsed.cmd);
      if (
        base === "workflow-approve" ||
        parsed.cmd.endsWith("/workflow-approve") ||
        parsed.cmd.endsWith("/workflow-approve.ts") ||
        ((base === "bun" || base === "bunx") &&
          parsed.args.some(
            (arg) =>
              arg === "workflow-approve.ts" ||
              arg.endsWith("/workflow-approve.ts") ||
              arg.endsWith("/workflow-approve"),
          ))
      ) {
        return "workflow-approve is restricted to human interactive terminals; executing it from a Claude or agent tool is refused (DW-27).";
      }
      if (base === "eval") {
        const joined = parsed.args.join(" ").trim();
        if (joined.length > 0) {
          const nested = await workflowApproveDenyReason(joined, depth + 1);
          if (nested !== null) {
            return nested;
          }
        }
      }
      if (INLINE_SHELL_NAMES.has(base) || base === "script") {
        for (let i = 0; i < parsed.args.length; i += 1) {
          const arg = parsed.args[i];
          if (arg === undefined) continue;
          if (arg === "--") break;
          let inner: string | undefined;
          if (arg.startsWith("--command=")) {
            inner = arg.slice("--command=".length);
          } else if (
            arg === "--command" ||
            arg === "-c" ||
            /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)
          ) {
            inner = parsed.args[i + 1];
          } else {
            const inlineFlag = /^-[a-zA-Z]*c(.+)$/.exec(arg);
            if (inlineFlag !== null) {
              inner = inlineFlag[1];
            }
          }
          if (inner !== undefined) {
            const nested = await workflowApproveDenyReason(inner, depth + 1);
            if (nested !== null) {
              return nested;
            }
          }
        }
      }
    }
    const lowerSeg = segment.toLowerCase();
    if (
      /\b(python3?|node|bun|ruby|perl)\b/.test(lowerSeg) &&
      lowerSeg.includes("workflow-approve")
    ) {
      return "workflow-approve is restricted to human interactive terminals; invoking it via an interpreter is refused (DW-27).";
    }
  }
  return null;
}

function ledgerWriteReason(
  realTarget: string,
  projectRoot: string,
): string | null {
  const sessionsDir = resolve(projectRoot, ".tmp", "sessions");
  const realSessions = resolveWithMissingTail(sessionsDir) ?? sessionsDir;
  if (
    basename(realTarget).toLowerCase() === APPROVALS_LOG &&
    isUnder(realTarget, realSessions)
  ) {
    return `${APPROVALS_LOG} is written only by approval-recorder (the user says 承認 / approve in the conversation) and approval-answer-recorder (the user answers the AskUserQuestion that \`workflow-cli ask-approval\` generates); tool writes to any session's ledger are refused.`;
  }
  if (
    basename(realTarget).toLowerCase() === AGY_APPROVAL_CONSUMED &&
    isUnder(realTarget, realSessions)
  ) {
    return `${AGY_APPROVAL_CONSUMED} is written only by the Antigravity PreInvocation approval hook; tool writes to any session's anti-replay ledger are refused.`;
  }
  if (
    basename(realTarget).toLowerCase() === "test-evidence.log" &&
    isUnder(realTarget, realSessions)
  ) {
    return "test-evidence.log is written only by the workflow-test-evidence executable; tool writes to any session's ledger are refused.";
  }
  // `workflow-cli stamp` reads these as proof that the reviewers ran.
  const reviewerLedger = [
    "reviewer-runs.log",
    "reviewer-runs.codex.jsonl",
    CASM_RUNS,
    CASM_REQUESTS,
  ].find((name) => basename(realTarget).toLowerCase() === name);
  if (reviewerLedger && isUnder(realTarget, realSessions)) {
    return `${reviewerLedger} is written only by reviewer-run-recorder and workflow-cli when a reviewer actually runs; tool writes to any session's ledger are refused.`;
  }
  if (
    basename(realTarget).toLowerCase() === DELEGATION_USES_LOG &&
    isUnder(realTarget, realSessions)
  ) {
    return `${DELEGATION_USES_LOG} is written only by document-workflow-guard when a write clears by the spec's delegation; tool writes to it are refused.`;
  }
  return null;
}

/** The file content a Write / Edit / MultiEdit would leave, or null when it cannot be told. */
function contentAfterWrite(
  toolName: string,
  toolInput: Record<string, unknown>,
  oldContent: string | null,
): string | null {
  if (toolName === "Write") {
    return typeof toolInput.content === "string" ? toolInput.content : null;
  }
  const edits =
    toolName === "Edit"
      ? [toolInput]
      : Array.isArray(toolInput.edits)
        ? (toolInput.edits as unknown[])
        : [];
  let content = oldContent ?? "";
  for (const edit of edits) {
    if (
      !isRecord(edit) ||
      typeof edit.old_string !== "string" ||
      typeof edit.new_string !== "string"
    ) {
      return null;
    }
    const replacement = edit.new_string;
    if (!content.includes(edit.old_string)) {
      // The real tool may still match (it normalizes quotes); judge as if the
      // new text were added, so an approved line in it is counted.
      content = `${content}\n${replacement}`;
      continue;
    }
    content =
      edit.replace_all === true
        ? content.split(edit.old_string).join(replacement)
        : content.replace(edit.old_string, () => replacement);
  }
  return content;
}

// Kept last: top-level await pauses module evaluation here, so every
// module-level const the hook reads must already be initialized.
if (import.meta.main) {
  const { runHook } = await import("cc-hooks-ts");
  await runHook(hook);
}
