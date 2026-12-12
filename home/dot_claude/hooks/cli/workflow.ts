#!/usr/bin/env -S bun run --silent

/**
 * `workflow-cli`: the only writer of Document Workflow bookkeeping (spec K5).
 * Before this, the model itself computed hashes and copied them into marker
 * text by hand — a transcription surface that produced stuck sessions when a
 * digit was mistyped (research P5). `stamp` also verifies, from the reviewer
 * ledger `reviewer-run-recorder.ts` writes, that the reviewers it is about to
 * credit with a verdict actually ran this session (spec K5 / R4) — a model
 * cannot claim "reviews done" without the Agent tool calls to back it up.
 *
 * `runWorkflowCli` is a pure function: no `process.exit`, no ambient
 * `process.cwd()` reads inside it. All environment facts arrive via `deps`,
 * so `node --test` can call it directly (spec K5's architecture-strategist
 * finding: "no spawn needed"). `resolveCliDeps` and the `import.meta.main`
 * block below are the only places this file reads the real process
 * environment; `runWorkflowCli` itself stays pure.
 */

import {
  CONTRACT_DELTA_FORMAT,
  parseContractDelta,
} from "../lib/contract-delta.ts";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { userInfo } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { computeReviewHash, computeStampHash } from "../lib/document-hash.ts";
import { expandTilde } from "../lib/path-utils.ts";
import {
  formatExtensionTally,
  parseExtensionLog,
  tallyExtensions,
} from "../lib/round-extension-log.ts";
import { getProjectRoot } from "../lib/project-root.ts";
import { sanitizeForDisplay } from "../lib/sanitize-display.ts";
import { readEvidence } from "../lib/test-evidence.ts";
import {
  buildApprovalQuestions,
  describeApprovalWorkflow,
  MAX_DOCS_PER_QUESTION,
  readLatestApprovals,
  evidenceBasis,
  evaluateEvidence,
  evidenceRejectionText,
  sanitizeEvidenceText,
  withEvidence,
} from "../lib/workflow-approval.ts";
import {
  classifyExemption,
  diagnoseGate,
  evaluateApprovalReadiness,
  evaluateTarget,
  firstUnmetCondition,
  formatGateChecklist,
  formatTargetEvaluation,
  isImplementationPhase,
  isWorkflowActive,
  listApprovalCandidates,
  readWorkflowState,
  resolveDelegationOffer,
  resolveSpecContext,
  summarizePlans,
} from "../lib/workflow-gate.ts";
import { isStrictlyUnderProjectSubdir } from "../lib/workflow-fs.ts";
import {
  parseLatestAutoReviewMarker,
  lastPassMarkerRound,
} from "../lib/workflow-marker.ts";
import {
  getWorkflowDocumentType,
  isValidSessionId,
  resolveWorkflowPaths,
  type WorkflowDocumentType,
} from "../lib/workflow-paths.ts";
import {
  bareSlug,
  buildReviewBrief,
  computeDesignHash,
  computeDocumentHash,
  countReviewerOutputsRounds,
  formatExtensionLogLine,
  getRoundBudgetPhase,
  getRoundsInCycle,
  isRecordedAgentSlug,
  PLAN_NORMALIZERS,
  planRoundReviewers,
  APPROVAL_SUMMARY_RULE_LINES,
  type RoundReviewerPlan,
  reviewersForDocumentType,
  listRecommendedReviewers,
  sanitizeExtensionReason,
  SPEC_NORMALIZERS,
} from "../lib/workflow-review-core.ts";
import {
  isWorkflowDocName,
  LEGACY_ROW_LABEL,
  parseLedgerLine,
  reasonLabel,
} from "../lib/workflow-review-meta.ts";
import { resolveWorkflowDir } from "../lib/workflow-resolve.ts";
import {
  collectCodexReviewRuns,
  findCodexApproval,
  resolveCodexSession,
  type CodexSession,
  type CodexReviewRequest,
} from "../lib/workflow-codex.ts";
import {
  checkHandoff,
  parseHandoff,
  stopped,
  type HandoffRequest,
} from "../lib/workflow-handoff.ts";
import { claudeProof } from "../lib/workflow-handoff-claude.ts";
import { codexHandoff } from "../lib/workflow-handoff-codex.ts";
import { isProtectedPath } from "../lib/workflow-files.ts";
import {
  summarizeObservation,
  type Coverage,
  type ObservationTarget,
} from "../lib/workflow-observation.ts";
import {
  snapshotFile,
  readLocal,
  createLocal,
  observationEvent,
} from "../lib/workflow-observation-io.ts";
import {
  countPendingImplNotes,
  readImplNotes,
} from "../lib/workflow-impl-notes.ts";
import { recordOne } from "../lib/workflow-approval-record.ts";
import {
  CASM_HEADER_MAX_BYTES,
  CASM_REQUESTS,
  CASM_RUNS,
  casmReviewHeader,
  collectCasmReviewRuns,
  parseCasmRequests,
  parseCasmRuns,
  sealCasmRequest,
  type CasmLsProbeResult,
  type CasmReviewRequest,
  type CasmRunRow,
} from "../lib/workflow-casm.ts";
import { findLinkedWorktree, spellWorktreeTmp } from "../lib/shared-tmp.ts";

/** Where a workflow dir came from. `override` is a --wf-dir flag. */
export type WfDirSource = "derived" | "env" | "override";

export interface AntigravitySession {
  conversationId: string;
  root: string;
}

export interface RunWorkflowCliDeps {
  cwd: string;
  /** Invocation directory, separate from the workflow's fixed project root. */
  actualCwd?: string;
  /** Default/fallback workflow dir (e.g. already resolved via `resolveWorkflowDir`). */
  wfDir: string;
  /**
   * Where `wfDir` came from: derived from the session id, a startup pin, or
   * `none` when nothing resolved and only a --wf-dir flag can name the dir
   * (`wfDir` is then empty and every command requires the flag).
   */
  wfDirSource: Exclude<WfDirSource, "override"> | "none";
  sessionId: string;
  now: Date;
  codexSession?: CodexSession;
  antigravitySession?: AntigravitySession;
  /** Reader for casm `ls --json` and v1 capability probe; injected by resolveCliDeps. */
  readCasmSessions?: () => CasmLsProbeResult;
  /** Test-only override for the ledger path; defaults to `<wfDir>/reviewer-runs.log`. */
  ledgerPath?: string | undefined;
  /** Test-only override for `reset`'s rename, so a mid-way failure can be injected; defaults to `renameSync`. */
  renameEntry?: ((from: string, to: string) => void) | undefined;
  /** Files changed on the branch since `base` (`git diff --name-only base...HEAD`); defaults to running git in `cwd`. */
  listChangedFiles?: ((base: string) => ChangedFiles) | undefined;
  observationGit?: (args: string[]) => string | null;
}

export type ChangedFiles = { files: string[] } | { error: string };

/** A ref given on the command line goes to git as data, never as an option. */
const BASE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]*$/;

function defaultListChangedFiles(cwd: string, base: string): ChangedFiles {
  const res = spawnSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=",
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      `${base}...HEAD`,
      "--",
    ],
    { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    return {
      error: `git diff against ${base} failed: ${(res.stderr ?? "").trim() || `exit ${res.status}`}`,
    };
  }
  return { files: res.stdout.split("\0").filter((f) => f !== "") };
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// casm ls --json returns every worker record with its final output, so it
// passes spawnSync's 1 MiB default after about 200 records.
const CASM_LS_MAX_BUFFER = 64 * 1024 * 1024;

export function defaultReadCasmSessions(
  bin = join(userInfo().homedir, ".local", "bin", "casm"),
): CasmLsProbeResult {
  const passwdHome = userInfo().homedir;
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: passwdHome };
  delete childEnv.CASM_SRC;
  delete childEnv.XDG_STATE_HOME;
  const res = spawnSync(bin, ["ls", "--json"], {
    encoding: "utf8",
    maxBuffer: CASM_LS_MAX_BUFFER,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `casm ls --json failed (exit ${String(res.status)}): ${(res.stderr || "").trim()}`,
    );
  }
  const parsed: unknown = JSON.parse(res.stdout || "[]");
  if (!Array.isArray(parsed)) {
    throw new Error("casm ls --json did not return an array");
  }
  let supportsContractV1 = true;
  if (parsed.length === 0) {
    const help = spawnSync(bin, ["--help"], {
      encoding: "utf8",
      maxBuffer: CASM_LS_MAX_BUFFER,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    supportsContractV1 =
      help.status === 0 && (help.stdout ?? "").includes("--effort");
  }
  return { sessions: parsed, supportsContractV1 };
}

export interface RunWorkflowCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const SESSIONS_SUBDIR = ".tmp/sessions";
const REVIEW_MARKER_REGEX = /<!--\s*auto-review:[^>]*-->/g;
const APPROVAL_STATUS_LINE_REGEX = /^- Approval Status:.*$/m;
const REVIEW_STATUS_FIND_REGEX = /^\s*-?\s*Review Status:.*$/m;
const VALID_VERDICTS = new Set(["pass", "needs-work", "blocker"]);

export type ResolvedCliDeps =
  | { deps: RunWorkflowCliDeps; warning: string | null }
  | { error: string };

const RESTART_HINT =
  "restart Claude Code if this session started before the hooks were deployed (and do not rely on the DOCUMENT_WORKFLOW_DIR value the old SessionStart exported), or pass --wf-dir <dir> from the project root.";

/**
 * The CLI's root, session and workflow dir, taken from the same inputs the
 * hooks use (spec K3): the root from getProjectRoot(), the session from
 * CLAUDE_CODE_SESSION_ID (Claude Code passes it to the Bash tool and it
 * follows /clear, unlike the CLAUDE_SESSION_ID the SessionStart hook used to
 * export), the dir from resolveWorkflowDir. Without those values the CLI
 * fails instead of guessing from process.cwd(), unless --wf-dir names the
 * dir -- then the root is process.cwd() (a human at a terminal in the
 * project root) and resolveTargetWfDir validates the flag.
 */
export function resolveCliDeps(argv: string[], now: Date): ResolvedCliDeps {
  const hasWfDirFlag = Boolean(parseArgs(argv).flags["wf-dir"]);
  if (process.env.CODEX_THREAD_ID) {
    try {
      const session = resolveCodexSession({
        threadId: process.env.CODEX_THREAD_ID,
        ...(process.env.CODEX_HOME
          ? { codexHome: process.env.CODEX_HOME }
          : {}),
      });
      const resolution = resolveWorkflowDir({
        cwd: session.root,
        sessionId: session.sessionId,
      });
      if (resolution.source === "unresolvable") {
        return {
          error: "could not verify the Codex workflow directory containment",
        };
      }
      return {
        deps: {
          cwd: session.root,
          actualCwd: process.cwd(),
          sessionId: session.sessionId,
          now,
          wfDir: resolution.dir,
          wfDirSource: resolution.source === "env" ? "env" : "derived",
          codexSession: session,
          readCasmSessions: defaultReadCasmSessions,
        },
        warning:
          resolution.source === "env-rejected"
            ? "DOCUMENT_WORKFLOW_DIR rejected; using the Codex session directory"
            : null,
      };
    } catch (error) {
      return { error: `Codex session could not be verified: ${String(error)}` };
    }
  }
  const rootEnv = process.env.CLAUDE_TEST_CWD || process.env.CLAUDE_PROJECT_DIR;
  const agyConvId = (process.env.ANTIGRAVITY_CONVERSATION_ID ?? "").trim();
  if (!rootEnv && !process.env.CLAUDE_CODE_SESSION_ID && agyConvId !== "") {
    if ((process.env.CASM_SELF ?? "").trim() !== "") {
      return {
        error:
          "Antigravity workflow cannot run inside a casm worker (CASM_SELF is set)",
      };
    }
    const cwd = process.cwd();
    if (!isValidSessionId(agyConvId)) {
      if (hasWfDirFlag) {
        return {
          deps: {
            cwd,
            actualCwd: cwd,
            wfDir: "",
            wfDirSource: "none",
            sessionId: "",
            now,
            antigravitySession: { conversationId: agyConvId, root: cwd },
            readCasmSessions: defaultReadCasmSessions,
          },
          warning: null,
        };
      }
      return {
        error: `ANTIGRAVITY_CONVERSATION_ID="${sanitizeForDisplay(agyConvId)}" is not a valid session id; pass --wf-dir <dir>.`,
      };
    }
    const resolution = resolveWorkflowDir({ cwd, sessionId: agyConvId });
    if (resolution.source === "unresolvable") {
      if (hasWfDirFlag) {
        return {
          deps: {
            cwd,
            actualCwd: cwd,
            wfDir: "",
            wfDirSource: "none",
            sessionId: agyConvId,
            now,
            antigravitySession: { conversationId: agyConvId, root: cwd },
            readCasmSessions: defaultReadCasmSessions,
          },
          warning: null,
        };
      }
      return {
        error: `could not verify that the derived workflow dir is a strict descendant of ${cwd}/${SESSIONS_SUBDIR}; pass --wf-dir <dir>.`,
      };
    }
    return {
      deps: {
        cwd,
        actualCwd: cwd,
        wfDir: resolution.dir,
        wfDirSource: resolution.source === "env" ? "env" : "derived",
        sessionId: agyConvId,
        now,
        antigravitySession: { conversationId: agyConvId, root: cwd },
        readCasmSessions: defaultReadCasmSessions,
      },
      warning:
        resolution.source === "env-rejected"
          ? `DOCUMENT_WORKFLOW_DIR="${sanitizeForDisplay(process.env.DOCUMENT_WORKFLOW_DIR ?? "")}" is not a verified descendant of ${cwd}/${SESSIONS_SUBDIR}; using the session-derived dir.`
          : null,
    };
  }
  if (!rootEnv && !hasWfDirFlag) {
    return {
      error: `CLAUDE_PROJECT_DIR is not set. The SessionStart hook exports it; ${RESTART_HINT}`,
    };
  }
  if (rootEnv && !isExistingAbsoluteDir(rootEnv)) {
    return {
      error: `CLAUDE_PROJECT_DIR="${sanitizeForDisplay(rootEnv)}" is not an existing absolute directory; ${RESTART_HINT}`,
    };
  }
  const cwd = getProjectRoot();
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? "";
  if (!sessionId) {
    if (hasWfDirFlag) {
      return {
        deps: {
          cwd,
          actualCwd: process.cwd(),
          wfDir: "",
          wfDirSource: "none",
          sessionId,
          now,
          readCasmSessions: defaultReadCasmSessions,
        },
        warning: null,
      };
    }
    return {
      error:
        "CLAUDE_CODE_SESSION_ID is not set (Claude Code passes it to its Bash tool). Outside Claude Code, pass --wf-dir <dir>.",
    };
  }
  const resolution = resolveWorkflowDir({ cwd, sessionId });
  if (resolution.source === "unresolvable") {
    if (hasWfDirFlag) {
      return {
        deps: {
          cwd,
          actualCwd: process.cwd(),
          wfDir: "",
          wfDirSource: "none",
          sessionId,
          now,
          readCasmSessions: defaultReadCasmSessions,
        },
        warning: null,
      };
    }
    return {
      error:
        resolution.reason === "invalid-session-id"
          ? `CLAUDE_CODE_SESSION_ID="${sanitizeForDisplay(sessionId)}" is not a valid session id; pass --wf-dir <dir>.`
          : `could not verify that the derived workflow dir is a strict descendant of ${cwd}/${SESSIONS_SUBDIR}; pass --wf-dir <dir>.`,
    };
  }
  return {
    deps: {
      cwd,
      actualCwd: process.cwd(),
      wfDir: resolution.dir,
      wfDirSource: resolution.source === "env" ? "env" : "derived",
      sessionId,
      now,
      readCasmSessions: defaultReadCasmSessions,
    },
    warning:
      resolution.source === "env-rejected"
        ? `DOCUMENT_WORKFLOW_DIR="${sanitizeForDisplay(process.env.DOCUMENT_WORKFLOW_DIR ?? "")}" is not a verified descendant of ${cwd}/${SESSIONS_SUBDIR}; using the session-derived dir.`
        : null,
  };
}

function isExistingAbsoluteDir(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function runWorkflowCli(
  argv: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const help = workflowHelpText(argv);
  if (help !== null) return ok(help, null);
  const [command, ...rest] = argv;
  switch (command) {
    case "observe-start":
    case "observe-end":
      return cmdObserve(command === "observe-start", rest, deps);
    case "handoff-reference":
    case "handoff-check":
    case "handoff-recheck":
      return cmdHandoff(command, rest, deps);
    case "status":
      return cmdStatus(rest, deps);
    case "dir":
      return cmdDir(rest, deps);
    case "round":
      return cmdRound(rest, deps);
    case "stamp":
      return withCommandHelp(cmdStamp(rest, deps), "stamp");
    case "sync":
      return cmdSync(rest, deps);
    case "review-brief":
      return cmdReviewBrief(rest, deps);
    case "review-request":
      return cmdReviewRequest(rest, deps);
    case "triage":
      return withCommandHelp(cmdTriage(rest, deps), "triage");
    case "ask-approval":
      return cmdAskApproval(rest, deps);
    case "reset":
      return cmdReset(rest, deps);
    case "verify-diff":
      return cmdVerifyDiff(rest, deps);
    default:
      return err(
        `unknown command: ${command ?? "<none>"}\nusage: workflow-cli <status|dir|round|stamp|sync|review-brief|review-request|triage|ask-approval|reset|verify-diff|handoff-reference|handoff-check|handoff-recheck|observe-start|observe-end> [doc] [--flags]`,
      );
  }
}

function withCommandHelp(
  result: RunWorkflowCliResult,
  command: "triage" | "stamp",
): RunWorkflowCliResult {
  return result.exitCode === 0
    ? result
    : {
        ...result,
        stderr: `${result.stderr}help: workflow-cli ${command} --help\n`,
      };
}

function err(message: string): RunWorkflowCliResult {
  return { exitCode: 1, stdout: "", stderr: `${message}\n` };
}

function ok(stdout: string, warning: string | null): RunWorkflowCliResult {
  return { exitCode: 0, stdout, stderr: warning ? `${warning}\n` : "" };
}

// The caller hands this line to the human. It does not register an approval
// or change the workflow used by any hook.
function handoffReference(
  deps: RunWorkflowCliDeps,
  args: string[],
): RunWorkflowCliResult {
  const [doc, ...targets] = args;
  if (
    deps.codexSession ||
    deps.antigravitySession ||
    !doc ||
    !/^plan(?:-[1-9][0-9]*)?\.md$/.test(doc) ||
    !targets.length
  ) {
    return err(
      "usage in Claude Code: workflow-cli handoff-reference <plan> <target>...",
    );
  }
  const path = join(deps.wfDir, doc);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024)
    return err("handoff: invalid plan");
  const marker = parseLatestAutoReviewMarker(readFileSync(path, "utf8"));
  if (marker?.verdict !== "pass") return err("handoff: plan is not stamped");
  const request = {
    sourceSession: deps.sessionId,
    doc,
    hash: marker.hash,
    targets,
    ...(marker.parentSpecHash ? { parentHash: marker.parentSpecHash } : {}),
  };
  const sourceProof = claudeProof(deps.cwd, deps.wfDir, request);
  if (!sourceProof) return err("handoff: source-unverified");
  const line = `handoff ${JSON.stringify({ ...request, sourceProof })}`;
  const parsed = parseHandoff(line);
  if (!parsed) return err("handoff: invalid reference");
  const result = checkHandoff(deps.cwd, parsed, proofMatches(deps.cwd), "same");
  return result.proceed
    ? ok(`${line}\n`, null)
    : err(`handoff: ${result.reason}`);
}

function proofMatches(root: string) {
  return (wfDir: string, request: HandoffRequest) =>
    claudeProof(root, wfDir, request) === request.sourceProof;
}

function cmdHandoff(
  command: "handoff-reference" | "handoff-check" | "handoff-recheck",
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const json = (success: boolean, value: object) => ({
    exitCode: success ? 0 : 1,
    stdout: `${JSON.stringify(value)}\n`,
    stderr: "",
  });
  const fail = (reason: string) =>
    command === "handoff-recheck"
      ? json(false, { sourceValid: false })
      : json(false, stopped(reason));
  try {
    if (
      deps.wfDirSource !== "derived" ||
      !isValidSessionId(deps.sessionId) ||
      process.env.DOCUMENT_WORKFLOW_DIR ||
      process.env.CASM_SELF ||
      args.some((arg) => arg.startsWith("-")) ||
      realpathSync(deps.actualCwd ?? deps.cwd) !== realpathSync(deps.cwd)
    )
      return fail("invalid-context");
    if (command === "handoff-reference") return handoffReference(deps, args);
    if (command === "handoff-recheck") {
      // This argument is supplied by a model. Only PreInvocation can attest
      // to the actual user input. Never return a standalone edit decision.
      if (!deps.antigravitySession || args.length !== 1)
        return fail("invalid-request");
      const text = `handoff ${args[0]}`;
      const request = parseHandoff(text);
      if (!request) return fail("invalid-request");
      const result = checkHandoff(
        deps.cwd,
        request,
        proofMatches(deps.cwd),
        "unknown",
      );
      return json(result.proceed, {
        sourceValid: result.proceed,
        conversationId: deps.sessionId,
        requestDigest: createHash("sha256").update(text).digest("hex"),
      });
    }
    const request =
      deps.codexSession && args.length
        ? codexHandoff(deps.codexSession, args)
        : null;
    if (!request) return fail("receiver-unverified");
    const result = checkHandoff(
      deps.cwd,
      request,
      proofMatches(deps.cwd),
      "none",
    );
    return json(result.proceed, result);
  } catch {
    // Filesystem errors may contain private paths or transcript excerpts.
    return fail("source-unverified");
  }
}

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string>;
}

