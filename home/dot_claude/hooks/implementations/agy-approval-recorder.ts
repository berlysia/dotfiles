#!/usr/bin/env -S bun run --silent

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import {
  AGY_APPROVAL_CONSUMED,
  parseApprovalUtteranceWithDelegate,
  WORKFLOW_DOC_NAME,
} from "../lib/workflow-approval.ts";
import {
  describeRecordResult,
  recordOne,
  type RecordResult,
} from "../lib/workflow-approval-record.ts";
import { resolveWithMissingTail } from "../lib/workflow-fs.ts";
import {
  evaluateApprovalReadiness,
  listApprovalCandidates,
  resolveDelegationOffer,
} from "../lib/workflow-gate.ts";
import { readImplNotes } from "../lib/workflow-impl-notes.ts";
import { claudeProof } from "../lib/workflow-handoff-claude.ts";
import {
  checkHandoff,
  parseHandoff,
  stopped,
  type HandoffRequest,
} from "../lib/workflow-handoff.ts";
import { isValidSessionId } from "../lib/workflow-paths.ts";
import { resolveWorkflowDir } from "../lib/workflow-resolve.ts";

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_STDIN_BYTES = 1024 * 1024;
const STDIN_WATCHDOG_MS = 5000;
const USER_REQUEST_WRAPPER =
  /^<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>(?:\r?\n<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)*$/;

export interface AgyPreInvocationInput {
  conversationId?: unknown;
  workspacePaths?: unknown;
  transcriptPath?: unknown;
  artifactDirectoryPath?: unknown;
  modelName?: unknown;
  lastUserInput?: unknown;
  hookEventName?: unknown;
  cwd?: unknown;
  invocationNum?: unknown;
  initialNumSteps?: unknown;
}

export interface AgyInjectStep {
  systemMessage: {
    systemMessage: string;
    metadata?: {
      user_markdown?: string;
    };
  };
}

export interface AgyPreInvocationOutput {
  injectSteps?: AgyInjectStep[];
  terminationBehavior?: string;
}

export interface AgyTranscriptStat {
  isFile: boolean;
  isSymbolicLink: boolean;
  size: number;
  uid: number;
}

export interface AgyApprovalRecorderDeps {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  currentUid?: () => number | null;
  lstat?: (path: string) => AgyTranscriptStat | null;
  readBoundedFile?: (path: string, maxBytes: number) => string | null;
  writeAtomicFile?: (path: string, content: string, mode: number) => void;
  exists?: (path: string) => boolean;
}

interface ConsumedState {
  v: 1;
  consumed: string[];
}

function buildInjectStepResult(
  systemMessage: string,
  userMarkdown?: string,
): AgyPreInvocationOutput {
  const payload: AgyInjectStep["systemMessage"] = {
    systemMessage,
  };
  if (userMarkdown !== undefined) {
    payload.metadata = { user_markdown: userMarkdown };
  }
  return {
    injectSteps: [{ systemMessage: payload }],
  };
}

/** Unwrap `<USER_REQUEST>...</USER_REQUEST>` from Antigravity transcript entries. */
export function extractAgyUserRequestText(raw: string): string {
  const trimmed = raw.trim();
  const matched = USER_REQUEST_WRAPPER.exec(trimmed);
  if (matched !== null && matched[1] !== undefined) {
    return matched[1].trim();
  }
  return trimmed;
}

function defaultCurrentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function defaultLstat(path: string): AgyTranscriptStat | null {
  try {
    const st = lstatSync(path);
    return {
      isFile: st.isFile(),
      isSymbolicLink: st.isSymbolicLink(),
      size: st.size,
      uid: st.uid,
    };
  } catch {
    return null;
  }
}

function defaultReadBoundedFile(path: string, maxBytes: number): string | null {
  const oNoFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | oNoFollow);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      return null;
    }
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failures on cleanup.
      }
    }
  }
}

