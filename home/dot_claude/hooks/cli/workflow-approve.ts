#!/usr/bin/env -S bun run --silent

/**
 * `workflow-approve`: standalone human terminal approval command (`via=terminal`).
 *
 * Kept as a separate binary from `workflow-cli` because Claude Code's
 * permissions allow `Bash(workflow-cli *)` (ADR-0099 / DW-13). Refuses `CASM_SELF`,
 * AI environment variables, sandbox PID 1, and agent ancestor processes, then
 * prompts directly on `/dev/tty` with a 4-hex hash confirmation and TOCTOU
 * re-verification before recording `via: "terminal"` in `approvals.log`.
 */

import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { basename, resolve } from "node:path";
import { expandTilde } from "../lib/path-utils.ts";
import { sanitizeForDisplay } from "../lib/sanitize-display.ts";
import {
  WORKFLOW_DOC_NAME,
  describeApprovalWorkflow,
  withEvidence,
} from "../lib/workflow-approval.ts";
import {
  describeRecordResult,
  recordOne,
} from "../lib/workflow-approval-record.ts";
import { isStrictlyUnderProjectSubdir } from "../lib/workflow-fs.ts";
import {
  evaluateApprovalReadiness,
  listApprovalCandidates,
  resolveDelegationOffer,
} from "../lib/workflow-gate.ts";
import { readImplNotes } from "../lib/workflow-impl-notes.ts";
import { SESSIONS_ROOT } from "../lib/workflow-paths.ts";

export const APPROVAL_BLOCKED_AI_ENV_VARS = [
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

export const SANDBOX_PID1_NAMES = new Set(["exe", "bwrap", "sandbox"]);
export const AGENT_ANCESTOR_NAMES = new Set([
  "agy",
  "antigravity",
  "claude",
  "codex",
  "casm",
  "opencode",
]);

export type ProcessInspectionResult =
  | { ok: true }
  | {
      ok: false;
      reason: "sandbox-pid1" | "agent-ancestor" | "process-inspect-failed";
      detail: string;
    };

export interface ProcEntry {
  comm: string;
  ppid: number;
}

export type ReadProcEntry = (pid: number) => ProcEntry | null;

export function readLinuxProcEntry(pid: number): ProcEntry | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const open = stat.indexOf("(");
    const close = stat.lastIndexOf(")");
    if (open === -1 || close <= open) return null;
    const comm = stat
      .slice(open + 1, close)
      .trim()
      .toLowerCase();
    const rest = stat
      .slice(close + 1)
      .trimStart()
      .split(/\s+/);
    const ppid = Number.parseInt(rest[1] ?? "", 10);
    if (!comm || !Number.isSafeInteger(ppid) || ppid < 0) return null;
    return { comm, ppid };
  } catch {
    return null;
  }
}