/** Flags that take no value, so `round --full spec.md` keeps `spec.md` positional. */
const BOOLEAN_FLAGS = new Set([
  "full",
  "extend",
  "self-extend",
  "reframer-extend",
]);

const WORKFLOW_HELP = `usage: workflow-cli <command> [doc] [--flags]

flow:
  1. round: workflow-cli round <doc>
  2. reviewer: run each reviewer with the stdout of workflow-cli review-brief <doc> <reviewer> as its prompt, then fill every - verdict: line; Codex uses review-request then sync
  3. impl-notes: write implementation findings to <wfDir>/impl-notes.md under ## <doc> Round R
  4. triage: workflow-cli triage <doc> --adopted N --excluded M --plan P --impl I
  5. stamp: workflow-cli stamp <doc> --verdict pass --reviewers a+b
  6. ask-approval: workflow-cli ask-approval; obtain human approval (Codex: sync <doc>)
  7. 実装: read the approved plan and pending impl-notes, then implement within the plan's scope

classification: intent-alignment-triage skill; 反映後に pass で stamp。
Execution-layer plans require evidence recorded with workflow-test-evidence before stamp.
details: workflow-cli triage --help / workflow-cli stamp --help
reset is not a way out when stuck; use status and this help to find the next step.

commands:
  status                      show the workflow state of the session
  dir                         print the workflow dir (wfDir=...)
  round <doc>                 insert the document's one review round; human-requested extensions use --extend --reason
  stamp <doc>                 record the round verdict and hash
  triage <doc>                record the intent alignment triage result
  ask-approval                print the approval question text
  sync <doc>                  import verified Codex/casm reviews and user approval
  review-brief <doc> <reviewer>  print the prompt to launch a reviewer with (line 1 ties the run to the round)
  review-request <doc>        register a Codex or casm (--via casm) reviewer assignment; optionally bind prompt SHA-256 (--seal-nonce)
  reset                       archive the workflow dir contents (needs --confirm)
  verify-diff                 before merge: report which files changed since --base are in an approved plan (report only)
  handoff-reference <plan> <target>...  Claude Code: print the handoff line for the user
  handoff-check <target>...   Codex: verify the latest user handoff and the source, without editing
  handoff-recheck <json>      Antigravity: recheck only the source of a PreInvocation handoff
  observe-start <operation> <target>... --base <ref> [--handoff <origin>] [--reference <json>]
                              record a diagnostic baseline for Write, patch, write_file or shell
  observe-end <id>            compare the same targets once; never grants permission

flags:
  --full                      round: a full round (Key Decisions changed)
  --verdict pass   stamp: the round verdict
  --reviewers <a+b>           stamp: the reviewers that ran
  --via <codex|casm>          review-request: assignment target (default: codex)
  --seal-nonce <32hex>        review-request --via casm: bind finalized prompt SHA-256 once
  --prompt-sha256 <64hex>     review-request --via casm: prompt SHA-256 hex digest
  --extend --reason "<why>"   round: extend after the human requests another review
  --adopted <N>               triage: findings adopted
  --excluded <M>              triage: findings excluded
  --plan <P>                  triage: findings to decide in the plan
  --impl <I>                  triage: findings to handle during implementation
  --confirm                   reset: actually move the entries
  --base <ref>                verify-diff: compare against <ref>...HEAD (default: origin/HEAD)
  --wf-dir <dir>              target another workflow dir
  -h, --help                  print this help and exit 0
`;

const CLASSIFICATION_HELP = `分類: intent-alignment-triage skill。採用した指摘を次の基準で分ける。
計画で決める: 元に戻せない、または起きても気づけない / 深刻度が高い（データの損失、秘密の漏えい、作業が進められなくなる） / 通常の使い方で頻繁に起きる / 作業の目的そのものを果たさない。
例（計画で決める）: 承認前の triage 記録でも stamp が通り、未分類の指摘のまま承認へ進む。
例（実装で拾う）: 負数の引数を拒否するテストがない。
計画で決める指摘を反映してから pass で stamp。
`;

const TRIAGE_HELP = `usage: workflow-cli triage <doc> --adopted N --excluded M --plan P --impl I
round → reviewer の結果を書く → impl-notes を書く → triage → stamp の順。
4 つの値は必須の 0 以上の整数で、P + I = N。
Reviewer Outputs がない、現在の round に空の - verdict: 行がある、または件数が不整合なら拒否する。
失敗した reviewer は - verdict: failed (<理由>) と書く。
I > 0 なら <wfDir>/impl-notes.md の ## <doc> Round R に未処理の - [ ] が I 行以上必要。
1 行の例: - [ ] reviewer: 指摘。仮の決定: 対応。確かめ方: テスト。
次は workflow-cli stamp <doc> --verdict pass --reviewers a+b。
${CLASSIFICATION_HELP}`;

const STAMP_HELP = `usage: workflow-cli stamp <doc> --verdict pass --reviewers a+b
round → reviewer → impl-notes → triage → stamp → ask-approval の順。
先に workflow-cli triage <doc> --adopted N --excluded M --plan P --impl I を実行する。
今の round の triage marker が無ければ拒否する（旧形式・pending は数えない）。
計画で決める指摘を反映してから --verdict pass で stamp する。
ユーザーの判断が必要な指摘は stamp の前にユーザーへ確認する。pass は plan の件数を問わない。
reviewer の起動証跡も必要。stamp の後は workflow-cli ask-approval。
実行層の plan は workflow-test-evidence でテストの証跡を記録する。
${CLASSIFICATION_HELP}`;

/**
 * Returns the help text when argv asks for it, otherwise null. Needs no deps,
 * so `main` can call it before resolveCliDeps touches the session. It walks
 * argv the way parseArgs does: a `--flag` outside BOOLEAN_FLAGS consumes the
 * next token as its value, so `stamp --verdict --help` is not a help request.
 */
export function workflowHelpText(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      return argv[0] === "triage"
        ? TRIAGE_HELP
        : argv[0] === "stamp"
          ? STAMP_HELP
          : WORKFLOW_HELP;
    }
    if (token?.startsWith("--") && !BOOLEAN_FLAGS.has(token.slice(2))) i++;
  }
  return null;
}

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = "true";
        continue;
      }
      const value = args[i + 1];
      flags[key] = value ?? "";
      i++;
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

/**
 * Which wfDir this invocation targets: a --wf-dir flag (validated as a strict
 * descendant of .tmp/sessions) wins over the resolved `deps.wfDir`. A flag
 * that differs from the resolved dir is honoured with a warning; an invalid
 * or empty flag is an error rather than a fallback, since the operator named
 * a target (a smoke test once inserted a round into an approved spec by
 * falling back).
 */
export function resolveTargetWfDir(
  flags: Record<string, string>,
  deps: RunWorkflowCliDeps,
):
  | {
      wfDir: string;
      source: WfDirSource;
      warning: string | null;
      error?: undefined;
    }
  | { error: string } {
  if ("wf-dir" in flags && !flags["wf-dir"]) {
    return { error: "--wf-dir needs a value" };
  }
  const flagValue = flags["wf-dir"];
  if (!flagValue) {
    if (deps.wfDirSource === "none") {
      return {
        error:
          "no workflow dir was resolved for this session; pass --wf-dir <dir>",
      };
    }
    return { wfDir: deps.wfDir, source: deps.wfDirSource, warning: null };
  }
  const candidate = resolve(deps.cwd, flagValue);
  if (!isStrictlyUnderProjectSubdir(deps.cwd, SESSIONS_SUBDIR, candidate)) {
    return {
      error: `--wf-dir "${sanitizeForDisplay(flagValue)}" is not a strict descendant of ${SESSIONS_SUBDIR}; refusing rather than falling back`,
    };
  }
  const warning =
    deps.wfDirSource !== "none" && candidate !== deps.wfDir
      ? `--wf-dir points at ${candidate}, not the resolved dir ${deps.wfDir} (source=${deps.wfDirSource})`
      : null;
  return { wfDir: candidate, source: "override", warning };
}