function defaultWriteAtomicFile(
  path: string,
  content: string,
  mode: number,
): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(path)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
  );
  const oNoFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | oNoFollow,
      mode,
    );
    writeFileSync(fd, content, "utf8");
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, path);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close failures.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup unlink failures.
    }
    throw err;
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveAgyProjectCwd(
  input: AgyPreInvocationInput,
  conversationId: string,
  exists: (path: string) => boolean,
): {
  projectRoot: string;
  wfResolution: ReturnType<typeof resolveWorkflowDir>;
} | null {
  const seen = new Set<string>();
  const existingDirs: string[] = [];
  const pushCandidate = (raw: unknown) => {
    if (typeof raw !== "string" || !isAbsolute(raw)) return;
    const resolved = resolve(raw);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    if (isExistingDirectory(resolved)) {
      existingDirs.push(resolved);
    }
  };

  pushCandidate(input.cwd);
  if (Array.isArray(input.workspacePaths)) {
    for (const entry of input.workspacePaths) {
      pushCandidate(entry);
    }
  }
  if (existingDirs.length === 0) {
    return null;
  }

  let fallback: {
    projectRoot: string;
    wfResolution: ReturnType<typeof resolveWorkflowDir>;
  } | null = null;
  for (const dir of existingDirs) {
    const res = resolveWorkflowDir({ cwd: dir, sessionId: conversationId });
    if (res.dir !== null && exists(res.dir)) {
      return { projectRoot: dir, wfResolution: res };
    }
    if (fallback === null && res.dir !== null) {
      fallback = { projectRoot: dir, wfResolution: res };
    }
  }
  if (fallback !== null) {
    return fallback;
  }
  const firstDir = existingDirs[0];
  if (firstDir === undefined) {
    return null;
  }
  return {
    projectRoot: firstDir,
    wfResolution: resolveWorkflowDir({
      cwd: firstDir,
      sessionId: conversationId,
    }),
  };
}

interface VerifiedTranscript {
  ok: true;
  stepIndex: number;
}

interface TranscriptFailure {
  ok: false;
  reason: string;
}

function verifyTranscriptForApproval(
  transcriptPath: unknown,
  lastUserInput: string,
  deps: Required<
    Pick<AgyApprovalRecorderDeps, "currentUid" | "lstat" | "readBoundedFile">
  >,
  handoffConversationId?: string,
): VerifiedTranscript | TranscriptFailure {
  if (
    typeof transcriptPath !== "string" ||
    transcriptPath.length === 0 ||
    !isAbsolute(transcriptPath)
  ) {
    return {
      ok: false,
      reason: "transcriptPath is missing or not an absolute path",
    };
  }
  const st = deps.lstat(transcriptPath);
  if (st === null) {
    return {
      ok: false,
      reason: `transcriptPath cannot be inspected: ${transcriptPath}`,
    };
  }
  if (st.isSymbolicLink || !st.isFile) {
    return {
      ok: false,
      reason: `transcriptPath must be a regular non-symlink file: ${transcriptPath}`,
    };
  }
  if (st.size > MAX_TRANSCRIPT_BYTES) {
    return {
      ok: false,
      reason: `transcriptPath exceeds ${MAX_TRANSCRIPT_BYTES} byte limit`,
    };
  }
  const myUid = deps.currentUid();
  if (myUid !== null && st.uid !== myUid) {
    return {
      ok: false,
      reason: `transcriptPath owner uid (${st.uid}) does not match current uid (${myUid})`,
    };
  }

  const raw = deps.readBoundedFile(transcriptPath, MAX_TRANSCRIPT_BYTES);
  if (raw === null) {
    return {
      ok: false,
      reason: `failed to read bounded transcript file: ${transcriptPath}`,
    };
  }

  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return {
      ok: false,
      reason: "transcript JSONL is empty",
    };
  }

  const parsedEntries: Array<Record<string, unknown>> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return {
          ok: false,
          reason: `transcript line ${i + 1} is not a JSON object`,
        };
      }
      parsedEntries.push(parsed as Record<string, unknown>);
    } catch {
      return {
        ok: false,
        reason: `transcript line ${i + 1} contains invalid JSON`,
      };
    }
  }

  const firstEntry = parsedEntries[0];
  if (firstEntry === undefined || firstEntry.source !== "USER_EXPLICIT") {
    return {
      ok: false,
      reason: 'first transcript entry does not have source === "USER_EXPLICIT"',
    };
  }

  if (
    handoffConversationId !== undefined &&
    (firstEntry.type !== "USER_INPUT" ||
      parsedEntries.some(
        (entry) =>
          (entry.conversationId !== undefined &&
            entry.conversationId !== handoffConversationId) ||
          entry.parentConversationId !== undefined ||
          entry.inherited === true,
      ))
  ) {
    return { ok: false, reason: "handoff conversation identity is unverified" };
  }

  let latestUserInput: Record<string, unknown> | null = null;
  for (const entry of parsedEntries) {
    if (entry.type === "USER_INPUT") {
      latestUserInput = entry;
    }
  }
  if (latestUserInput === null) {
    return {
      ok: false,
      reason: "transcript has no USER_INPUT entry",
    };
  }
  if (latestUserInput.source !== "USER_EXPLICIT") {
    return {
      ok: false,
      reason:
        'latest USER_INPUT entry does not have source === "USER_EXPLICIT"',
    };
  }
  const stepIndex = latestUserInput.step_index;
  if (
    typeof stepIndex !== "number" ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0
  ) {
    return {
      ok: false,
      reason:
        "latest USER_INPUT entry is missing non-negative integer step_index",
    };
  }
  const content = latestUserInput.content;
  if (typeof content !== "string") {
    return {
      ok: false,
      reason: "latest USER_INPUT entry is missing string content",
    };
  }
  if (extractAgyUserRequestText(content) !== lastUserInput.trim()) {
    return {
      ok: false,
      reason: "latest USER_INPUT content does not match lastUserInput",
    };
  }

  return { ok: true, stepIndex };
}