export function readDarwinProcEntry(pid: number): ProcEntry | null {
  try {
    const out = execFileSync(
      "/bin/ps",
      ["-o", "ppid=,comm=", "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (!out) return null;
    const match = /^\s*(\d+)\s+(.+)$/.exec(out);
    if (!match) return null;
    const ppid = Number.parseInt(match[1] ?? "", 10);
    const comm = basename((match[2] ?? "").trim()).toLowerCase();
    if (!comm || !Number.isSafeInteger(ppid) || ppid < 0) return null;
    return { comm, ppid };
  } catch {
    return null;
  }
}

function isAgentComm(comm: string): boolean {
  const base = basename(comm).toLowerCase();
  return AGENT_ANCESTOR_NAMES.has(base) || base.startsWith("antigravity");
}

function isSandboxPid1Comm(comm: string): boolean {
  return SANDBOX_PID1_NAMES.has(basename(comm).toLowerCase());
}

export function inspectCallerProcess(options?: {
  pid?: number;
  readProc?: ReadProcEntry;
  platform?: NodeJS.Platform;
}): ProcessInspectionResult {
  const platform = options?.platform ?? process.platform;
  const readProc =
    options?.readProc ??
    (platform === "darwin" ? readDarwinProcEntry : readLinuxProcEntry);
  let pid = options?.pid ?? process.pid;
  const visited = new Set<number>();
  let visitedPid1 = false;

  for (let hop = 0; hop < 64 && pid > 0; hop++) {
    if (visited.has(pid)) {
      return {
        ok: false,
        reason: "process-inspect-failed",
        detail: "process cycle",
      };
    }
    visited.add(pid);
    const entry = readProc(pid);
    if (entry === null) {
      return {
        ok: false,
        reason: "process-inspect-failed",
        detail: `unreadable pid ${pid}`,
      };
    }
    if (pid === 1) {
      visitedPid1 = true;
      if (isSandboxPid1Comm(entry.comm)) {
        return { ok: false, reason: "sandbox-pid1", detail: entry.comm };
      }
    }
    if (isAgentComm(entry.comm)) {
      return { ok: false, reason: "agent-ancestor", detail: entry.comm };
    }
    if (entry.ppid === 0 || entry.ppid === pid) break;
    pid = entry.ppid;
  }

  // On Linux PID namespaces where an ancestor stopped at ppid=0 before PID 1,
  // still inspect PID 1 directly so container/sandbox init cannot hide.
  if (!visitedPid1 && platform === "linux") {
    const pid1 = readProc(1);
    if (pid1 === null) {
      return {
        ok: false,
        reason: "process-inspect-failed",
        detail: "unreadable pid 1",
      };
    }
    if (isSandboxPid1Comm(pid1.comm)) {
      return { ok: false, reason: "sandbox-pid1", detail: pid1.comm };
    }
    if (isAgentComm(pid1.comm)) {
      return { ok: false, reason: "agent-ancestor", detail: pid1.comm };
    }
  }

  return { ok: true };
}

export interface TtyConfirmResult {
  confirmed: boolean;
  error?: string;
}

export function confirmOnDevTty(
  summaryText: string,
  expectedToken: string,
): TtyConfirmResult {
  let fd: number;
  try {
    fd = openSync("/dev/tty", fsConstants.O_RDWR | fsConstants.O_NOCTTY);
  } catch (error) {
    return {
      confirmed: false,
      error: `cannot open /dev/tty: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const prompt = `${summaryText}\nType "${expectedToken}" to approve (Enter to cancel): `;
    writeSync(fd, prompt);
    const chunks: Buffer[] = [];
    const byte = Buffer.alloc(1);
    let total = 0;
    while (total < 256) {
      const read = readSync(fd, byte, 0, 1, null);
      if (read <= 0) break;
      const ch = byte[0];
      if (ch === undefined || ch === 10 || ch === 13) break;
      chunks.push(Buffer.from([ch]));
      total += 1;
    }
    const answer = Buffer.concat(chunks).toString("utf8").trim();
    return { confirmed: answer === expectedToken };
  } catch (error) {
    return {
      confirmed: false,
      error: `tty confirmation failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    closeSync(fd);
  }
}

export interface WorkflowApproveDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  now: Date;
  isTty: boolean;
  inspectCallerProcess: () => ProcessInspectionResult;
  confirmOnTty: (
    summaryText: string,
    expectedToken: string,
  ) => TtyConfirmResult;
}

export interface WorkflowApproveResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const USAGE = `usage: workflow-approve [doc...] --wf-dir <dir> [--delegate] [--hash <12+hex>]

Human-only terminal approval for Document Workflow documents (records via=terminal).
Refuses agent environments (CASM_SELF, Antigravity, Claude, Codex, OpenCode),
sandbox PID 1, agent ancestors, and non-TTY sessions. No --yes/--force flags exist.

flags:
  --wf-dir <dir>        workflow dir under .tmp/sessions/ (or DOCUMENT_WORKFLOW_DIR)
  --delegate            approve spec.md with plans-in-scope delegation
  --hash <12+hex>       require single target document hash prefix match
  -h, --help            print this help and exit 0
`;

function err(message: string): WorkflowApproveResult {
  return { exitCode: 1, stdout: "", stderr: `${message}\n` };
}

function ok(stdout: string): WorkflowApproveResult {
  return { exitCode: 0, stdout, stderr: "" };
}

interface ParsedApproveArgs {
  help: boolean;
  docs: string[];
  wfDir?: string;
  delegate: boolean;
  hash?: string;
  error?: string;
}

function parseApproveArgs(argv: readonly string[]): ParsedApproveArgs {
  const docs: string[] = [];
  let wfDir: string | undefined;
  let delegate = false;
  let hash: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }
    if (token === "--delegate") {
      delegate = true;
      continue;
    }
    if (token === "--wf-dir") {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        return { help: false, docs, delegate, error: "--wf-dir needs a value" };
      }
      wfDir = val;
      i += 1;
      continue;
    }
    if (token === "--hash") {
      const val = argv[i + 1];
      if (!val || !/^[0-9a-f]{12,64}$/.test(val)) {
        return {
          help: false,
          docs,
          delegate,
          error: "--hash requires 12-64 lowercase hex characters",
        };
      }
      hash = val;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return {
        help: false,
        docs,
        delegate,
        error: `unknown or disallowed flag: ${sanitizeForDisplay(token)}`,
      };
    }
    if (!WORKFLOW_DOC_NAME.test(token)) {
      return {
        help: false,
        docs,
        delegate,
        error: `invalid document name "${sanitizeForDisplay(token)}": expected spec.md, plan.md, or plan-N.md`,
      };
    }
    if (!docs.includes(token)) {
      docs.push(token);
    }
  }

  return {
    help,
    docs,
    ...(wfDir !== undefined ? { wfDir } : {}),
    delegate,
    ...(hash !== undefined ? { hash } : {}),
  };
}