function approvalStatusLine(content: string): string | null {
  const m = content.match(APPROVAL_STATUS_LINE_REGEX);
  return m ? m[0] : null;
}

/**
 * Safety net shared by round/stamp/triage: none of them is allowed to write
 * a diff that touches the Approval Status line — approval is human-only
 * (spec R9). Structurally, none of the three write paths below ever edits
 * that line; this check exists so a future change to any of them that
 * accidentally does gets caught here rather than shipping.
 */
export function wouldTouchApprovalStatus(
  oldContent: string,
  newContent: string,
): boolean {
  return approvalStatusLine(oldContent) !== approvalStatusLine(newContent);
}

function normalizersFor(documentType: WorkflowDocumentType) {
  return documentType === "plan-numbered" ? PLAN_NORMALIZERS : SPEC_NORMALIZERS;
}

/**
 * The extension-count line for one document's current cycle, or null when
 * there is none. Read failures give null: the count is information for the
 * approver, so a missing log or document must not fail `status` or
 * `ask-approval`.
 */
function extensionCountLine(wfDir: string, docName: string): string | null {
  let rows: ReturnType<typeof parseExtensionLog>;
  let docContent: string;
  try {
    rows = parseExtensionLog(
      readFileSync(resolve(wfDir, "round-extensions.log"), "utf-8"),
    );
    docContent = readFileSync(resolve(wfDir, docName), "utf-8");
  } catch {
    return null;
  }
  const line = formatExtensionTally(
    tallyExtensions(rows, docName, lastPassMarkerRound(docContent)),
  );
  return line === null ? null : `${docName}: ${line}`;
}

function currentRoundSection(content: string): string {
  const headings = [
    ...content.matchAll(/^## Reviewer Outputs \(Round \d+\)[ \t]*\r?$/gm),
  ];
  const last = headings.at(-1);
  if (last === undefined) return "";
  return (
    content
      .slice((last.index ?? 0) + last[0].length)
      .split(/^#{1,2}[ \t]+/m)[0] ?? ""
  );
}

function hasPendingVerdict(content: string): boolean {
  return /^[ \t]*- verdict:[ \t]*\r?$/m.test(currentRoundSection(content));
}

function latestTriagePlan(content: string, round: number): number | null {
  const markers = [
    ...content.matchAll(
      /<!--\s*intent-triage:\s*adopted=(\d+); excluded=(\d+); plan=(\d+); impl=(\d+); round=(\d+); at=[^>]+-->/g,
    ),
  ];
  const latest = markers.filter((m) => Number(m[5]) === round).at(-1);
  return latest === undefined ? null : Number(latest[3]);
}

function hasRoundStamp(content: string, round: number): boolean {
  return [...content.matchAll(REVIEW_MARKER_REGEX)].some((m) => {
    const field = /(?:auto-review:|;)\s*round=(\d+)(?:;|\s*-->)/.exec(m[0]);
    return field !== null && Number(field[1]) === round;
  });
}

function workflowNextAction(
  wfDir: string,
  docName: string,
  pending: number,
): string {
  const docPath = resolve(wfDir, docName);
  const content = existsSync(docPath) ? readFileSync(docPath, "utf8") : "";
  const round = countReviewerOutputsRounds(content);
  if (round === 0) return `workflow-cli round ${docName}`;
  if (hasPendingVerdict(content))
    return `run reviewer(s) and write their results in ${docName}; failed reviewers: - verdict: failed (<理由>)`;
  const plan = latestTriagePlan(content, round);
  if (plan === null)
    return `workflow-cli triage ${docName} --adopted N --excluded M --plan P --impl I`;
  if (!hasRoundStamp(content, round))
    return `workflow-cli stamp ${docName} --verdict pass --reviewers a+b`;
  const marker = parseLatestAutoReviewMarker(content);
  const hash = computeDocumentHash(
    content,
    normalizersFor(getWorkflowDocumentType(docPath) ?? "plan"),
  );
  if (marker?.verdict !== "pass" || marker.hash !== hash)
    return `fix ${docName}, then workflow-cli round ${docName}`;
  if (!evaluateApprovalReadiness(wfDir, docName).alreadyApproved)
    return "workflow-cli ask-approval";
  return `実装: read the approved ${docName} and implement it (impl-notes: ${pending} pending)`;
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

function cmdStatus(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, warning } = resolvedDir;
  const wfPaths = resolveWorkflowPaths(wfDir);
  const twoLayer = existsSync(wfPaths.spec);
  const targetArg = positional[0];
  const docLabel = twoLayer ? "spec.md" : "plan.md";
  const lines: string[] = [];
  if (existsSync(wfDir)) {
    for (const name of readdirSync(wfDir)
      .filter(
        (n) =>
          /^plan(?:-\d+)?\.md$/.test(n) &&
          lstatSync(resolve(wfDir, n)).isFile(),
      )
      .sort()) {
      const hash = computeStampHash(readFileSync(resolve(wfDir, name), "utf8"));
      lines.push(
        `test evidence: ${name} ${hash && evidenceBasis(wfDir, name, hash) ? "present" : "missing"}`,
      );
    }
  }
  if (targetArg) {
    // The decision the guard makes for a write to this path (berlysia/dotfiles-archive#209-2): its
    // shortcuts first, then the gate. The path is relative to where the CLI
    // runs, like any shell argument.
    const target = resolve(deps.cwd, expandTilde(targetArg));
    const label = sanitizeForDisplay(target);
    const exemption = classifyExemption(target, deps.cwd, wfDir);
    lines.push(
      exemption
        ? `Document workflow gate: \`${label}\` is not gated (${exemption === "workflow-document" ? "a workflow document" : "outside the project"}).`
        : formatTargetEvaluation(
            evaluateTarget({ projectRoot: deps.cwd, wfDir, target }),
            label,
            docLabel,
          ),
    );
  } else {
    // No target means no allow/deny verdict to state: in two-layer mode the
    // plan-N.md side is not evaluated here, so even a passing spec.md does
    // not mean a write is allowed.
    const primary = twoLayer ? wfPaths.spec : wfPaths.plan;
    const diagnosis = diagnoseGate(wfDir, primary, deps.cwd);
    lines.push(
      `Document workflow gate${twoLayer ? " (two-layer)" : ""}: conditions on \`${sanitizeForDisplay(docLabel)}\`:`,
      formatGateChecklist(diagnosis),
    );
    const primaryCount = extensionCountLine(wfDir, docLabel);
    if (primaryCount !== null) lines.push(primaryCount);
    // The plan-N.md side, one line each, so the reader can tell which plans
    // are ready without asking about a path.
    if (twoLayer) {
      for (const plan of summarizePlans(wfDir, deps.cwd)) {
        const mark = plan.blockedBy
          ? `✗ ${plan.blockedBy}`
          : plan.via === "delegation"
            ? "✓ (delegated)"
            : "✓";
        lines.push(`plan: ${plan.name} ${mark}`);
        const planCount = extensionCountLine(wfDir, plan.name);
        if (planCount !== null) lines.push(planCount);
      }
    }
  }

  if (existsSync(resolve(wfDir, ".tripwire-disabled"))) {
    lines.push("tripwire: disabled (see .tripwire-disabled for the reason)");
  } else if (existsSync(resolve(wfDir, ".tripwire-baseline"))) {
    lines.push("tripwire: armed");
  } else {
    lines.push("tripwire: not yet armed");
  }

  if (twoLayer) {
    lines.push(
      resolveSpecContext(wfDir, deps.cwd).delegation !== null
        ? `delegation: active (a plan-N.md within spec.md's ## Scope clears without its own approval; to revoke, set the \`- Approval Status:\` line of ${sanitizeForDisplay(resolve(wfDir, "spec.md"))} back to pending)`
        : "delegation: none",
    );
  }

  // The route of the latest recorded approval per document, so a human can
  // tell an utterance-recorded approval from an AskUserQuestion one.
  const { latest } = readLatestApprovals(wfDir);
  for (const [doc, record] of latest) {
    lines.push(
      `approval via: ${sanitizeForDisplay(doc)} via=${record.via ?? "unknown"}`,
    );
  }

  const implNotes = readImplNotes(wfDir);
  let nextDoc = docLabel;
  if (twoLayer && evaluateApprovalReadiness(wfDir, "spec.md").alreadyApproved) {
    const plans = summarizePlans(wfDir, deps.cwd);
    nextDoc =
      plans.find((plan) => plan.blockedBy)?.name ?? plans[0]?.name ?? docLabel;
  }
  const next = `Next: ${workflowNextAction(wfDir, nextDoc, countPendingImplNotes(implNotes.content))}`;
  const output = lines.join("\n");
  const withNext = /^Next:.*$/m.test(output)
    ? output.replace(/^Next:.*$/gm, next)
    : `${output}\n${next}`;
  return ok(
    `${withNext}\n${implNotes.notice ? `${implNotes.notice}\n` : ""}`,
    warning,
  );
}

// ---------------------------------------------------------------------------
// Read-only gate checks and diagnostic observation records
// ---------------------------------------------------------------------------

// Observations are diagnostic only. No observation grants permission to edit.
type Origin = "claude" | "codex" | "antigravity";
interface ObservationOptions {
  operation: string;
  targets: string[];
  base: string;
  origin: Origin | null;
  reference: HandoffRequest | null;
}
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const OBS_HASH = /^[a-f0-9]{64}$/;
const gitObject = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function observationOptions(args: string[]): ObservationOptions {
  const [operation, ...rest] = args;
  const targets: string[] = [];
  let base, origin, reference;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--base" && !base) base = rest[++i];
    else if (arg === "--handoff" && !origin) origin = rest[++i];
    else if (arg === "--reference" && !reference) reference = rest[++i];
    else if (arg && !arg.startsWith("-")) targets.push(arg);
    else throw new Error("invalid arguments");
    if (!rest[i]) throw new Error("missing argument");
  }
  if (
    !operation ||
    !["Write", "patch", "write_file", "shell"].includes(operation) ||
    !base ||
    base.length > 200 ||
    !BASE_REF_RE.test(base) ||
    base.includes("..") ||
    (origin !== undefined &&
      origin !== "claude" &&
      origin !== "codex" &&
      origin !== "antigravity") ||
    (reference && origin !== "claude")
  )
    throw new Error("invalid observation");
  const parsed = reference ? parseHandoff(`handoff ${reference}`) : null;
  if (reference && !parsed) throw new Error("invalid reference");
  return {
    operation,
    targets,
    base,
    origin: origin ?? null,
    reference: parsed,
  };
}

function observationGit(
  deps: RunWorkflowCliDeps,
  args: string[],
): string | null {
  if (deps.observationGit) return deps.observationGit(args);
  if (!existsSync(join(deps.cwd, ".git"))) return null;
  const r = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "--literal-pathspecs",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=",
      ...args,
    ],
    { cwd: deps.cwd, encoding: "utf8", timeout: 3000, maxBuffer: 1024 * 1024 },
  );
  return r.status === 0 ? r.stdout : null;
}

function revision(deps: RunWorkflowCliDeps, ref: string) {
  const value = observationGit(deps, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ])?.trim();
  return value && gitObject.test(value) ? value : null;
}

function gitPosition(deps: RunWorkflowCliDeps, opts: ObservationOptions) {
  const head = revision(deps, "HEAD");
  const base = revision(deps, opts.base);
  const refs = { head, base };
  if (!head || !base) return { ...refs, index: null };
  const entries = observationGit(deps, ["ls-files", "-u", "-z"]);
  const listed = observationGit(deps, [
    "ls-files",
    "--cached",
    "-z",
    "--",
    ...opts.targets,
  ]);
  const staged = observationGit(deps, [
    "diff",
    "--cached",
    "--no-ext-diff",
    "--no-renames",
    "--name-only",
    "-z",
    head,
    "--",
    ...opts.targets,
  ]);
  if (entries !== "" || listed === null || staged === null)
    return { ...refs, index: null };
  const tracked = new Set(listed.split("\0"));
  const changes = new Set(staged.split("\0"));
  return {
    ...refs,
    index: opts.targets.map((target) => ({
      tracked: tracked.has(target),
      staged: changes.has(target),
    })),
  };
}

function branchFiles(deps: RunWorkflowCliDeps, base: string) {
  return (
    deps.listChangedFiles ??
    ((ref: string) => defaultListChangedFiles(deps.cwd, ref))
  )(base);
}

function gateForFile(root: string, wfDir: string, file: string) {
  const target = resolve(root, file);
  const exemption = classifyExemption(target, root, wfDir);
  return exemption
    ? { kind: "exempt" as const, exemption }
    : evaluateTarget({ projectRoot: root, wfDir, target, label: file });
}

interface ObservationGate {
  coverage: Coverage;
  owner: string | null;
  hash: string | null;
  parentHash: string | null;
}
function observationGates(
  deps: RunWorkflowCliDeps,
  opts: ObservationOptions,
): ObservationGate[] {
  const blank = (coverage: Coverage): ObservationGate => ({
    coverage,
    owner: null,
    hash: null,
    parentHash: null,
  });
  if (opts.operation === "shell")
    return opts.targets.map(() => blank("unverified"));
  if (opts.origin) {
    const request =
      opts.origin !== "claude"
        ? null
        : deps.codexSession
          ? codexHandoff(deps.codexSession, opts.targets)
          : deps.antigravitySession
            ? opts.reference
            : null;
    if (
      !request ||
      request.targets.length !== opts.targets.length ||
      !opts.targets.every((t) => request.targets.includes(t))
    )
      return opts.targets.map(() => blank("unverified"));
    const result = checkHandoff(
      deps.cwd,
      request,
      proofMatches(deps.cwd),
      "unknown",
    );
    return opts.targets.map((target) => {
      const item = result.targets.find((t) => t.target === target);
      const coverage: Coverage =
        item?.reason === "off-plan-record-required"
          ? "off-plan"
          : item?.reason.includes("version-mismatch")
            ? "expired"
            : item?.proceed && deps.codexSession
              ? "covered"
              : "unverified";
      return {
        coverage,
        owner: request.doc,
        hash: request.hash,
        parentHash: request.parentHash ?? null,
      };
    });
  }
  return opts.targets.map((file) => {
    const gate = gateForFile(deps.cwd, deps.wfDir, file);
    if (gate.kind === "no-plan-owner")
      return { ...blank("off-plan"), parentHash: gate.specHash };
    if (gate.kind !== "allow")
      return blank(gate.kind === "deny" ? "denied" : gate.kind);
    const marker = parseLatestAutoReviewMarker(
      readFileSync(gate.owner, "utf8"),
    );
    if (!marker) return blank("unverified");
    return {
      coverage: "covered",
      owner: basename(gate.owner),
      hash: marker.hash,
      parentHash: marker.parentSpecHash ?? null,
    };
  });
}