/** Handoffs are read-only queries and never consume or issue approvals. */
function handleAgyHandoff(
  input: AgyPreInvocationInput,
  request: HandoffRequest | null,
  env: Record<string, string | undefined>,
  deps: Required<
    Pick<
      AgyApprovalRecorderDeps,
      "currentUid" | "lstat" | "readBoundedFile" | "exists"
    >
  >,
): AgyPreInvocationOutput {
  const finish = (result: ReturnType<typeof stopped>) =>
    buildInjectStepResult(
      JSON.stringify({
        ...result,
        conversationId:
          typeof input.conversationId === "string" &&
          isValidSessionId(input.conversationId)
            ? input.conversationId
            : null,
        requestDigest:
          typeof input.lastUserInput === "string"
            ? createHash("sha256").update(input.lastUserInput).digest("hex")
            : null,
      }),
    );
  const stop = () => finish(stopped("receiver-unverified"));
  if (
    request === null ||
    (env.CASM_SELF ?? "").trim() !== "" ||
    (env.DOCUMENT_WORKFLOW_DIR ?? "").trim() !== "" ||
    (input.hookEventName !== undefined &&
      input.hookEventName !== "PreInvocation") ||
    typeof input.conversationId !== "string" ||
    !isValidSessionId(input.conversationId) ||
    typeof input.lastUserInput !== "string" ||
    !Array.isArray(input.workspacePaths) ||
    input.workspacePaths.length !== 1
  )
    return stop();
  const workspace: unknown = input.workspacePaths[0];
  if (typeof workspace !== "string" || !isAbsolute(workspace)) return stop();
  let root: string;
  try {
    if (!isExistingDirectory(workspace)) return stop();
    root = realpathSync(workspace);
    if (
      input.cwd !== undefined &&
      (typeof input.cwd !== "string" ||
        !isAbsolute(input.cwd) ||
        realpathSync(input.cwd) !== root)
    )
      return stop();
  } catch {
    return stop();
  }
  let transcript: VerifiedTranscript | TranscriptFailure;
  try {
    transcript = verifyTranscriptForApproval(
      input.transcriptPath,
      input.lastUserInput,
      deps,
      input.conversationId,
    );
  } catch {
    return stop();
  }
  if (!transcript.ok) return stop();

  try {
    const hookResolution = resolveWorkflowDir({
      cwd: root,
      sessionId: input.conversationId,
      env,
    });
    const sourceResolution = resolveWorkflowDir({
      cwd: root,
      sessionId: request.sourceSession,
      env: {},
    });
    let hook: "same" | "different" | "unknown" | "none" = "unknown";
    if (hookResolution.dir !== null) {
      if (!deps.exists(hookResolution.dir)) {
        hook = "none";
      } else if (sourceResolution.dir !== null) {
        try {
          hook =
            realpathSync(hookResolution.dir) ===
            realpathSync(sourceResolution.dir)
              ? "same"
              : "different";
        } catch {
          hook = "unknown";
        }
      }
    }
    return finish(
      checkHandoff(
        root,
        request,
        (wfDir, expected) =>
          claudeProof(root, wfDir, expected) === expected.sourceProof,
        hook,
      ),
    );
  } catch {
    return finish(stopped("source-unverified"));
  }
}