export function runWorkflowApprove(
  argv: readonly string[],
  overrides: Partial<WorkflowApproveDeps> = {},
): WorkflowApproveResult {
  const parsed = parseApproveArgs(argv);
  if (parsed.help) return ok(USAGE);
  if (parsed.error !== undefined) return err(parsed.error);

  const deps: WorkflowApproveDeps = {
    cwd: process.cwd(),
    env: process.env,
    now: new Date(),
    isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    inspectCallerProcess: () => inspectCallerProcess(),
    confirmOnTty: confirmOnDevTty,
    ...overrides,
  };

  if ((deps.env.CASM_SELF ?? "").trim() !== "") {
    return err(
      "refused: workflow-approve cannot run inside a casm worker (CASM_SELF is set)",
    );
  }
  const activeAiVars = APPROVAL_BLOCKED_AI_ENV_VARS.filter(
    (key) => (deps.env[key] ?? "").trim() !== "",
  );
  if (activeAiVars.length > 0) {
    return err(
      `refused: agent environment detected (${activeAiVars.join(", ")}); workflow-approve is for a human terminal only`,
    );
  }

  const proc = deps.inspectCallerProcess();
  if (!proc.ok) {
    return err(
      `refused: ${proc.reason} (${sanitizeForDisplay(proc.detail)}); workflow-approve must be run from a human terminal outside agent/sandbox processes`,
    );
  }

  if (!deps.isTty) {
    return err(
      "refused: interactive TTY is required (stdin and stdout must be terminals)",
    );
  }

  const rawWfDir = parsed.wfDir ?? deps.env.DOCUMENT_WORKFLOW_DIR?.trim();
  if (!rawWfDir) {
    return err("--wf-dir <dir> is required (or set DOCUMENT_WORKFLOW_DIR)");
  }
  const wfDir = resolve(deps.cwd, expandTilde(rawWfDir));
  if (!isStrictlyUnderProjectSubdir(deps.cwd, SESSIONS_ROOT, wfDir)) {
    return err(
      `--wf-dir "${sanitizeForDisplay(rawWfDir)}" is not a strict descendant of ${SESSIONS_ROOT}`,
    );
  }
  if (!existsSync(wfDir) || !lstatSync(wfDir).isDirectory()) {
    return err(`workflow dir not found: ${sanitizeForDisplay(wfDir)}`);
  }

  let targets = parsed.docs;
  if (targets.length === 0) {
    const candidates = listApprovalCandidates(wfDir, deps.cwd);
    if (candidates.length === 0) {
      return err("no documents are waiting for approval");
    }
    if (candidates.length > 1) {
      return err(
        `multiple documents are waiting for approval (${candidates.join(", ")}); name the document(s) explicitly`,
      );
    }
    targets = candidates;
  }

  if (parsed.hash !== undefined && targets.length !== 1) {
    return err("--hash can only be used when approving a single document");
  }

  const preReadiness = targets.map((doc) => ({
    doc,
    readiness: evaluateApprovalReadiness(wfDir, doc),
  }));
  const notReady = preReadiness
    .filter(({ readiness }) => !readiness.ready)
    .map(({ doc }) => doc);
  if (notReady.length > 0) {
    return err(
      `${notReady.join(", ")} not ready for approval (check Plan Status, Review Status, marker, or parent-spec-hash with workflow-cli status)`,
    );
  }

  if (parsed.hash !== undefined) {
    const single = preReadiness[0];
    if (
      single === undefined ||
      !single.readiness.hash.startsWith(parsed.hash)
    ) {
      return err(
        `hash mismatch for ${single?.doc ?? "document"}: current=${single?.readiness.hash.slice(0, 12) ?? "none"} expected=${parsed.hash}`,
      );
    }
  }

  let offer: ReturnType<typeof resolveDelegationOffer> = null;
  if (parsed.delegate) {
    if (!targets.includes("spec.md")) {
      return err("--delegate requires spec.md in the approved documents");
    }
    offer = resolveDelegationOffer(wfDir, deps.cwd);
    if (offer === null) {
      return err(
        "spec.md has no delegatable ## Scope (missing, invalid, or every entry is protected)",
      );
    }
  }

  const docsWithEvidence = withEvidence(
    wfDir,
    preReadiness.map(({ doc, readiness }) => ({
      name: doc,
      hash: readiness.hash,
      title: readiness.title,
    })),
  );
  const workflowIdentity = describeApprovalWorkflow(wfDir);
  const where = [workflowIdentity.tree, workflowIdentity.id]
    .filter(Boolean)
    .join(" / ");
  const summaryLines = [
    `Document Workflow approval${where ? ` (${where})` : ""}`,
    `wfDir: ${sanitizeForDisplay(wfDir)}`,
    ...docsWithEvidence.map(
      (d) =>
        `  - ${d.name}  hash=${d.hash.slice(0, 12)}${d.title ? ` 「${d.title}」` : ""}${d.evidence ? ` ${d.evidence}` : ""}`,
    ),
  ];
  if (offer !== null) {
    summaryLines.push("Delegation: plans-in-scope");
    for (const row of offer) {
      summaryLines.push(
        `  - ${row.entry}${row.protected ? "（委任の対象外）" : ""}`,
      );
    }
  }

  const firstHash = preReadiness[0]?.readiness.hash ?? "";
  const token = firstHash.slice(0, 4);
  if (token.length !== 4) {
    return err("could not compute confirmation token from document hash");
  }

  const confirmation = deps.confirmOnTty(summaryLines.join("\n"), token);
  if (confirmation.error !== undefined) {
    return err(confirmation.error);
  }
  if (!confirmation.confirmed) {
    return err("cancelled: nothing was recorded");
  }

  // Re-verify readiness, hashes, and delegation scope after interactive input
  // so an edit made while the prompt was open cannot be approved silently.
  for (const { doc, readiness: before } of preReadiness) {
    const after = evaluateApprovalReadiness(wfDir, doc);
    if (!after.ready || after.hash !== before.hash) {
      return err(
        `aborted: ${doc} changed or is no longer ready during confirmation; nothing was recorded`,
      );
    }
  }
  if (parsed.delegate) {
    const offerAfter = resolveDelegationOffer(wfDir, deps.cwd);
    if (
      offerAfter === null ||
      JSON.stringify(offerAfter) !== JSON.stringify(offer)
    ) {
      return err(
        "aborted: spec.md delegation scope changed during confirmation; nothing was recorded",
      );
    }
  }

  const at = deps.now.toISOString();
  const sessionTag = `terminal:${basename(wfDir)}`;
  const results = preReadiness.map(({ doc, readiness }) =>
    recordOne(
      wfDir,
      doc,
      readiness.hash,
      sessionTag,
      at,
      "terminal",
      parsed.delegate && doc === "spec.md" ? "plans-in-scope" : undefined,
    ),
  );

  const outLines = results.map((r) => `${describeRecordResult(r)}。`);
  for (const r of results) {
    if (r.state === "recorded") {
      outLines.push(`approval via: ${r.doc} via=terminal`);
    }
  }
  const { notice } = readImplNotes(wfDir);
  if (notice !== null) outLines.push(notice);

  const anyFailed = results.some((r) => r.state !== "recorded");
  return {
    exitCode: anyFailed ? 1 : 0,
    stdout: `${outLines.join("\n")}\n`,
    stderr: "",
  };
}

if (import.meta.main) {
  const result = runWorkflowApprove(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