const auditNames = ["gate-blocks.log", "off-plan-writes.log"];
function auditPosition(dir: string, name: string) {
  try {
    const raw = readLocal(dir, name);
    if (raw === null) return null;
    const file = lstatSync(join(dir, name));
    return {
      size: raw.length,
      hash: digest(raw),
      identity: `${file.dev}:${file.ino}`,
    };
  } catch {
    return "unavailable" as const;
  }
}

function auditDelta(
  dir: string,
  name: string,
  prior: ReturnType<typeof auditPosition>,
  root: string,
  targets: string[],
) {
  try {
    const raw = readLocal(dir, name);
    if (raw === null) return { status: prior === null ? "missing" : "lost" };
    const current = auditPosition(dir, name);
    if (
      !current ||
      current === "unavailable" ||
      prior === "unavailable" ||
      current.hash !== digest(raw)
    )
      return { status: "unavailable" };
    if (prior && prior.identity !== current.identity)
      return { status: "replaced" };
    if (
      prior &&
      (raw.length < prior.size ||
        digest(raw.slice(0, prior.size)) !== prior.hash)
    )
      return { status: "truncated" };
    const lines = raw
      .slice(prior?.size ?? 0)
      .split("\n")
      .filter(Boolean);
    const matches = targets.map(
      (target) =>
        lines.filter((line) =>
          [target, join(root, target)].some((p) =>
            line.endsWith(`\tpath=${JSON.stringify(p)}`),
          ),
        ).length,
    );
    return {
      status:
        lines.length === 0
          ? "unchanged"
          : lines.length > 1 || !matches.includes(1)
            ? "ambiguous"
            : "candidate",
      matches,
    };
  } catch {
    return { status: "unavailable" };
  }
}

function observeBefore(
  deps: RunWorkflowCliDeps,
  dir: string,
  binding: string,
  opts: ObservationOptions,
) {
  const files = opts.targets.map((t) => snapshotFile(deps.cwd, t));
  if (files.includes("unavailable")) throw new Error("unsafe target");
  const gates = observationGates(deps, opts);
  return {
    nonce: randomBytes(16).toString("hex"),
    binding,
    started: deps.now.toISOString(),
    opts,
    gates,
    files,
    git: gitPosition(deps, opts),
    logs: auditNames.map((n) => auditPosition(dir, n)),
  };
}
type Attempt = ReturnType<typeof observeBefore>;

function validateObservation(
  root: string,
  wfDir: string,
  opts: ObservationOptions,
) {
  const { targets } = opts;
  if (
    !Array.isArray(targets) ||
    !targets.length ||
    targets.length > 64 ||
    new Set(targets).size !== targets.length ||
    typeof opts.base !== "string" ||
    !BASE_REF_RE.test(opts.base) ||
    (opts.origin !== null &&
      !["claude", "codex", "antigravity"].includes(opts.origin)) ||
    (opts.reference !== null &&
      !parseHandoff(`handoff ${JSON.stringify(opts.reference)}`)) ||
    opts.base.includes("..") ||
    opts.base.length > 200 ||
    !["Write", "patch", "write_file", "shell"].includes(opts.operation)
  )
    throw new Error("invalid operation");
  for (const target of targets) {
    if (
      typeof target !== "string" ||
      target.length > 4096 ||
      target.startsWith("-") ||
      /[\p{Cc}\p{Zl}\p{Zp}\\:]/u.test(target) ||
      target
        .split("/")
        .some(
          (part) => !part || part === ".." || part === "." || part === ".git",
        ) ||
      target.startsWith(".tmp/") ||
      classifyExemption(resolve(root, target), root, wfDir) ||
      isProtectedPath(resolve(root, target), root, "file") !== false
    )
      throw new Error("unsafe target");
  }
}

function observeAfter(
  deps: RunWorkflowCliDeps,
  dir: string,
  id: string,
  prior: Attempt,
  harness: Origin,
) {
  const { opts } = prior;
  const files = opts.targets.map((t) => snapshotFile(deps.cwd, t));
  const gates = observationGates(deps, opts);
  const git = gitPosition(deps, opts);
  const comparable =
    git.index &&
    prior.git.index &&
    git.base &&
    git.base === prior.git.base &&
    git.head &&
    prior.git.head &&
    gitObject.test(prior.git.head) &&
    (git.head === prior.git.head ||
      observationGit(deps, [
        "merge-base",
        "--is-ancestor",
        prior.git.head,
        git.head,
      ]) === "");
  const changed = comparable && git.base ? branchFiles(deps, git.base) : null;
  const included =
    changed &&
    "files" in changed &&
    git.head === revision(deps, "HEAD") &&
    git.base === revision(deps, opts.base)
      ? new Set(changed.files)
      : null;
  const event = observationEvent({
    root: deps.cwd,
    sessionId: deps.sessionId,
    harness,
    ...(deps.codexSession
      ? { rolloutPath: deps.codexSession.rolloutPath }
      : {}),
    id,
    recordHash: id,
    operation: opts.operation,
    targets: opts.targets,
    started: prior.started,
  });
  const observations = opts.targets.map((target, i): ObservationTarget => {
    const initial = prior.gates[i],
      current = gates[i];
    if (!initial || !current) throw new Error("incomplete observation");
    const expired =
      initial.coverage === "covered" &&
      current.coverage !== "unverified" &&
      (current.coverage !== "covered" ||
        initial.owner !== current.owner ||
        initial.hash !== current.hash ||
        initial.parentHash !== current.parentHash);
    return {
      target,
      before: prior.files[i] === undefined ? "unavailable" : prior.files[i],
      after: files[i] === undefined ? "unavailable" : files[i],
      initial: initial.coverage,
      coverage: expired ? "expired" : current.coverage,
      diff: !included
        ? "unavailable"
        : included.has(target)
          ? "included"
          : "excluded",
    };
  });
  const summary = summarizeObservation(observations, event);
  return {
    ...summary,
    id,
    operation: opts.operation,
    origin: opts.origin ?? harness,
    harness,
    targets: summary.targets.map((t, i) => ({
      ...t,
      initialGate: prior.gates[i],
      currentGate: gates[i],
      indexBefore: prior.git.index?.[i] ?? null,
      indexAfter: git.index?.[i] ?? null,
    })),
    base: git.base,
    initialBase: prior.git.base,
    initialHead: prior.git.head,
    head: git.head,
    audit: auditNames.map((name, i) => ({
      name,
      ...auditDelta(dir, name, prior.logs[i] ?? null, deps.cwd, opts.targets),
    })),
  };
}

function cmdObserve(
  start: boolean,
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  try {
    const root = deps.cwd;
    const resolved = resolveWorkflowDir({
      cwd: root,
      sessionId: deps.sessionId,
      env: {},
    });
    if (
      deps.wfDirSource !== "derived" ||
      resolved.source !== "derived" ||
      resolved.dir !== deps.wfDir ||
      process.env.DOCUMENT_WORKFLOW_DIR ||
      process.env.CASM_SELF ||
      realpathSync(root) !== root ||
      realpathSync(deps.actualCwd ?? root) !== root ||
      !lstatSync(deps.wfDir).isDirectory()
    )
      return err("observe: invalid context");
    const dir = realpathSync(deps.wfDir);
    const harness = deps.codexSession
      ? "codex"
      : deps.antigravitySession
        ? "antigravity"
        : "claude";
    const stat = statSync(root);
    const binding = digest(
      JSON.stringify([root, stat.dev, stat.ino, dir, harness, deps.sessionId]),
    );
    if (start) {
      const opts = observationOptions(args);
      validateObservation(root, deps.wfDir, opts);
      const record = observeBefore(deps, dir, binding, opts);
      const raw = JSON.stringify(record);
      if (Buffer.byteLength(raw) > 256 * 1024)
        return err("observe: input too large");
      const id = digest(raw);
      createLocal(dir, `observation-${id}.json`, raw);
      const decision =
        record.gates.find((g) => g.coverage !== "covered")?.coverage ??
        "covered";
      return ok(
        `${JSON.stringify({ id, recordHash: id, decision, gates: record.gates })}\n`,
        null,
      );
    }
    const [id] = args;
    if (!id || args.length !== 1 || !OBS_HASH.test(id))
      return err("observe-end: invalid id");
    const raw = readLocal(dir, `observation-${id}.json`, true);
    if (!raw || digest(raw) !== id)
      return err("observe-end: missing or changed record");
    const prior = JSON.parse(raw) as Attempt;
    if (prior.binding !== binding)
      return err("observe-end: different session or root");
    validateObservation(root, deps.wfDir, prior.opts);
    const report = `${JSON.stringify(observeAfter(deps, dir, id, prior, harness))}\n`;
    createLocal(dir, `observation-${id}.end.json`, report);
    return ok(report, null);
  } catch {
    return err(
      "observe: invalid arguments, unsafe target or unavailable observation",
    );
  }
}

// verify-diff
export const VERIFY_DIFF_LOG = "verify-diff.log";

/**
 * The delivery-time check of docs/plans/dw-gate-to-verification.md, in its
 * report-only stage: each file the branch changed since `--base` is put to
 * the same decision the write gate makes (`evaluateTarget`), and the result
 * is printed and summarized in `<wfDir>/verify-diff.log` next to
 * gate-blocks.log. It never fails on an uncovered file: exit 0 unless the
 * arguments or git fail, so it cannot block a merge yet.
 */
function cmdVerifyDiff(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { flags } = parseArgs(args);
  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, warning } = resolvedDir;
  const base = flags.base ?? "origin/HEAD";
  if (!BASE_REF_RE.test(base)) {
    return err(
      `verify-diff: --base must be a git ref, got ${sanitizeForDisplay(base)}`,
    );
  }
  const wfPaths = resolveWorkflowPaths(wfDir);
  if (!isWorkflowActive(wfPaths, readWorkflowState(wfPaths.state))) {
    return ok(
      "verify-diff: no active workflow in this session; nothing to check.\n",
      warning,
    );
  }
  const changed = branchFiles(deps, base);
  if ("error" in changed) return err(`verify-diff: ${changed.error}`);

  const twoLayer = existsSync(wfPaths.spec);
  const docLabel = twoLayer ? "spec.md" : "plan.md";
  const lines: string[] = [];
  let covered = 0;
  let uncovered = 0;
  let notGated = 0;
  for (const file of changed.files) {
    const label = sanitizeForDisplay(file);
    const evaluation = gateForFile(deps.cwd, wfDir, file);
    if (evaluation.kind === "exempt") {
      notGated++;
      lines.push(`- ${label} (${evaluation.exemption})`);
      continue;
    }
    if (evaluation.kind === "allow") {
      covered++;
      lines.push(
        `✓ ${label} (${sanitizeForDisplay(evaluation.owner)}${evaluation.basis === "delegated" ? ", delegated" : ""})`,
      );
    } else if (evaluation.kind === "inactive") {
      notGated++;
      lines.push(`- ${label} (workflow inactive)`);
    } else {
      uncovered++;
      const why =
        evaluation.kind === "no-plan-owner"
          ? "not in any plan-N.md Files section"
          : `gate closed on ${docLabel}: ${firstUnmetCondition(evaluation.diagnosis)}`;
      lines.push(`✗ ${label} (${why})`);
    }
  }
  const summary = `verify-diff: base=${base} files=${changed.files.length} covered=${covered} uncovered=${uncovered} not-gated=${notGated}`;
  appendVerifyDiffLog(
    wfDir,
    `${deps.now.toISOString()}\t${summary.replace(/^verify-diff: /, "").replaceAll(" ", "\t")}\n`,
  );
  return ok(
    `${[summary, ...lines].join("\n")}\nreport only: an uncovered file does not block the merge yet.\n`,
    warning,
  );
}

function appendVerifyDiffLog(wfDir: string, line: string): void {
  try {
    appendFileSync(resolve(wfDir, VERIFY_DIFF_LOG), line, { mode: 0o600 });
  } catch {
    // Best-effort: the report on stdout is the result; the log is for counting.
  }
}

// ---------------------------------------------------------------------------
// dir
// ---------------------------------------------------------------------------

/**
 * The workflow dir and where it came from, for the model to write documents
 * into (rules/workflow.md). A derived dir that does not exist yet is the
 * normal first use; a pinned or overridden one that does not exist is
 * probably a typo or an old session's dir, so that is warned about.
 */