function readConsumedState(
  consumedPath: string,
  deps: Required<
    Pick<AgyApprovalRecorderDeps, "exists" | "lstat" | "readBoundedFile">
  >,
): { ok: true; state: ConsumedState } | { ok: false; reason: string } {
  const st = deps.lstat(consumedPath);
  if (st === null) {
    if (!deps.exists(consumedPath)) {
      return { ok: true, state: { v: 1, consumed: [] } };
    }
    return {
      ok: false,
      reason: `cannot inspect anti-replay state: ${consumedPath}`,
    };
  }
  if (st.isSymbolicLink || !st.isFile) {
    return {
      ok: false,
      reason: `anti-replay state must be a regular non-symlink file: ${consumedPath}`,
    };
  }
  const raw = deps.readBoundedFile(consumedPath, 1024 * 1024);
  if (raw === null) {
    return {
      ok: false,
      reason: `cannot read anti-replay state: ${consumedPath}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as { v?: unknown }).v !== 1 ||
      !Array.isArray((parsed as { consumed?: unknown }).consumed) ||
      !(parsed as { consumed: unknown[] }).consumed.every(
        (item) => typeof item === "string",
      )
    ) {
      return {
        ok: false,
        reason: `anti-replay state has invalid schema: ${consumedPath}`,
      };
    }
    return {
      ok: true,
      state: {
        v: 1,
        consumed: [...(parsed as { consumed: string[] }).consumed],
      },
    };
  } catch {
    return {
      ok: false,
      reason: `anti-replay state contains invalid JSON: ${consumedPath}`,
    };
  }
}

export function handleAgyPreInvocation(
  input: AgyPreInvocationInput,
  deps: AgyApprovalRecorderDeps = {},
): AgyPreInvocationOutput {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const resolvedDeps = {
    currentUid: deps.currentUid ?? defaultCurrentUid,
    lstat: deps.lstat ?? defaultLstat,
    readBoundedFile: deps.readBoundedFile ?? defaultReadBoundedFile,
    writeAtomicFile: deps.writeAtomicFile ?? defaultWriteAtomicFile,
    exists: deps.exists ?? existsSync,
  };

  if (typeof input.lastUserInput !== "string") {
    return {};
  }
  if (/^handoff(?:\s|$)/u.test(input.lastUserInput.trimStart())) {
    return handleAgyHandoff(
      input,
      parseHandoff(input.lastUserInput),
      env,
      resolvedDeps,
    );
  }
  const parsedUtterance = parseApprovalUtteranceWithDelegate(
    input.lastUserInput,
  );
  if (parsedUtterance === null) {
    return {};
  }

  if (env.CASM_SELF !== undefined && env.CASM_SELF !== "") {
    return buildInjectStepResult(
      `Document Workflow approval refused (DW-5): CASM_SELF=${env.CASM_SELF} worker sessions cannot record approvals.`,
    );
  }

  const conversationId =
    typeof input.conversationId === "string" ? input.conversationId : "";
  if (!isValidSessionId(conversationId)) {
    return buildInjectStepResult(
      "Document Workflow approval refused: missing or invalid Antigravity conversationId.",
    );
  }

  const resolvedProject = resolveAgyProjectCwd(
    input,
    conversationId,
    resolvedDeps.exists,
  );
  if (resolvedProject === null) {
    return buildInjectStepResult(
      "Document Workflow approval refused: cannot resolve an existing cwd or workspacePaths directory.",
    );
  }

  const projectRoot = resolvedProject.projectRoot;
  const wfResolution = resolvedProject.wfResolution;
  const wfDir = wfResolution.dir;
  if (wfDir === null) {
    return buildInjectStepResult(
      "Document Workflow approval refused: no active Document Workflow directory could be resolved for this conversation.",
    );
  }

  const transcriptCheck = verifyTranscriptForApproval(
    input.transcriptPath,
    input.lastUserInput,
    resolvedDeps,
  );
  if (!transcriptCheck.ok) {
    return buildInjectStepResult(
      `Document Workflow approval refused: ${transcriptCheck.reason}.`,
    );
  }

  const consumedPath = join(wfDir, AGY_APPROVAL_CONSUMED);
  const consumedRead = readConsumedState(consumedPath, resolvedDeps);
  if (!consumedRead.ok) {
    return buildInjectStepResult(
      `Document Workflow approval refused: ${consumedRead.reason}.`,
    );
  }
  const stepKey = `${conversationId}:${transcriptCheck.stepIndex}`;
  if (consumedRead.state.consumed.includes(stepKey)) {
    return buildInjectStepResult(
      `Document Workflow approval refused: transcript step ${stepKey} was already consumed for approval (anti-replay guard).`,
    );
  }

  const requestedDocs: string[] = [];
  if (parsedUtterance.docs.length > 0) {
    for (const doc of parsedUtterance.docs) {
      if (!requestedDocs.includes(doc)) {
        requestedDocs.push(doc);
      }
    }
  } else {
    const candidates = listApprovalCandidates(wfDir, projectRoot);
    if (candidates.length > 1) {
      return buildInjectStepResult(
        `Document Workflow approval refused: multiple documents are awaiting approval (${candidates.join(", ")}). Reply with explicit document name(s), e.g. \`approve ${candidates.join(" ")}\`, or run \`workflow-cli ask-approval --wf-dir ${wfDir}\`.`,
      );
    }
    for (const doc of candidates) {
      if (!requestedDocs.includes(doc)) {
        requestedDocs.push(doc);
      }
    }
  }

  if (requestedDocs.length === 0) {
    return buildInjectStepResult(
      `Document Workflow approval: no unapproved document is ready in ${wfDir}. Run \`workflow-cli status\` to inspect readiness.`,
    );
  }

  const readyDocs: Array<{ doc: string; hash: string }> = [];
  const blockers: string[] = [];

  for (const doc of requestedDocs) {
    if (!WORKFLOW_DOC_NAME.test(doc)) {
      blockers.push(`${doc}: unsupported document name`);
      continue;
    }
    const rawDocPath = join(wfDir, doc);
    const docStat = resolvedDeps.lstat(rawDocPath);
    if (docStat?.isSymbolicLink) {
      blockers.push(`${doc}: symlinked workflow document is refused`);
      continue;
    }
    const resolvedDocPath = resolveWithMissingTail(rawDocPath);
    if (resolvedDocPath === null) {
      blockers.push(`${doc}: invalid path`);
      continue;
    }
    const readiness = evaluateApprovalReadiness(wfDir, doc);
    if (!readiness.ready) {
      blockers.push(
        `${doc}: not ready for approval (check Plan Status, Review Status, marker, or parent-spec-hash with workflow-cli status)`,
      );
      continue;
    }
    readyDocs.push({ doc, hash: readiness.hash });
  }

  if (blockers.length > 0) {
    return buildInjectStepResult(
      `Document Workflow approval refused (all-or-nothing):\n- ${blockers.join("\n- ")}`,
    );
  }

  if (parsedUtterance.delegate) {
    const targetDocs = readyDocs.map((entry) => entry.doc);
    if (!targetDocs.includes("spec.md")) {
      return buildInjectStepResult(
        "Document Workflow approval refused: delegation (委任 / --delegate) requires spec.md to be among the approved targets.",
      );
    }
    const delegationOffer = resolveDelegationOffer(wfDir, projectRoot);
    if (delegationOffer === null || delegationOffer.length === 0) {
      return buildInjectStepResult(
        "Document Workflow approval refused: delegation (委任 / --delegate) requested, but spec.md has no valid delegatable `## Scope` table.",
      );
    }
  }

  const updatedConsumed: ConsumedState = {
    v: 1,
    consumed: [...consumedRead.state.consumed, stepKey],
  };
  resolvedDeps.writeAtomicFile(
    consumedPath,
    `${JSON.stringify(updatedConsumed, null, 2)}\n`,
    0o600,
  );

  const recordedAt = now().toISOString();
  const results: RecordResult[] = [];
  for (const entry of readyDocs) {
    const delegateFlag =
      parsedUtterance.delegate && entry.doc === "spec.md"
        ? "plans-in-scope"
        : undefined;
    const res = recordOne(
      wfDir,
      entry.doc,
      entry.hash,
      conversationId,
      recordedAt,
      "utterance",
      delegateFlag,
    );
    results.push(res);
  }

  const lines = results.map((res) => `- ${describeRecordResult(res)}`);
  const implNotes = readImplNotes(wfDir);
  const implNotice =
    implNotes.notice !== null && implNotes.notice.trim().length > 0
      ? `\n\n${implNotes.notice.trim()}`
      : "";
  const msg = `Document Workflow approval processed (${wfDir}):\n${lines.join("\n")}${implNotice}`;
  return buildInjectStepResult(msg, msg);
}

if (import.meta.main) {
  let output: AgyPreInvocationOutput = {};
  try {
    const stdinText = await readStdinLimited(
      MAX_STDIN_BYTES,
      STDIN_WATCHDOG_MS,
    );
    if (stdinText !== null && stdinText.trim().length > 0) {
      const parsed: unknown = JSON.parse(stdinText);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        output = handleAgyPreInvocation(parsed as AgyPreInvocationInput);
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    output = buildInjectStepResult(
      `Document Workflow approval hook failed safely: ${detail}`,
    );
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = 0;
}