function cmdDir(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const resolvedDir = resolveTargetWfDir(parseArgs(args).flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const warnings = [resolvedDir.warning];
  if (resolvedDir.source !== "derived" && !existsSync(resolvedDir.wfDir)) {
    warnings.push(
      `${resolvedDir.wfDir} does not exist (source=${resolvedDir.source})`,
    );
  }
  let worktreeLine = "";
  const worktree = findLinkedWorktree(deps.actualCwd ?? deps.cwd, deps.cwd);
  if (worktree.kind === "same-repo" && worktree.root !== resolve(deps.cwd)) {
    const alias = resolve(worktree.root, relative(deps.cwd, resolvedDir.wfDir));
    if (spellWorktreeTmp(alias, deps.cwd) === resolvedDir.wfDir) {
      worktreeLine = `wfDirInWorktree=${alias}\n`;
    }
  }
  return ok(
    `wfDir=${resolvedDir.wfDir}\nsource=${resolvedDir.source}\n${worktreeLine}`,
    warnings.filter(Boolean).join("\n") || null,
  );
}

// ---------------------------------------------------------------------------
// round
// ---------------------------------------------------------------------------

function insertBeforeLatestMarker(content: string, insertion: string): string {
  const matches = [...content.matchAll(REVIEW_MARKER_REGEX)];
  const trimmedInsertion = insertion.trimEnd();
  if (matches.length === 0) {
    return `${content.trimEnd()}\n\n${trimmedInsertion}\n`;
  }
  const last = matches[matches.length - 1];
  const idx = last?.index ?? content.length;
  const before = content.slice(0, idx).trimEnd();
  const after = content.slice(idx);
  return `${before}\n\n${trimmedInsertion}\n\n${after}`;
}

function appendRoundBaseline(
  wfDir: string,
  round: number,
  doc: string,
  now: Date,
): void {
  try {
    const path = resolve(wfDir, ".round-baseline");
    const fd = openSync(
      path,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_APPEND |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, `${round}\t${now.toISOString()}\t${doc}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best-effort
  }
}

function isBareMarkdownName(name: string): boolean {
  return name.endsWith(".md") && name.length > ".md".length;
}

/**
 * Write commands take a bare document name only: the reframer record file
 * and the extension log are keyed by it, and a path like `../plan.md` would
 * write outside the workflow dir (spec K5).
 */
function bareDocumentNameError(docName: string): string | null {
  if (
    /[\t\r\n]/.test(docName) ||
    basename(docName) !== docName ||
    !isBareMarkdownName(docName)
  ) {
    return `invalid document name "${docName}": the document name must be a bare file name ending in .md (e.g. plan-1.md), not a path`;
  }
  return null;
}

/** The provenance lines every successful write command ends with (spec K5). */
function provenanceLines(wfDir: string, source: string, wrote: string): string {
  return `wfDir=${wfDir}\nsource=${source}\nwrote=${wrote}\n`;
}

function cmdRound(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  const docName = positional[0];
  if (!docName) {
    return err("round requires a document name (plan-N.md or spec.md)");
  }
  if (
    ["self-extend", "reframer-extend", "cause"].some((flag) => flag in flags)
  ) {
    return err(
      '--self-extend, --reframer-extend and --cause were removed; use --extend --reason "<reason>"',
    );
  }
  const nameError = bareDocumentNameError(docName);
  if (nameError) return err(nameError);
  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, source, warning } = resolvedDir;
  const docPath = resolve(wfDir, docName);
  if (!existsSync(docPath)) {
    return err(`document not found: ${docPath}`);
  }
  if (!lstatSync(docPath).isFile())
    return err(`document is not a regular file: ${docPath}`);
  const oldContent = readFileSync(docPath, "utf-8");
  const documentType = getWorkflowDocumentType(docPath) ?? "plan";
  const currentRound = countReviewerOutputsRounds(oldContent);
  const nextRound = currentRound + 1;
  if (currentRound > 0 && !hasRoundStamp(oldContent, currentRound)) {
    return err(
      `round ${currentRound} is not stamped; run workflow-cli triage ${docName}, then workflow-cli stamp ${docName} (see workflow-cli triage --help and workflow-cli stamp --help)`,
    );
  }
  const previous = parseLatestAutoReviewMarker(oldContent);
  // A plan-N.md whose spec.md changed after its stamp cannot be re-stamped
  // (stamp sends it here), so its own unchanged text must not refuse the
  // extension.
  const specPath = resolveWorkflowPaths(wfDir).spec;
  const parentChanged =
    documentType === "plan-numbered" &&
    previous?.parentSpecHash != null &&
    existsSync(specPath) &&
    previous.parentSpecHash !==
      computeDocumentHash(readFileSync(specPath, "utf-8"), SPEC_NORMALIZERS);
  if (
    previous?.verdict === "pass" &&
    !parentChanged &&
    previous.hash ===
      computeDocumentHash(oldContent, normalizersFor(documentType))
  ) {
    return err(
      `the pass stamp still matches ${docName}; run workflow-cli ask-approval`,
    );
  }

  if (currentRound > 0 && flags["extend"] !== "true") {
    return err(
      `refusing: ${docName}: address findings and stamp; if another review is needed, ask the user to run round ${docName} --extend --reason "<reason>"`,
    );
  }

  const extending = flags["extend"] === "true";
  const full = flags["full"] === "true";
  const phase = getRoundBudgetPhase(getRoundsInCycle(oldContent));
  const reason = sanitizeExtensionReason(flags["reason"] ?? "");
  if (extending && reason === "") {
    return err('--extend requires --reason "<why>"');
  }

  const roundPlan: RoundReviewerPlan = full
    ? { kind: "full" }
    : planRoundReviewers(oldContent, documentType, currentRound);

  const skeletonLines = [`## Reviewer Outputs (Round ${nextRound})`, ""];
  const rerun =
    roundPlan.kind === "delta"
      ? roundPlan.rerun
      : listRecommendedReviewers(oldContent, documentType, roundPlan).map((r) =>
          bareSlug(r.subagentType),
        );
  const hasAdditional =
    roundPlan.kind === "full" &&
    listRecommendedReviewers(oldContent, documentType, roundPlan).some(
      (r) => !r.always,
    );
  for (const slug of rerun) {
    skeletonLines.push(`### ${slug}`, "- verdict: ", "- 主指摘: ", "");
  }
  if (roundPlan.kind === "delta") {
    for (const slug of roundPlan.carried) {
      skeletonLines.push(
        `### ${slug}`,
        `- verdict: pass (carried from Round ${currentRound})`,
        `- 主指摘: Round ${currentRound} で pass、再実行なし`,
        "",
      );
    }
  }

  const newContent = insertBeforeLatestMarker(
    oldContent,
    skeletonLines.join("\n"),
  );

  if (wouldTouchApprovalStatus(oldContent, newContent)) {
    return err(
      "refusing: this change would touch the Approval Status line (approval is human-only)",
    );
  }

  writeFileSync(docPath, newContent);
  appendRoundBaseline(wfDir, nextRound, docName, deps.now);

  const warnings: string[] = [];
  // Below the budget an extension flag is unnecessary, so nothing is logged
  // or announced: the log stays a record of actual overruns.
  let extensionNote = "";
  if (phase !== "open" && extending) {
    try {
      appendFileSync(
        resolve(wfDir, "round-extensions.log"),
        `${formatExtensionLogLine({ at: deps.now, doc: docName, round: nextRound, approver: "human", reason })}\n`,
      );
    } catch {
      warnings.push(
        "could not write round-extensions.log (延長の記録を書けなかった): the extension count shown at approval will be one short. The gate and approval are not affected.",
      );
    }
    extensionNote = "extended at human request\n";
  }

  const summary =
    roundPlan.kind === "delta"
      ? `re-run: ${roundPlan.rerun.join(", ")}; carried: ${roundPlan.carried.join(", ") || "none"}`
      : `re-run: all always-on reviewers${currentRound > 0 ? " (full round)" : ""}`;
  return ok(
    `inserted "## Reviewer Outputs (Round ${nextRound})" into ${docName}\n${summary}\n${rerun.map((reviewer) => `workflow-cli review-brief ${docName} ${reviewer}`).join("\n")}\n${extensionNote}${provenanceLines(wfDir, source, docPath)}${hasAdditional ? "\n追加の reviewer を走らせないときは、その節に - verdict: failed (skipped) と書く" : ""}`,
    [warning, ...warnings].filter(Boolean).join("\n") || null,
  );
}

// ---------------------------------------------------------------------------
// stamp
// ---------------------------------------------------------------------------

/**
 * Latest baseline time recorded for `round` in `.round-baseline` (format:
 * `<round>\t<ISO>` per line, appended by `cmdRound`). Returns null when no
 * line for this round exists yet — Round 1 stamped without ever calling
 * `round` first, which falls back to wfDir's own creation time (`cmdStamp`
 * notes this on stderr; spec K5 N5/N17).
 */
function readRoundBaselineTime(
  wfDir: string,
  round: number,
  doc: string,
): string | null {
  const path = resolve(wfDir, ".round-baseline");
  if (!existsSync(path)) return null;
  let content: string;
  try {
    content = readFileSync(path, "utf-8");
  } catch {
    return null;
  }
  let latest: string | null = null;
  for (const line of content.split("\n")) {
    if (!line) continue;
    const [roundStr, at, name, ...extra] = line.split("\t");
    if (roundStr === undefined || at === undefined) continue;
    if (
      extra.length ||
      (name !== undefined &&
        (bareDocumentNameError(name) !== null || name !== doc))
    )
      continue;
    if (Number(roundStr) === round && (latest === null || at > latest)) {
      latest = at;
    }
  }
  return latest;
}

/**
 * Baseline used when `.round-baseline` has no entry for the round (typically
 * Round 1 stamped without running `round` first). The ledger is already
 * session-scoped, so accepting every entry of this session is the correct
 * window. A directory mtime is deliberately NOT used: the dir's mtime moves
 * whenever the cache, baseline or ledger itself is written, which would push
 * the window past legitimate reviewer runs recorded moments earlier.
 */
function sessionWideBaseline(): string {
  return new Date(0).toISOString();
}

/** Bare-slug-normalized set of reviewer subagent_types recorded at or after `baselineIso`. */
function readLedgerSlugsAtOrAfter(
  ledgerPath: string,
  baselineIso: string,
  doc: string,
  round: number,
): Set<string> {
  const slugs = new Set<string>();
  if (!existsSync(ledgerPath)) return slugs;
  let content: string;
  try {
    content = readFileSync(ledgerPath, "utf-8");
  } catch {
    return slugs;
  }
  for (const line of content.split("\n")) {
    const row = parseLedgerLine(line);
    // Only a 5-column row names a document and round; 3- and 4-column rows
    // never count, whatever their 4th column holds.
    if (
      row?.kind === "doc" &&
      row.doc === doc &&
      row.round === round &&
      row.at >= baselineIso
    ) {
      slugs.add(bareSlug(row.subagentType));
    }
  }
  return slugs;
}

/**
 * Why a reviewer's launches did not count: the newest unlinked row's reason
 * (4 columns, shown as a fixed Japanese label), the legacy 3-column label, and
 * each document the launches were recorded for.
 */
function ledgerHints(path: string, slug: string): string[] {
  try {
    const rows = readFileSync(path, "utf8")
      .split("\n")
      .map(parseLedgerLine)
      .filter(
        (row): row is NonNullable<typeof row> =>
          row !== null && bareSlug(row.subagentType) === slug,
      );
    const hints: string[] = [];
    const unlinked = rows.filter((row) => row.kind !== "doc").at(-1);
    if (unlinked?.kind === "reason") hints.push(reasonLabel(unlinked.reason));
    else if (unlinked?.kind === "legacy") hints.push(LEGACY_ROW_LABEL);
    for (const row of rows)
      if (row.kind === "doc")
        hints.push(`recorded for ${row.doc} round ${row.round}`);
    return hints;
  } catch {
    return [];
  }
}

function replaceReviewStatusLine(
  content: string,
  verdict: string,
): string | null {
  if (!REVIEW_STATUS_FIND_REGEX.test(content)) {
    return null;
  }
  return content.replace(
    REVIEW_STATUS_FIND_REGEX,
    `- Review Status: ${verdict}`,
  );
}

function buildMarkerLine(fields: {
  verdict: string;
  hash: string;
  designHash: string;
  reviewHash: string;
  round: number;
  parentSpecHash: string | null;
  at: string;
  reviewers: string;
}): string {
  const parts = [
    `verdict=${fields.verdict}`,
    `hash=${fields.hash}`,
    `design-hash=${fields.designHash}`,
    `review-hash=${fields.reviewHash}`,
    `round=${fields.round}`,
  ];
  if (fields.parentSpecHash !== null) {
    parts.push(`parent-spec-hash=${fields.parentSpecHash}`);
  }
  parts.push(`at=${fields.at}`, `reviewers=${fields.reviewers}`);
  return `<!-- auto-review: ${parts.join("; ")} -->`;
}

function cmdStamp(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  const docName = positional[0];
  const verdict = flags["verdict"];
  const reviewersFlag = flags["reviewers"];
  if (!docName) {
    return err("stamp requires a document name (plan-N.md or spec.md)");
  }
  const stampNameError = bareDocumentNameError(docName);
  if (stampNameError) return err(stampNameError);
  if (!verdict || !VALID_VERDICTS.has(verdict)) {
    return err("stamp requires --verdict pass");
  }
  if (verdict !== "pass") {
    return err(
      "計画で決める指摘を反映してから --verdict pass で stamp する。ユーザーの判断が必要なら stamp せずにユーザーへ確認する。",
    );
  }
  if (!reviewersFlag) {
    return err("stamp requires --reviewers a+b+c");
  }

  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, source, warning } = resolvedDir;
  const docPath = resolve(wfDir, docName);
  if (!existsSync(docPath)) {
    return err(`document not found: ${docPath}`);
  }

  if (!lstatSync(docPath).isFile())
    return err(`document is not a regular file: ${docPath}`);

  const oldContent = readFileSync(docPath, "utf-8");
  const documentType = getWorkflowDocumentType(docPath) ?? "plan";
  const currentRound = countReviewerOutputsRounds(oldContent);
  if (currentRound === 0) {
    return err(
      `no "## Reviewer Outputs (Round N)" section found in ${docName}; run \`workflow-cli round ${docName}\` first`,
    );
  }

  // The design layer's center is its Contract Delta (DW-21): a pass stamp
  // needs at least one well-formed row. Whether the rows are true is the
  // reviewers' question.
  if (verdict === "pass" && documentType !== "plan-numbered") {
    const delta = parseContractDelta(oldContent);
    if (!delta.ok) {
      return err(`${docName}: ${delta.reason}. ${CONTRACT_DELTA_FORMAT}`);
    }
  }

  const reviewHash = computeReviewHash(oldContent);
  const roundMarkers = [...oldContent.matchAll(REVIEW_MARKER_REGEX)]
    .map((m) => m[0])
    .filter((marker) => {
      const field = /(?:auto-review:|;)\s*round=(\d+)(?:;|\s*-->)/.exec(marker);
      return field !== null && Number(field[1]) === currentRound;
    });
  const lastRoundMarker = roundMarkers.at(-1);
  if (lastRoundMarker !== undefined) {
    const priorHash = /(?:auto-review:|;)\s*review-hash=([^;\s]+)/.exec(
      lastRoundMarker,
    )?.[1];
    if (priorHash !== reviewHash) {
      return err(
        `design sections changed or the prior review hash is missing; ask the user to run round ${docName} --extend --reason "<reason>"`,
      );
    }
    // The review of this round was given against the spec.md its marker
    // names. A re-stamp that would move the plan to another spec.md is a
    // new review, which only the human's extension starts.
    if (documentType === "plan-numbered") {
      const priorParent =
        /(?:auto-review:|;)\s*parent-spec-hash=([^;\s]+)/.exec(
          lastRoundMarker,
        )?.[1];
      const specPath = resolveWorkflowPaths(wfDir).spec;
      const currentParent = existsSync(specPath)
        ? computeDocumentHash(readFileSync(specPath, "utf-8"), SPEC_NORMALIZERS)
        : null;
      // A prior marker without the field was not written by stamp (stamp
      // always writes it for plan-N.md); refusing it would stop nothing a
      // tool Edit of the marker could not already do.
      if (priorParent !== undefined && priorParent !== currentParent) {
        return err(
          `parent-spec-hash changed since this round's stamp (spec.md changed after the plan was reviewed); the plan needs a new review: ask the user to run round ${docName} --extend --reason "<reason>"`,
        );
      }
    }
  }

  const triagePlan = latestTriagePlan(oldContent, currentRound);
  if (triagePlan === null) {
    return err(
      `round ${currentRound} has no current triage marker; run workflow-cli triage ${docName} --adopted N --excluded M --plan P --impl I (old-format and pending markers do not count)`,
    );
  }

  // Round N is held to the always-on reviewers Round N-1 left unresolved
  // (spec K6); anything ambiguous in Round N-1 falls back to the full set.
  // Content-selected reviewers are recommended for re-run but never required,
  // same as in Round 1, so a delta round is never stricter than a full one.
  const alwaysOnSlugs = reviewersForDocumentType(documentType).map(
    (r) => r.slug as string,
  );
  const roundPlan = planRoundReviewers(
    oldContent,
    documentType,
    currentRound - 1,
  );
  const mandatorySlugs =
    roundPlan.kind === "delta"
      ? roundPlan.rerun.filter((slug) => alwaysOnSlugs.includes(slug))
      : alwaysOnSlugs;
  const ledgerPath = deps.ledgerPath ?? resolve(wfDir, "reviewer-runs.log");
  const baselineFromRound = readRoundBaselineTime(wfDir, currentRound, docName);
  const usedFallback = baselineFromRound === null;
  const baselineTime = baselineFromRound ?? sessionWideBaseline();

  const isCodex = Boolean(deps.codexSession);
  const isAntigravity = Boolean(deps.antigravitySession);
  const isClaude = !isCodex && !isAntigravity && deps.sessionId !== "";
  let casmRequests: CasmReviewRequest[] = [];
  if (isClaude) {
    try {
      casmRequests = scopedCasmRequests(
        wfDir,
        docPath,
        currentRound,
        deps.sessionId,
      );
      if (casmRequests.length > 0)
        importCasmRuns(wfDir, docPath, currentRound, deps);
    } catch (error) {
      return err(`cannot import casm reviewer evidence: ${String(error)}`);
    }
  }
  const ranSlugs = isClaude
    ? readLedgerSlugsAtOrAfter(ledgerPath, baselineTime, docName, currentRound)
    : new Set<string>();
  if (isCodex) {
    try {
      for (const row of readCodexRuns(wfDir)) {
        if (
          row.session === deps.sessionId &&
          row.doc === docPath &&
          row.round === currentRound &&
          row.at >= baselineTime
        ) {
          ranSlugs.add(row.reviewer);
        }
      }
    } catch (error) {
      return err(`cannot read Codex reviewer evidence: ${String(error)}`);
    }
  }
  try {
    const baselineMs = Date.parse(baselineTime);
    const casmText = readOwnedState(resolve(wfDir, CASM_RUNS));
    for (const row of parseCasmRuns(casmText)) {
      const atMs = Date.parse(row.at);
      const sessionMatches =
        deps.sessionId === ""
          ? row.session === ""
          : row.session === deps.sessionId || row.session === "";
      if (
        sessionMatches &&
        safeRealpath(row.doc) === safeRealpath(docPath) &&
        row.round === currentRound &&
        Number.isFinite(baselineMs) &&
        Number.isFinite(atMs) &&
        atMs >= baselineMs
      ) {
        ranSlugs.add(row.reviewer);
      }
    }
  } catch (error) {
    return err(`cannot read casm reviewer evidence: ${String(error)}`);
  }
  const missing = mandatorySlugs.filter((slug) => !ranSlugs.has(slug));

  const stderrParts: string[] = [];
  if (warning) stderrParts.push(warning);
  if (usedFallback) {
    stderrParts.push(
      `no .round-baseline entry for round ${currentRound}; accepting every reviewer run recorded in this session as the baseline (run \`workflow-cli round\` first to scope it to the round)`,
    );
  }

  if (missing.length > 0) {
    stderrParts.push(
      `missing reviewer run(s) in the ledger for round ${currentRound}: ${missing.join(", ")}. ${
        deps.codexSession
          ? "Complete the Codex reviewers with workflow-review metadata, then run workflow-cli sync <doc>."
          : deps.antigravitySession
            ? "Run them via reviewer-casm-run.ts (then run workflow-cli sync <doc>), then retry"
            : "Follow the guidance for each missing reviewer below, then retry"
      } — do not hand-edit reviewer ledgers.`,
    );
    for (const slug of missing) {
      if (isClaude) {
        stderrParts.push(
          casmRequests.some((req) => req.reviewer === slug)
            ? `${slug}: casm execution is incomplete or did not pass verification. Check casm ls --json; wait if still running, or relaunch with the same command if failed.`
            : `${slug}: launch according to delegation route --kind review.`,
        );
      }
      const hints = [...new Set(ledgerHints(ledgerPath, slug))];
      if (hints.length) stderrParts.push(`${slug}: ${hints.join(", ")}`);
      stderrParts.push(`workflow-cli review-brief ${docName} ${slug}`);
    }
    return { exitCode: 1, stdout: "", stderr: `${stderrParts.join("\n")}\n` };
  }

  let parentSpecHash: string | null = null;
  if (documentType === "plan-numbered") {
    const specPath = resolveWorkflowPaths(wfDir).spec;
    if (!existsSync(specPath)) {
      return err(
        `${docName} is a plan-N.md but no spec.md exists in ${wfDir}; parent-spec-hash cannot be computed`,
      );
    }
    parentSpecHash = computeDocumentHash(
      readFileSync(specPath, "utf-8"),
      SPEC_NORMALIZERS,
    );
  }

  const withStatus = replaceReviewStatusLine(oldContent, verdict);
  if (withStatus === null) {
    return err(`no "- Review Status:" line found in ${docName}`);
  }

  const hash = computeStampHash(oldContent, verdict);
  if (hash === null)
    return err(`no "- Review Status:" line found in ${docName}`);
  const evidence = evaluateEvidence(readEvidence(wfDir), docName, hash);
  if (documentType !== "spec" && !evidence.ok) {
    return err(
      `test evidence not accepted for ${sanitizeEvidenceText(docName).replace(/[\r\n]/g, " ")}: ${evidenceRejectionText(evidence)}\ntest evidence missing for ${docName}; write a new test in scratchpad and run workflow-test-evidence ${docName} -- <command> or, when tests cannot be written, workflow-test-evidence ${docName} --none --reason "<reason>"`,
    );
  }
  // The marker parser stops at the first `>`, so the placeholder must not contain one.
  const designHash = computeDesignHash(withStatus) ?? "none";
  const markerLine = buildMarkerLine({
    verdict,
    hash,
    designHash,
    reviewHash,
    round: currentRound,
    parentSpecHash,
    at: deps.now.toISOString(),
    reviewers: reviewersFlag,
  });
  const finalContent = `${withStatus.trimEnd()}\n\n${markerLine}\n`;

  if (wouldTouchApprovalStatus(oldContent, finalContent)) {
    return err(
      "refusing: this change would touch the Approval Status line (approval is human-only)",
    );
  }

  writeFileSync(docPath, finalContent);

  return {
    exitCode: 0,
    stdout: `stamped ${docName}: verdict=${verdict} hash=${hash}\nnext: ${verdict === "pass" ? "workflow-cli ask-approval" : `fix ${docName}, then workflow-cli round ${docName}`}\n${provenanceLines(wfDir, source, docPath)}`,
    stderr: stderrParts.length > 0 ? `${stderrParts.join("\n")}\n` : "",
  };
}

// ---------------------------------------------------------------------------
// Codex evidence synchronization
// ---------------------------------------------------------------------------

const CODEX_RUNS = "reviewer-runs.codex.jsonl";
const CODEX_REQUESTS = "reviewer-requests.codex.jsonl";
const CODEX_APPROVAL_REQUEST = "approval-request.codex.json";
const CODEX_STATE_LIMIT = 4 * 1024 * 1024;

interface CodexRunRow {
  session: string;
  doc: string;
  round: number;
  reviewer: string;
  at: string;
  callId: string;
}

interface CodexApprovalRequest {
  v: 1;
  session: string;
  at: string;
  docs: { name: string; hash: string }[];
  consumed: string[];
}

const STATE_LOCK_STALE_MS = 30_000;
const STATE_LOCK_TIMEOUT_MS = 2_000;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

/** Owned bounded state reader shared by Codex and casm ledgers. */
function readOwnedState(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > CODEX_STATE_LIMIT ||
      (process.getuid && stat.uid !== process.getuid())
    ) {
      throw new Error("Codex state must be an owned, bounded regular file");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function writeOwnedState(path: string, text: string): void {
  if (Buffer.byteLength(text) > CODEX_STATE_LIMIT)
    throw new Error("Codex state exceeds its size limit");
  const fd = openSync(
    path,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_NOFOLLOW |
      fsConstants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Codex state must be an owned regular file");
    }
    // Write the replacement before truncating; callers never accept malformed state.
    writeSync(fd, text, 0, "utf8");
    ftruncateSync(fd, Buffer.byteLength(text));
  } finally {
    closeSync(fd);
  }
}

function writeOwnedStateAtomic(path: string, text: string): void {
  if (Buffer.byteLength(text) > CODEX_STATE_LIMIT)
    throw new Error("workflow state exceeds its size limit");
  if (existsSync(path)) {
    const existingStat = lstatSync(path);
    if (
      !existingStat.isFile() ||
      (process.getuid && existingStat.uid !== process.getuid())
    ) {
      throw new Error("workflow state target must be an owned regular file");
    }
  }
  const tmpPath = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const fd = openSync(
    tmpPath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, text, 0, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, path);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure on rename error
    }
    throw error;
  }
}

function withOwnedStateLock<T>(
  wfDir: string,
  lockName: string,
  fn: () => T,
): T {
  const lockPath = resolve(wfDir, lockName);
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(
        lockPath,
        fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          fsConstants.O_WRONLY |
          fsConstants.O_NOFOLLOW,
        0o600,
      );
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const stat = lstatSync(lockPath);
        if (stat.isFile() && Date.now() - stat.mtimeMs > STATE_LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out acquiring state lock: ${lockName}`);
      }
      Atomics.wait(SLEEP_VIEW, 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore if lock file was removed externally
    }
  }
}

function readCodexRuns(wfDir: string): CodexRunRow[] {
  const text = readOwnedState(resolve(wfDir, CODEX_RUNS));
  if (text === null) return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null)
        throw new Error("invalid Codex reviewer row");
      const row = value as Record<string, unknown>;
      if (
        typeof row.session !== "string" ||
        typeof row.doc !== "string" ||
        !isAbsolute(row.doc) ||
        typeof row.round !== "number" ||
        !Number.isSafeInteger(row.round) ||
        row.round < 1 ||
        typeof row.reviewer !== "string" ||
        typeof row.at !== "string" ||
        !Number.isFinite(Date.parse(row.at)) ||
        typeof row.callId !== "string"
      ) {
        throw new Error("invalid Codex reviewer row");
      }
      return {
        session: row.session,
        doc: row.doc,
        round: row.round,
        reviewer: row.reviewer,
        at: row.at,
        callId: row.callId,
      };
    });
}

function readCodexRequests(wfDir: string): CodexReviewRequest[] {
  const text = readOwnedState(resolve(wfDir, CODEX_REQUESTS));
  if (text === null) return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null)
        throw new Error("invalid Codex reviewer request");
      const row = value as Record<string, unknown>;
      if (
        typeof row.session !== "string" ||
        typeof row.doc !== "string" ||
        !isAbsolute(row.doc) ||
        typeof row.round !== "number" ||
        !Number.isSafeInteger(row.round) ||
        row.round < 1 ||
        typeof row.reviewer !== "string" ||
        !isRecordedAgentSlug(row.reviewer) ||
        typeof row.baseline !== "string" ||
        !Number.isFinite(Date.parse(row.baseline)) ||
        typeof row.at !== "string" ||
        !Number.isFinite(Date.parse(row.at)) ||
        typeof row.nonce !== "string" ||
        !/^[0-9a-f]{32}$/.test(row.nonce) ||
        typeof row.taskName !== "string" ||
        (row.target !== undefined && typeof row.target !== "string")
      ) {
        throw new Error("invalid Codex reviewer request");
      }
      return {
        session: row.session,
        doc: row.doc,
        round: row.round,
        reviewer: row.reviewer,
        baseline: row.baseline,
        at: row.at,
        nonce: row.nonce,
        taskName: row.taskName,
        ...(typeof row.target === "string" ? { target: row.target } : {}),
      };
    });
}

/**
 * `review-brief <doc> <reviewer>`: the prompt a reviewer is launched with.
 * A document is accepted only as a workflow document directly in the workflow
 * dir (by name, or by an absolute path that normalizes into it) and only as a
 * regular file, so a brief never makes a reviewer read outside the dir. On any
 * failure stdout stays empty, so the output can be passed on as a prompt
 * without a check.
 */
function cmdReviewBrief(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  const [docArg, reviewer] = positional;
  if (!docArg || !reviewer)
    return err(
      "review-brief requires <doc> <reviewer>, e.g. workflow-cli review-brief spec.md logic-validator",
    );
  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const wfDir = resolve(resolvedDir.wfDir);
  if (/[\u0000-\u001f\u007f]/.test(docArg))
    return err("review-brief: the document argument has a control character");
  const docPath = isAbsolute(docArg) ? resolve(docArg) : resolve(wfDir, docArg);
  const docName = basename(docPath);
  if (
    (!isAbsolute(docArg) && docArg !== docName) ||
    dirname(docPath) !== wfDir ||
    !isWorkflowDocName(docName)
  )
    return err(
      "review-brief: the document must be spec.md, plan.md or plan-N.md in the workflow dir",
    );
  if (!isRecordedAgentSlug(reviewer) || /[\u0000-\u001f\u007f]/.test(reviewer))
    return err("review-brief: the reviewer is not a known reviewer subagent");
  let content: string;
  try {
    if (!lstatSync(docPath).isFile())
      return err(`review-brief: ${docName} is not a regular file`);
    content = readFileSync(docPath, "utf-8");
  } catch {
    return err(`review-brief: cannot read ${docName} in the workflow dir`);
  }
  const round = countReviewerOutputsRounds(content);
  if (round === 0)
    return err(
      `review-brief: ${docName} has no review round yet; run \`workflow-cli round ${docName}\` first`,
    );
  const paths = resolveWorkflowPaths(wfDir);
  const documentType = getWorkflowDocumentType(docPath) ?? "plan";
  try {
    return ok(
      `${buildReviewBrief({
        docPath,
        round,
        reviewer: bareSlug(reviewer),
        documentType,
        researchPath: existsSync(paths.research) ? paths.research : null,
        specPath: existsSync(paths.spec) ? paths.spec : null,
      })}\n`,
      resolvedDir.warning,
    );
  } catch (error) {
    return err(
      error instanceof Error ? error.message : "review-brief: cannot build",
    );
  }
}

function cmdReviewRequest(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  const via = flags.via ?? "codex";
  if (via !== "codex" && via !== "casm") {
    return err("review-request --via must be codex or casm");
  }
  const doc = positional[0];
  const reviewer = flags.reviewer;
  if (!doc || bareDocumentNameError(doc))
    return err("review-request requires a bare document name");
  if (!reviewer || !isRecordedAgentSlug(reviewer))
    return err("review-request requires --reviewer <known reviewer slug>");
  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, warning } = resolvedDir;

  if (via === "casm") {
    try {
      const docPath = resolve(wfDir, doc);
      const round = countReviewerOutputsRounds(readFileSync(docPath, "utf8"));
      const baseline = readRoundBaselineTime(wfDir, round, doc);
      if (baseline === null)
        return err("review-request requires a recorded round baseline");
      const sealNonce = flags["seal-nonce"];
      const promptSha256 = flags["prompt-sha256"];
      if (sealNonce !== undefined || promptSha256 !== undefined) {
        if (!sealNonce || !promptSha256) {
          return err(
            "review-request --via casm --seal-nonce requires both --seal-nonce and --prompt-sha256",
          );
        }
        const requestsPath = resolve(wfDir, CASM_REQUESTS);
        withOwnedStateLock(wfDir, ".casm-state.lock", () => {
          const requests = parseCasmRequests(readOwnedState(requestsPath));
          const sealed = sealCasmRequest(requests, {
            wfDir,
            session: deps.sessionId,
            doc: docPath,
            round,
            reviewer,
            nonce: sealNonce,
            promptSha256,
          });
          if (!sealed.alreadySealed) {
            writeOwnedStateAtomic(
              requestsPath,
              `${sealed.requests.map((row) => JSON.stringify(row)).join("\n")}\n`,
            );
          }
        });
        return ok(
          `${JSON.stringify({
            via: "casm",
            nonce: sealNonce,
            prompt_sha256: promptSha256,
            sealed: true,
          })}\n`,
          warning,
        );
      }

      const nonce = randomBytes(16).toString("hex");
      const messagePrefix = casmReviewHeader({
        doc: docPath,
        round,
        reviewer,
        nonce,
      });
      if (Buffer.byteLength(messagePrefix, "utf8") > CASM_HEADER_MAX_BYTES) {
        return err(
          `casm review message_prefix exceeds ${CASM_HEADER_MAX_BYTES} UTF-8 bytes`,
        );
      }
      const entry: CasmReviewRequest = {
        wfDir,
        session: deps.sessionId,
        doc: docPath,
        round,
        reviewer,
        baseline,
        nonce,
        at: deps.now.toISOString(),
      };
      const requestsPath = resolve(wfDir, CASM_REQUESTS);
      withOwnedStateLock(wfDir, ".casm-state.lock", () => {
        const existing = parseCasmRequests(readOwnedState(requestsPath));
        existing.push(entry);
        writeOwnedStateAtomic(
          requestsPath,
          `${existing.map((row) => JSON.stringify(row)).join("\n")}\n`,
        );
      });
      return ok(
        `${JSON.stringify({
          via: "casm",
          nonce,
          message_prefix: messagePrefix,
          instruction:
            "Use this exact message_prefix as line 1 of the casm --read-only --board none prompt, optionally seal with --seal-nonce and --prompt-sha256, then run workflow-cli sync <doc>.",
        })}\n`,
        warning,
      );
    } catch (error) {
      return err(`casm review request failed: ${String(error)}`);
    }
  }

  if (!deps.codexSession)
    return err("review-request requires a verified Codex session");
  try {
    const docPath = resolve(wfDir, doc);
    const round = countReviewerOutputsRounds(readFileSync(docPath, "utf8"));
    const baseline = readRoundBaselineTime(wfDir, round, doc);
    if (baseline === null)
      return err("review-request requires a recorded round baseline");
    const target = flags.target;
    if (
      target !== undefined &&
      (!/^(?:\/root\/)?[a-z0-9_-]+$/.test(target) ||
        !basename(target).replaceAll("_", "-").endsWith(reviewer))
    ) {
      return err(
        "--target must name an existing reviewer agent with the matching reviewer suffix",
      );
    }
    const nonce = randomBytes(16).toString("hex");
    const taskName =
      target === undefined
        ? `wf_${nonce}_${reviewer.replaceAll("-", "_")}`
        : basename(target);
    const request: CodexReviewRequest = {
      session: deps.sessionId,
      doc: docPath,
      round,
      reviewer,
      baseline,
      at: deps.now.toISOString(),
      nonce,
      taskName,
      ...(target === undefined ? {} : { target }),
    };
    const requests = [...readCodexRequests(wfDir), request];
    writeOwnedState(
      resolve(wfDir, CODEX_REQUESTS),
      `${requests.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    return ok(
      `${JSON.stringify({
        task_name: taskName,
        ...(target === undefined ? {} : { target }),
        message_prefix: `workflow-review: ${JSON.stringify({ doc: docPath, round, reviewer })}`,
        instruction:
          target === undefined
            ? "Use this exact task_name with collaboration.spawn_agent; complete the independent review, then sync."
            : "Use this exact target with collaboration.followup_task; complete the independent review, then sync.",
      })}\n`,
      warning,
    );
  } catch (error) {
    return err(`Codex review request failed: ${String(error)}`);
  }
}

function readCodexApprovalRequest(wfDir: string): CodexApprovalRequest | null {
  const text = readOwnedState(resolve(wfDir, CODEX_APPROVAL_REQUEST));
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null)
    throw new Error("invalid Codex approval request");
  const row = value as Record<string, unknown>;
  if (
    row.v !== 1 ||
    typeof row.session !== "string" ||
    typeof row.at !== "string" ||
    !Number.isFinite(Date.parse(row.at)) ||
    !Array.isArray(row.docs) ||
    row.docs.length < 1
  ) {
    throw new Error("invalid Codex approval request");
  }
  const docs = row.docs.map((item: unknown) => {
    if (typeof item !== "object" || item === null)
      throw new Error("invalid Codex approval document");
    const doc = item as Record<string, unknown>;
    if (
      typeof doc.name !== "string" ||
      bareDocumentNameError(doc.name) !== null ||
      typeof doc.hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(doc.hash)
    ) {
      throw new Error("invalid Codex approval document");
    }
    return { name: doc.name, hash: doc.hash };
  });
  if (
    row.consumed !== undefined &&
    (!Array.isArray(row.consumed) ||
      row.consumed.some((item: unknown) => typeof item !== "string"))
  ) {
    throw new Error("invalid Codex approval consumption record");
  }
  return {
    v: 1,
    session: row.session,
    at: row.at,
    docs,
    consumed: (row.consumed ?? []) as string[],
  };
}

function cmdSync(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  const doc = positional[0];
  if (!doc) return err("sync requires a document name");
  const nameError = bareDocumentNameError(doc);
  if (nameError) return err(nameError);
  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, warning } = resolvedDir;
  try {
    const docPath = resolve(wfDir, doc);
    const round = countReviewerOutputsRounds(readFileSync(docPath, "utf8"));
    const baseline = readRoundBaselineTime(wfDir, round, doc);
    if (baseline === null)
      return err(
        "sync requires a recorded round baseline; run workflow-cli round first",
      );
    const notes: string[] = [];
    if (deps.codexSession) {
      const runs = collectCodexReviewRuns({
        session: deps.codexSession,
        doc: docPath,
        round,
        baseline,
        requests: readCodexRequests(wfDir),
      });
      const existing = readCodexRuns(wfDir);
      const identity = (row: CodexRunRow) =>
        JSON.stringify([row.session, row.doc, row.round, row.callId]);
      const seen = new Set(existing.map(identity));
      for (const run of runs) {
        if (!seen.has(identity(run))) {
          // Keep metadata only. Review text stays in the harness transcript.
          existing.push({
            session: run.session,
            doc: run.doc,
            round: run.round,
            reviewer: run.reviewer,
            at: run.at,
            callId: run.callId,
          });
          seen.add(identity(run));
        }
      }
      writeOwnedState(
        resolve(wfDir, CODEX_RUNS),
        existing.map((row) => JSON.stringify(row)).join("\n") +
          (existing.length ? "\n" : ""),
      );
      notes.push(
        `verified Codex reviewer runs: ${runs.length} for ${doc} round ${round}`,
      );
      const request = readCodexApprovalRequest(wfDir);
      if (request !== null) {
        if (request.session !== deps.sessionId)
          return err(
            "approval request belongs to another Codex session; ask-approval again",
          );
        const approval = findCodexApproval({
          session: deps.codexSession,
          after: request.at,
          docs: request.docs.map((item) => item.name),
        });
        if (approval !== null) {
          const consumptionKey = (name: string) =>
            JSON.stringify([approval.eventId, name]);
          const targets = request.docs.filter(
            (item) =>
              approval.docs.includes(item.name) &&
              !request.consumed.includes(consumptionKey(item.name)),
          );
          if (targets.length === 0)
            notes.push(
              "user approval already consumed; a revocation remains in effect",
            );
          const ready = targets.map((item) => ({
            ...item,
            readiness: evaluateApprovalReadiness(wfDir, item.name),
          }));
          if (
            ready.some(
              (item) =>
                item.readiness.hash !== item.hash ||
                (!item.readiness.ready && !item.readiness.alreadyApproved),
            )
          ) {
            return err(
              "approval rejected: document changed or is not ready; review and ask-approval again",
            );
          }
          for (const item of ready) {
            // Consume first: a crash must require a fresh approval, never replay a revoked one.
            request.consumed.push(consumptionKey(item.name));
            writeOwnedState(
              resolve(wfDir, CODEX_APPROVAL_REQUEST),
              `${JSON.stringify(request)}\n`,
            );
            if (item.readiness.alreadyApproved) {
              notes.push(`already approved: ${item.name}`);
              continue;
            }
            const result = recordOne(
              wfDir,
              item.name,
              item.hash,
              deps.sessionId,
              approval.at,
              "utterance",
            );
            if (result.state !== "recorded")
              return err(
                `approval could not be recorded: ${item.name} (${result.detail})`,
              );
            notes.push(`approved: ${item.name} hash=${item.hash}`);
          }
        } else notes.push("no matching user approval after the request");
      }
    }

    let imported: number | null;
    try {
      imported = importCasmRuns(wfDir, docPath, round, deps);
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
    if (imported !== null || !deps.codexSession) {
      notes.push(
        `verified casm reviewer runs: ${imported ?? 0} for ${doc} round ${round}`,
      );
    }

    const implNotes = readImplNotes(wfDir);
    if (implNotes.notice !== null) notes.push(implNotes.notice);
    return ok(`${notes.join("\n")}\n`, warning);
  } catch (error) {
    return err(`sync failed: ${String(error)}`);
  }
}

// ---------------------------------------------------------------------------
function scopedCasmRequests(
  wfDir: string,
  docPath: string,
  round: number,
  sessionId: string,
): CasmReviewRequest[] {
  return parseCasmRequests(
    readOwnedState(resolve(wfDir, CASM_REQUESTS)),
  ).filter(
    (req) =>
      safeRealpath(req.doc) === safeRealpath(docPath) &&
      req.round === round &&
      (req.session === sessionId || req.session === ""),
  );
}

function importCasmRuns(
  wfDir: string,
  docPath: string,
  round: number,
  deps: RunWorkflowCliDeps,
): number | null {
  const requests = scopedCasmRequests(wfDir, docPath, round, deps.sessionId);
  if (requests.length === 0) return null;
  if (!deps.readCasmSessions)
    throw new Error("casm session reader is not configured");
  const runs = collectCasmReviewRuns({
    probe: deps.readCasmSessions(),
    requests,
    doc: docPath,
    round,
    sessionId: deps.sessionId,
    projectRootReal: safeRealpath(deps.cwd),
    normalizePath: safeRealpath,
  });
  const path = resolve(wfDir, CASM_RUNS);
  withOwnedStateLock(wfDir, ".casm-state.lock", () => {
    const existing = parseCasmRuns(readOwnedState(path));
    const identity = (row: CasmRunRow) =>
      JSON.stringify([safeRealpath(row.doc), row.round, row.casmId]);
    const seen = new Set(existing.map(identity));
    let changed = false;
    for (const run of runs) {
      const key = identity(run);
      if (!seen.has(key)) {
        existing.push(run);
        seen.add(key);
        changed = true;
      }
    }
    if (changed || !existsSync(path))
      writeOwnedStateAtomic(
        path,
        existing.map((row) => JSON.stringify(row)).join("\n") +
          (existing.length ? "\n" : ""),
      );
  });
  return runs.length;
}

// triage
// ---------------------------------------------------------------------------

function cmdTriage(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  const docName = positional[0];
  const adopted = flags["adopted"];
  const excluded = flags["excluded"];
  const plan = flags["plan"];
  const impl = flags["impl"];
  if (!docName) {
    return err("triage requires a document name");
  }
  const triageNameError = bareDocumentNameError(docName);
  if (triageNameError) return err(triageNameError);
  if (
    [adopted, excluded, plan, impl].some(
      (value) =>
        value === undefined ||
        !/^\d+$/.test(value) ||
        !Number.isSafeInteger(Number(value)),
    )
  ) {
    return err(
      "triage requires --adopted N --excluded M --plan P --impl I: all four must be non-negative safe integers",
    );
  }
  if (Number(plan) + Number(impl) !== Number(adopted)) {
    return err("triage requires plan + impl = adopted (P + I = N)");
  }

  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, source, warning } = resolvedDir;
  const docPath = resolve(wfDir, docName);
  if (!existsSync(docPath)) {
    return err(`document not found: ${docPath}`);
  }

  const oldContent = readFileSync(docPath, "utf-8");
  const currentRound = countReviewerOutputsRounds(oldContent);
  if (currentRound === 0)
    return err(`no Reviewer Outputs; run workflow-cli round ${docName} first`);
  if (hasPendingVerdict(oldContent)) {
    return err(
      "今の round に空の - verdict: 行がある。reviewer の結果を書いてから triage する。失敗した reviewer は - verdict: failed (<理由>) と書く。",
    );
  }
  if (Number(impl) > 0) {
    const heading = `${docName} Round ${currentRound}`;
    const notes = readImplNotes(wfDir);
    if (countPendingImplNotes(notes.content, heading) < Number(impl)) {
      return err(
        `${notes.notice === null ? "" : `${notes.notice}\n`}${resolve(wfDir, "impl-notes.md")} needs at least ${impl} pending lines under ## ${heading}\nexample: - [ ] reviewer: 指摘。仮の決定: 対応。確かめ方: テスト。`,
      );
    }
  }
  const marker = `<!-- intent-triage: adopted=${Number(adopted)}; excluded=${Number(excluded)}; plan=${Number(plan)}; impl=${Number(impl)}; round=${currentRound}; at=${deps.now.toISOString()} -->`;
  const newContent = `${oldContent.trimEnd()}\n${marker}\n`;

  if (wouldTouchApprovalStatus(oldContent, newContent)) {
    return err(
      "refusing: this change would touch the Approval Status line (approval is human-only)",
    );
  }

  writeFileSync(docPath, newContent);
  return ok(
    `appended intent-triage marker to ${docName}\nnext: workflow-cli stamp ${docName} --verdict pass --reviewers a+b\n${provenanceLines(wfDir, source, docPath)}`,
    warning,
  );
}

// ---------------------------------------------------------------------------
// ask-approval
// ---------------------------------------------------------------------------

/**
 * Print the AskUserQuestion input for the documents waiting for approval.
 * Hashes are read here, at question time; the PostToolUse recorder rebuilds
 * the question from the current files and rejects a response that differs, so
 * a document edited after this call is never recorded at the old hash.
 */
function evidenceDetails(wfDir: string, doc: string, hash: string): string[] {
  const records = readEvidence(wfDir).filter(
    (r) => r.doc === doc && r.hash === hash,
  );
  const basis = evidenceBasis(wfDir, doc, hash);
  if (!basis) return [];
  const lines = [`test evidence: ${doc}`];
  if (basis.kind === "none") {
    lines.push(`NO TEST: ${sanitizeEvidenceText(basis.data.reason)}`);
  } else {
    const command = sanitizeEvidenceText(basis.data.argv.join(" "));
    const chars = Array.from(command);
    lines.push(
      `command: ${chars.slice(0, 1000).join("")}${chars.length > 1000 ? `… (${chars.length - 1000} characters omitted)` : ""}`,
      `exit: ${basis.exit}`,
      "output tail:",
    );
    lines.push(
      ...basis.data.tail
        .split("\n")
        .map((line) => `| ${sanitizeEvidenceText(line)}`),
    );
  }
  const index = records.findLastIndex(
    (r) => JSON.stringify(r) === JSON.stringify(basis),
  );
  if (records.slice(index + 1).some((r) => r.kind === "run" && r.exit === 0))
    lines.push("a newer passing test record exists");
  return lines;
}

function cmdAskApproval(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const resolvedDir = resolveTargetWfDir(parseArgs(args).flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, warning } = resolvedDir;
  // The listing and the readiness read are separate disk reads; drop anything
  // that changed in between rather than ask about it.
  const ready = listApprovalCandidates(wfDir, deps.cwd).flatMap((name) => {
    const readiness = evaluateApprovalReadiness(wfDir, name);
    return readiness.ready && !readiness.alreadyApproved
      ? [{ name, hash: readiness.hash, title: readiness.title }]
      : [];
  });
  if (ready.length === 0) {
    return err("no documents are waiting for approval");
  }
  const asked = withEvidence(wfDir, ready.slice(0, MAX_DOCS_PER_QUESTION));
  if (deps.codexSession) {
    try {
      const request: CodexApprovalRequest = {
        v: 1,
        session: deps.sessionId,
        at: deps.now.toISOString(),
        docs: asked.map(({ name, hash }) => ({ name, hash })),
        consumed: [],
      };
      writeOwnedState(
        resolve(wfDir, CODEX_APPROVAL_REQUEST),
        `${JSON.stringify(request)}\n`,
      );
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({
          harness: "codex",
          documents: asked,
          instruction:
            "Show these documents and hashes to the user. Present this formal approval in chat, not request_user_input; use request_user_input only for requirements, preferences or how to proceed. Ask them to reply with the exact text approve <document-name...>. After their reply, run workflow-cli sync <doc> and workflow-cli status. Approval is not recorded until sync verifies the user message.",
        })}\n`,
        stderr: `${[
          ...asked.flatMap(({ name }) => {
            const line = extensionCountLine(wfDir, name);
            return line ? [line] : [];
          }),
          ...asked.flatMap(({ name, hash }) =>
            evidenceDetails(wfDir, name, hash),
          ),
          ...APPROVAL_SUMMARY_RULE_LINES,
          ...(warning ? [warning] : []),
        ].join("\n")}\n`,
      };
    } catch (error) {
      return err(`could not save Codex approval request: ${String(error)}`);
    }
  }
  if (
    deps.antigravitySession ||
    (!deps.sessionId && deps.wfDirSource === "none")
  ) {
    const offer = asked.some(({ name }) => name === "spec.md")
      ? resolveDelegationOffer(wfDir, deps.cwd)
      : null;
    const docNames = asked.map(({ name }) => name);
    const chatReplies = [`approve ${docNames.join(" ")}`];
    if (offer !== null) {
      chatReplies.push(`approve ${docNames.join(" ")} --delegate`);
    }
    const hashPin =
      asked.length === 1 && asked[0] !== undefined
        ? ` --hash ${asked[0].hash.slice(0, 12)}`
        : "";
    const terminalCommand = `workflow-approve ${docNames.join(" ")} --wf-dir ${wfDir}${hashPin}`;
    const rest = ready.length - asked.length;
    const notes: string[] = [];
    if (rest > 0) {
      notes.push(
        `残り ${rest} 件は記録の後にもう一度呼ぶと出る (the remaining ${rest} document(s) appear when this is called again after recording).`,
      );
    }
    for (const { name, hash } of asked) {
      const countLine = extensionCountLine(wfDir, name);
      if (countLine !== null) notes.push(countLine);
      notes.push(...evidenceDetails(wfDir, name, hash));
    }
    if (warning) notes.push(warning);
    notes.push(...APPROVAL_SUMMARY_RULE_LINES);
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        harness: deps.antigravitySession ? "antigravity" : "terminal",
        wfDir,
        documents: asked,
        delegation: offer === null ? null : { available: true, scope: offer },
        chat_replies: chatReplies,
        terminal_command: terminalCommand,
        instruction:
          "Show these documents, hashes, and scope (if delegating) to the user. In Antigravity chat (CLI, app, or remote-control), ask the user to reply with one of chat_replies (exact utterance). From a human terminal outside agent/sandbox sessions, the user may run terminal_command (add --delegate for spec.md delegation). Agents must never run workflow-approve or schedule approval prompts.",
      })}\n`,
      stderr: `${notes.join("\n")}\n`,
    };
  }
  const rest = ready.length - asked.length;
  const notes = [
    "After the answer, an [approval-answer-recorder] reply confirms the record; if there is none, nothing was recorded. Check with workflow-cli status.",
  ];
  if (rest > 0) {
    notes.push(
      `残り ${rest} 件は記録の後にもう一度呼ぶと出る (the remaining ${rest} document(s) appear when this is called again after recording).`,
    );
  }
  // stderr only: stdout is the exact question the approval recorder matches.
  for (const { name, hash } of asked) {
    const countLine = extensionCountLine(wfDir, name);
    if (countLine !== null) notes.push(countLine);
    notes.push(...evidenceDetails(wfDir, name, hash));
  }
  const offer = asked.some(({ name }) => name === "spec.md")
    ? resolveDelegationOffer(wfDir, deps.cwd)
    : null;
  if (offer !== null) {
    notes.push(
      "2 問目は委任の選択。1 問目で spec.md を選んだときだけ、その答えが記録される。2 問とも出力のまま AskUserQuestion に渡す。",
      // The recorder rebuilds the question from its own project root; a
      // mismatch shows up as a "malformed" reply, and this is where to look.
      `project root: ${deps.cwd}`,
    );
  }
  if (warning) notes.push(warning);
  // Last on purpose: the model reads the end of stderr right before it writes
  // the summary. Fixed text, so nothing from a document can reach it.
  notes.push(...APPROVAL_SUMMARY_RULE_LINES);
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ questions: buildApprovalQuestions(asked, describeApprovalWorkflow(wfDir), offer ?? undefined) })}\n`,
    stderr: `${notes.join("\n")}\n`,
  };
}

// ---------------------------------------------------------------------------
// reset
// ---------------------------------------------------------------------------

/** Documents first, so a failure part-way leaves ledgers without documents (the unapproved side), not the reverse. */
const RESET_DOCUMENT_ORDER = ["plan.md", "spec.md"];
const RESET_TRAILING_DOCUMENTS = ["research.md", "workflow-state.json"];
const RESET_PLAN_NUMBERED_REGEX = /^plan-([0-9]+)\.md$/;

interface ResetEntry {
  name: string;
  kind: "f" | "d" | "l";
}

function orderResetEntries(entries: ResetEntry[]): ResetEntry[] {
  const rank = (name: string): number => {
    const fixed = RESET_DOCUMENT_ORDER.indexOf(name);
    if (fixed !== -1) return fixed;
    if (RESET_PLAN_NUMBERED_REGEX.test(name))
      return RESET_DOCUMENT_ORDER.length;
    const trailing = RESET_TRAILING_DOCUMENTS.indexOf(name);
    if (trailing !== -1) return RESET_DOCUMENT_ORDER.length + 1 + trailing;
    return Number.MAX_SAFE_INTEGER;
  };
  const planNumber = (name: string): number =>
    Number(RESET_PLAN_NUMBERED_REGEX.exec(name)?.[1] ?? 0);
  return [...entries].sort((a, b) => {
    const byRank = rank(a.name) - rank(b.name);
    if (byRank !== 0) return byRank;
    if (RESET_PLAN_NUMBERED_REGEX.test(a.name)) {
      return planNumber(a.name) - planNumber(b.name);
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** Regular files and symlinks under `dir`, counted with lstat so a symlink is one item and never followed. */
function countFollowupItems(dir: string): number {
  let count = 0;
  for (const name of readdirSync(dir)) {
    const path = resolve(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      count += countFollowupItems(path);
    } else {
      count += 1;
    }
  }
  return count;
}

/**
 * Move everything directly under the session's workflow dir into
 * `archive/<UTC timestamp>/` so the next Document Workflow starts blank. Every
 * reader of workflow state (guard, session summary, bash tripwire, status)
 * looks only at the top level, so a rename is enough to disarm them and keeps
 * the old records for the 7-day GC window. No entry list is kept here, so new
 * ledger files are covered without a change.
 *
 * Without `--confirm` it only reports; `--confirm` takes a token computed from
 * the document set and approval state. The token ties the user's confirmation
 * to what was shown; it is not proof of consent (the formula is public).
 * Hook-written ledgers are left out of it because `workflow-bash-sync` writes
 * some right after the dry-run's own Bash call.
 */
function cmdReset(
  args: string[],
  deps: RunWorkflowCliDeps,
): RunWorkflowCliResult {
  const { positional, flags } = parseArgs(args);
  if (positional.length > 0) {
    return err(
      `unexpected argument: ${sanitizeForDisplay(positional[0] ?? "")}`,
    );
  }
  if ("confirm" in flags && !flags["confirm"]) {
    return err("--confirm needs a value");
  }
  const resolvedDir = resolveTargetWfDir(flags, deps);
  if (resolvedDir.error !== undefined) return err(resolvedDir.error);
  const { wfDir, warning } = resolvedDir;
  if (wfDir !== deps.wfDir) {
    return err(`reset only acts on this session's workflow dir: ${deps.wfDir}`);
  }
  if (dirname(wfDir) !== resolve(deps.cwd, SESSIONS_SUBDIR)) {
    return err("reset only acts on a .tmp/sessions/<id> directory");
  }

  let wfStat;
  try {
    wfStat = lstatSync(wfDir);
  } catch {
    return ok("nothing to reset\n", warning);
  }
  if (!wfStat.isDirectory()) {
    return err(`workflow dir is not a plain directory: ${wfDir}`);
  }

  const archiveRoot = resolve(wfDir, "archive");
  try {
    if (!lstatSync(archiveRoot).isDirectory()) {
      return err(`${archiveRoot} exists and is not a directory`);
    }
  } catch {
    // no archive yet
  }

  const entries: ResetEntry[] = orderResetEntries(
    readdirSync(wfDir)
      .filter((name) => name !== "archive")
      .map((name): ResetEntry => {
        const stat = lstatSync(resolve(wfDir, name));
        return {
          name,
          kind: stat.isSymbolicLink() ? "l" : stat.isDirectory() ? "d" : "f",
        };
      }),
  );

  const followups = entries.find((e) => e.name === "followups");
  if (followups?.kind === "d") {
    const count = countFollowupItems(resolve(wfDir, "followups"));
    if (count > 0) {
      return err(
        `followups/ has ${count} file(s); move them to docs/plans/ first (see record-migration), or move them out by hand if this was a mistaken entry`,
      );
    }
  }
  if (entries.length === 0) {
    return ok("nothing to reset\n", warning);
  }

  const approvalLines = entries
    .filter(
      (e) =>
        e.kind === "f" &&
        (RESET_DOCUMENT_ORDER.includes(e.name) ||
          RESET_PLAN_NUMBERED_REGEX.test(e.name)),
    )
    .map(
      (e) =>
        `${e.name}: ${evaluateApprovalReadiness(wfDir, e.name).alreadyApproved ? "approved" : "not approved"}`,
    );
  const wfPaths = resolveWorkflowPaths(wfDir);
  const phaseLine = `implementation phase: ${
    isImplementationPhase(wfDir, wfPaths, existsSync(wfPaths.spec), deps.cwd)
      ? "yes"
      : "no"
  }`;
  const tokenInput = [
    wfDir,
    ...entries
      .filter((e) => e.name.endsWith(".md") || e.kind === "d")
      .map((e) => `${e.kind} ${e.name}`),
    ...approvalLines,
    phaseLine,
  ].join("\n");
  const token = createHash("sha256")
    .update(tokenInput)
    .digest("hex")
    .slice(0, 12);
  const stamp = deps.now.toISOString().replace(/[-:.]/g, "");
  const archiveDir = resolve(archiveRoot, stamp);
  const names = entries.map((e) => sanitizeForDisplay(e.name));

  const confirm = flags["confirm"];
  if (confirm === undefined) {
    const lines = [
      `would archive to: ${archiveDir}`,
      ...approvalLines,
      phaseLine,
      ...names,
      "archived entries are lost when the session dir is garbage-collected (7 days after its last change)",
      `confirm token: ${token}`,
      `after confirming with the user, run: workflow-cli reset --confirm ${token}`,
    ];
    return ok(`${lines.join("\n")}\n`, warning);
  }
  if (confirm !== token) {
    return err(
      "the workflow dir changed since the dry-run; run workflow-cli reset again",
    );
  }

  try {
    mkdirSync(archiveRoot, { recursive: true });
    mkdirSync(archiveDir);
  } catch (e) {
    return err(
      `cannot create ${archiveDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const rename = deps.renameEntry ?? renameSync;
  const moved: string[] = [];
  for (const entry of entries) {
    try {
      rename(resolve(wfDir, entry.name), resolve(archiveDir, entry.name));
      moved.push(sanitizeForDisplay(entry.name));
    } catch (e) {
      return err(
        `reset stopped part-way. archived to ${archiveDir}: ${moved.join(", ") || "(none)"}\nfailed on ${sanitizeForDisplay(entry.name)}: ${e instanceof Error ? e.message : String(e)}\nthe remaining entries were not moved`,
      );
    }
  }
  const lines = [
    `archived to: ${archiveDir}`,
    ...approvalLines,
    ...moved,
    "kept until the session dir is garbage-collected (7 days after its last change); restore by moving entries back by hand",
  ];
  return ok(`${lines.join("\n")}\n`, warning);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const help = workflowHelpText(argv);
  if (help !== null) {
    process.stdout.write(help);
  } else {
    const resolved = resolveCliDeps(argv, new Date());
    if ("error" in resolved) {
      process.stderr.write(`workflow-cli: ${resolved.error}\n`);
      process.exitCode = 1;
    } else {
      if (resolved.warning) {
        process.stderr.write(`workflow-cli: ${resolved.warning}\n`);
      }
      const result = runWorkflowCli(argv, resolved.deps);
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      // Not process.exit(): see docs/decisions/0002 (no-process-exit under hooks/).
      process.exitCode = result.exitCode;
    }
  }
}
