/** Read Codex-owned session evidence; never accept a caller-supplied transcript. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  parseApprovalUtterance,
  WORKFLOW_DOC_NAME,
} from "./workflow-approval.ts";
import { isValidSessionId } from "./workflow-paths.ts";
import { isRecordedAgentSlug } from "./workflow-review-core.ts";

const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_BYTES = 128 * 1024 * 1024;
const META_PREFIX = "workflow-review: ";

export interface CodexSession {
  sessionId: string;
  root: string;
  rolloutPath: string;
  codexHome: string;
}

export interface CodexReviewRun {
  session: string;
  doc: string;
  round: number;
  reviewer: string;
  at: string;
  launchAt: string;
  callId: string;
  agentPath: string;
  childSessionId: string;
  result: string;
  verdict: "pass" | "needs-work" | "blocker";
}

export interface CodexApproval {
  at: string;
  docs: string[];
  eventId: string;
}

export interface CodexUserMessage {
  at: string;
  text: string;
  eventId: string;
}

/** Created by workflow-cli before execution; this is a request, never proof of a run. */
export interface CodexReviewRequest {
  session: string;
  doc: string;
  round: number;
  reviewer: string;
  baseline: string;
  at: string;
  nonce: string;
  taskName: string;
  target?: string;
}

type Obj = Record<string, unknown>;
interface Event {
  type: string;
  at: string;
  payload: Obj;
  metadata: Obj;
}
interface Rollout {
  path: string;
  meta: Obj;
  events: Event[];
}
const object = (value: unknown): Obj | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : null;
const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
const epoch = (value: string): number => {
  const result = Date.parse(value);
  if (!Number.isFinite(result))
    throw new Error("invalid Codex evidence timestamp");
  return result;
};
const source = (meta: Obj): Obj | null => object(meta.source);
const spawnSource = (meta: Obj): Obj | null =>
  object(object(source(meta)?.subagent)?.thread_spawn);

function assertOwnedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error(
      `Codex sessions directory is not a regular directory (symlink): ${path}`,
    );
  if (process.getuid && stat.uid !== process.getuid())
    throw new Error(
      "Codex sessions directory is not owned by the current user",
    );
}

/** Fixed date layout prevents traversal through arbitrary descendants or symlinks. */
function rolloutPaths(codexHome: string): string[] {
  if (!isAbsolute(codexHome)) throw new Error("Codex home must be absolute");
  const sessions = join(codexHome, "sessions");
  assertOwnedDirectory(codexHome);
  assertOwnedDirectory(sessions);
  const files: string[] = [];
  const descend = (path: string, depth: number) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (depth < 3) {
        if (!(depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) continue;
        const next = join(path, entry.name);
        assertOwnedDirectory(next);
        descend(next, depth + 1);
      } else if (/^rollout-.*\.jsonl$/.test(entry.name)) {
        files.push(join(path, entry.name));
        if (files.length > MAX_FILES)
          throw new Error("Codex evidence file scan limit exceeded");
      }
    }
  };
  descend(sessions, 0);
  return files.sort();
}

class Reader {
  bytes = 0;
  read(path: string, headerOnly = false, since?: number): string | null {
    // lstat gives an explicit diagnostic instead of a platform-specific ELOOP.
    if (lstatSync(path).isSymbolicLink())
      throw new Error("Codex rollout is a symlink, not a regular file");
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()))
        throw new Error("Codex rollout is not an owned regular file");
      if (since !== undefined && stat.mtimeMs < since) return null;
      if (!headerOnly && stat.size > MAX_FILE_BYTES)
        throw new Error("Codex rollout exceeds file size limit");
      if (!headerOnly) {
        this.count(stat.size);
        // Read the bounded snapshot; do not follow an actively growing file to EOF.
        const buffer = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < stat.size) {
          const length = readSync(
            fd,
            buffer,
            offset,
            stat.size - offset,
            offset,
          );
          if (length === 0)
            throw new Error("Codex rollout changed during read");
          offset += length;
        }
        return buffer.toString("utf8");
      }
      const chunks: Buffer[] = [];
      let offset = 0;
      while (offset < Math.min(stat.size, MAX_LINE_BYTES)) {
        const buffer = Buffer.alloc(
          Math.min(16 * 1024, stat.size - offset, MAX_LINE_BYTES - offset),
        );
        const length = readSync(fd, buffer, 0, buffer.length, offset);
        if (length === 0) throw new Error("Codex rollout changed during read");
        this.count(length);
        const chunk = buffer.subarray(0, length);
        const newline = chunk.indexOf(10);
        chunks.push(newline === -1 ? chunk : chunk.subarray(0, newline));
        if (newline !== -1) return Buffer.concat(chunks).toString("utf8");
        offset += length;
      }
      if (offset >= MAX_LINE_BYTES)
        throw new Error("Codex metadata exceeds line size limit");
      return Buffer.concat(chunks).toString("utf8");
    } finally {
      closeSync(fd);
    }
  }
  count(bytes: number): void {
    this.bytes += bytes;
    if (this.bytes > MAX_SCAN_BYTES)
      throw new Error("Codex evidence byte scan limit exceeded");
  }
}

function parseEvent(line: string): Event {
  if (Buffer.byteLength(line) > MAX_LINE_BYTES)
    throw new Error("Codex evidence exceeds line size limit");
  const row = object(JSON.parse(line));
  const payload = object(row?.payload);
  const at = text(row?.timestamp);
  const type = text(row?.type);
  if (!row || !payload || !at || !type)
    throw new Error("unsupported Codex evidence JSON row");
  epoch(at);
  return { type, at, payload, metadata: object(row.metadata) ?? {} };
}

function readMeta(reader: Reader, path: string, since?: number): Obj | null {
  const header = reader.read(path, true, since);
  if (header === null) return null;
  const row = parseEvent(header);
  if (row.type !== "session_meta")
    throw new Error("Codex rollout metadata is missing");
  return row.payload;
}

function readRollout(reader: Reader, path: string): Rollout {
  const contents = reader.read(path);
  if (contents === null) throw new Error("Codex rollout missing");
  const lines = contents.trimEnd().split("\n");
  const rows = lines.map(parseEvent);
  const first = rows[0];
  if (first?.type !== "session_meta")
    throw new Error("Codex rollout metadata is missing");
  return { path, meta: first.payload, events: rows.slice(1) };
}

function verifyParent(meta: Obj, id: string): string {
  if (
    meta.id !== id ||
    (meta.session_id !== undefined && meta.session_id !== id)
  )
    throw new Error("Codex session metadata identity mismatch");
  if (spawnSource(meta) !== null || meta.thread_source === "subagent")
    throw new Error(
      "Codex workflow requires the parent session, not a subagent",
    );
  if (meta.source === "exec" || meta.originator === "codex_exec")
    throw new Error(
      "Codex workflow requires an interactive parent session, not codex exec",
    );
  if (typeof meta.source !== "string")
    throw new Error("unsupported Codex parent source metadata");
  const root = text(meta.cwd);
  if (!root || !isAbsolute(root) || resolve(root) !== root)
    throw new Error(
      "Codex session metadata cwd must be a normalized absolute path",
    );
  return root;
}

export function resolveCodexSession(options: {
  threadId: string;
  codexHome?: string;
  env?: NodeJS.ProcessEnv;
}): CodexSession {
  const env = options.env ?? process.env;
  if ((env.CASM_SELF ?? "").trim() !== "")
    throw new Error(
      "Codex workflow cannot run inside a casm worker (CASM_SELF is set)",
    );
  if (!isValidSessionId(options.threadId))
    throw new Error("invalid Codex session ID");
  const codexHome =
    options.codexHome ?? env.CODEX_HOME ?? join(homedir(), ".codex");
  const paths = rolloutPaths(codexHome).filter((path) =>
    path.endsWith(`-${options.threadId}.jsonl`),
  );
  if (paths.length !== 1)
    throw new Error("Codex session rollout missing or ambiguous");
  const rolloutPath = paths[0];
  if (rolloutPath === undefined)
    throw new Error("Codex session rollout missing");
  const meta = readMeta(new Reader(), rolloutPath);
  if (meta === null) throw new Error("Codex session metadata missing");
  return {
    sessionId: options.threadId,
    root: verifyParent(meta, options.threadId),
    rolloutPath,
    codexHome,
  };
}

function parentRollout(reader: Reader, session: CodexSession): Rollout {
  // Re-resolve the path so a forged/moved path is never used as a transcript argument.
  const current = resolveCodexSession({
    threadId: session.sessionId,
    codexHome: session.codexHome,
  });
  if (
    current.root !== session.root ||
    current.rolloutPath !== session.rolloutPath
  )
    throw new Error("Codex session identity changed");
  const parent = readRollout(reader, current.rolloutPath);
  verifyParent(parent.meta, session.sessionId);
  return parent;
}

function parsedArguments(value: unknown): Obj | null {
  if (typeof value !== "string") return null;
  try {
    return object(JSON.parse(value));
  } catch {
    return null;
  }
}

function messageText(
  payload: Obj,
  kind: "input_text" | "output_text",
): string | null {
  if (!Array.isArray(payload.content) || payload.content.length !== 1)
    return null;
  const part = object(payload.content[0]);
  return part?.type === kind ? text(part.text) : null;
}

function reviewMetadata(
  message: unknown,
): { doc: string; round: number; reviewer: string } | null {
  if (typeof message !== "string") return null;
  const first = message.split("\n", 1)[0] ?? "";
  if (!first.startsWith(META_PREFIX)) return null;
  const meta = parsedArguments(first.slice(META_PREFIX.length));
  if (!meta || Object.keys(meta).sort().join(",") !== "doc,reviewer,round")
    return null;
  const { doc, round, reviewer } = meta;
  if (
    typeof doc !== "string" ||
    !isAbsolute(doc) ||
    resolve(doc) !== doc ||
    typeof round !== "number" ||
    !Number.isSafeInteger(round) ||
    round < 1 ||
    typeof reviewer !== "string" ||
    !/^[a-z][a-z0-9-]*$/.test(reviewer) ||
    !isRecordedAgentSlug(reviewer)
  )
    return null;
  return { doc, round, reviewer };
}

function nameMatchesReviewer(name: string, reviewer: string): boolean {
  const normalized = name.replaceAll("_", "-");
  return (
    normalized === reviewer ||
    ["/", ":", ".", "-"].some((sep) => normalized.endsWith(`${sep}${reviewer}`))
  );
}

interface Launch {
  event: Event;
  args: Obj;
  callId: string;
  agentPath: string;
}

function launches(parent: Rollout): Launch[] {
  const calls: Launch[] = [];
  const paths = new Map<string, string>();
  const outputs = new Map<string, Event>();
  for (const e of parent.events) {
    if (
      e.type === "response_item" &&
      e.payload.type === "function_call_output" &&
      typeof e.payload.call_id === "string"
    )
      outputs.set(e.payload.call_id, e);
  }
  for (const e of parent.events) {
    const p = e.payload;
    if (
      e.type !== "response_item" ||
      p.type !== "function_call" ||
      (p.name !== "spawn_agent" && p.name !== "followup_task") ||
      typeof p.call_id !== "string"
    )
      continue;
    const args = parsedArguments(p.arguments);
    const output = outputs.get(p.call_id);
    if (!args || !output || epoch(output.at) < epoch(e.at)) continue;
    if (p.name === "spawn_agent") {
      const result = parsedArguments(output.payload.output);
      const agentPath = text(result?.task_name);
      const taskName = text(args.task_name);
      if (
        !taskName ||
        !agentPath ||
        !agentPath.startsWith("/root/") ||
        !agentPath.endsWith(`/${taskName}`)
      )
        continue;
      paths.set(agentPath, agentPath);
      paths.set(taskName, agentPath);
      calls.push({ event: e, args, callId: p.call_id, agentPath });
    } else {
      const target = text(args.target);
      // Current Codex returns an empty output for successful followup_task.
      if (!target || output.payload.output !== "") continue;
      const agentPath = paths.get(target);
      if (agentPath)
        calls.push({ event: e, args, callId: p.call_id, agentPath });
    }
  }
  return calls;
}

function canonicalTarget(target: string, calls: Launch[]): string | null {
  const spawn = calls.find(
    (call) =>
      call.event.payload.name === "spawn_agent" &&
      (call.agentPath === target || call.args.task_name === target),
  );
  return spawn?.agentPath ?? null;
}

function registeredScope(
  call: Launch,
  calls: Launch[],
  requests: CodexReviewRequest[],
  session: string,
): CodexReviewRequest | null {
  const matching = requests
    .filter((request) => {
      if (
        request.session !== session ||
        typeof request.taskName !== "string" ||
        typeof request.nonce !== "string" ||
        !/^[a-f0-9]{32}$/.test(request.nonce) ||
        typeof request.at !== "string" ||
        !Number.isFinite(Date.parse(request.at)) ||
        typeof request.baseline !== "string" ||
        !Number.isFinite(Date.parse(request.baseline)) ||
        typeof request.reviewer !== "string" ||
        !/^[a-z][a-z0-9-]*$/.test(request.reviewer) ||
        !isRecordedAgentSlug(request.reviewer) ||
        typeof request.doc !== "string" ||
        !isAbsolute(request.doc) ||
        resolve(request.doc) !== request.doc ||
        !Number.isSafeInteger(request.round) ||
        request.round < 1 ||
        epoch(request.at) < epoch(request.baseline) ||
        epoch(request.at) > epoch(call.event.at)
      )
        return false;
      const expectedName = `wf_${request.nonce}_${request.reviewer.replaceAll("-", "_")}`;
      if (request.target === undefined)
        return (
          request.taskName === expectedName &&
          call.agentPath === `/root/${request.taskName}`
        );
      if (
        typeof request.target !== "string" ||
        !nameMatchesReviewer(request.taskName, request.reviewer)
      )
        return false;
      return (
        canonicalTarget(request.target, calls) === call.agentPath &&
        call.agentPath.endsWith(`/${request.taskName}`)
      );
    })
    .sort((a, b) => epoch(b.at) - epoch(a.at));
  const latest = matching[0];
  if (
    !latest ||
    (call.event.payload.name === "spawn_agent") !==
      (latest.target === undefined)
  )
    return null;
  return latest;
}

export function collectCodexReviewRuns(options: {
  session: CodexSession;
  doc: string;
  round: number;
  baseline: string;
  requests?: CodexReviewRequest[];
}): CodexReviewRun[] {
  const { session, doc, round, baseline } = options;
  if (
    !isAbsolute(doc) ||
    resolve(doc) !== doc ||
    !Number.isSafeInteger(round) ||
    round < 1
  )
    throw new Error("invalid Codex review document or round");
  const since = epoch(baseline);
  const reader = new Reader();
  const parent = parentRollout(reader, session);
  const calls = launches(parent);
  const scopes = new Map<
    Launch,
    { doc: string; round: number; reviewer: string }
  >();
  const candidates = calls.filter((call) => {
    const plain = reviewMetadata(call.args.message);
    const registered = registeredScope(
      call,
      calls,
      options.requests ?? [],
      session.sessionId,
    );
    // sync always supplies requests, including an empty ledger. Plain prompt
    // metadata can corroborate a registration, but cannot create fresh evidence.
    if (options.requests !== undefined && registered === null) return false;
    if (
      registered &&
      (epoch(registered.baseline) !== since ||
        (plain &&
          (plain.doc !== registered.doc ||
            plain.round !== registered.round ||
            plain.reviewer !== registered.reviewer)))
    )
      return false;
    const metadata = registered ?? plain;
    if (metadata) scopes.set(call, metadata);
    return (
      metadata?.doc === doc &&
      metadata.round === round &&
      epoch(call.event.at) >= since &&
      nameMatchesReviewer(call.agentPath, metadata.reviewer)
    );
  });
  if (candidates.length === 0) return [];
  const children = new Map<string, string[]>();
  for (const path of rolloutPaths(session.codexHome)) {
    if (path === session.rolloutPath) continue;
    const meta = readMeta(reader, path, since);
    if (!meta) continue;
    const spawn = spawnSource(meta);
    const agentPath = text(spawn?.agent_path);
    if (spawn?.parent_thread_id !== session.sessionId || !agentPath) continue;
    const paths = children.get(agentPath) ?? [];
    paths.push(path);
    children.set(agentPath, paths);
  }
  const runs: CodexReviewRun[] = [];
  for (const call of candidates) {
    const paths = children.get(call.agentPath);
    if (!paths || paths.length !== 1) continue;
    const childPath = paths[0];
    if (childPath === undefined) continue;
    const child = readRollout(reader, childPath);
    const childId = text(child.meta.id);
    if (
      !childId ||
      !isValidSessionId(childId) ||
      childId === session.sessionId ||
      (child.meta.session_id !== undefined &&
        child.meta.session_id !== childId) ||
      !child.path.endsWith(`-${childId}.jsonl`)
    )
      continue;
    const metadata = scopes.get(call);
    if (metadata === undefined) continue;
    const next = calls.find(
      (other) =>
        other.agentPath === call.agentPath &&
        epoch(other.event.at) > epoch(call.event.at),
    );
    const end = next ? epoch(next.event.at) : Infinity;
    for (const e of child.events) {
      const p = e.payload;
      if (
        e.type !== "event_msg" ||
        p.type !== "task_complete" ||
        typeof p.turn_id !== "string" ||
        typeof p.last_agent_message !== "string" ||
        typeof p.started_at !== "number" ||
        !Number.isFinite(p.started_at) ||
        p.started_at > epoch(e.at) / 1000 ||
        p.started_at < Math.floor(epoch(call.event.at) / 1000) ||
        epoch(e.at) <= epoch(call.event.at) ||
        epoch(e.at) >= end
      )
        continue;
      const started = child.events.some(
        (start) =>
          start.type === "event_msg" &&
          start.payload.type === "task_started" &&
          start.payload.turn_id === p.turn_id &&
          object(start.payload.turn_attribution)?.initiating_agent_path ===
            "/root" &&
          epoch(start.at) >= epoch(call.event.at) &&
          epoch(start.at) < end &&
          epoch(start.at) <= epoch(e.at),
      );
      if (!started) continue;
      const response = child.events.find(
        (final) =>
          final.type === "response_item" &&
          final.payload.type === "message" &&
          final.payload.role === "assistant" &&
          (final.payload.phase === "final_answer" ||
            final.payload.channel === "final") &&
          final.metadata.inherited_user_message !== true &&
          object(final.payload.internal_chat_message_metadata_passthrough)
            ?.turn_id === p.turn_id &&
          epoch(final.at) > epoch(call.event.at) &&
          epoch(final.at) <= epoch(e.at) &&
          messageText(final.payload, "output_text") === p.last_agent_message,
      );
      const verdict = /(?:^|\n)verdict: (pass|needs-work|blocker)\s*$/.exec(
        p.last_agent_message,
      )?.[1];
      if (
        !response ||
        (verdict !== "pass" &&
          verdict !== "needs-work" &&
          verdict !== "blocker")
      )
        continue;
      runs.push({
        session: session.sessionId,
        doc,
        round,
        reviewer: metadata.reviewer,
        at: e.at,
        launchAt: call.event.at,
        callId: call.callId,
        agentPath: call.agentPath,
        childSessionId: childId,
        result: p.last_agent_message,
        verdict,
      });
      break;
    }
  }
  return runs;
}

export function findCodexApproval(options: {
  session: CodexSession;
  after: string;
  docs: string[];
}): CodexApproval | null {
  if (
    options.docs.length === 0 ||
    options.docs.some((doc) => !WORKFLOW_DOC_NAME.test(doc))
  )
    throw new Error("invalid Codex approval document names");
  const messages = findCodexUserMessages({
    session: options.session,
    after: options.after,
  });
  let approval: CodexApproval | null = null;
  for (const message of messages) {
    const parsed = parseApprovalUtterance(message.text);
    if (parsed === null) continue;
    const docs =
      parsed.docs.length === 0 && options.docs.length === 1
        ? [...options.docs]
        : parsed.docs;
    if (docs.length === 0 || docs.some((doc) => !options.docs.includes(doc)))
      continue;
    approval = { at: message.at, docs, eventId: message.eventId };
  }
  return approval;
}

/** Return only fresh, single-fragment user input from the verified parent rollout. */
export function findCodexUserMessages(options: {
  session: CodexSession;
  after: string;
}): CodexUserMessage[] {
  const since = epoch(options.after);
  const parent = parentRollout(new Reader(), options.session);
  const messages: CodexUserMessage[] = [];
  for (const event of parent.events) {
    if (
      epoch(event.at) <= since ||
      event.type !== "response_item" ||
      event.payload.type !== "message" ||
      event.payload.role !== "user" ||
      event.metadata.inherited_user_message === true
    )
      continue;
    const userText = messageText(event.payload, "input_text");
    const eventId = text(event.payload.id);
    if (userText === null || !eventId) continue;
    messages.push({ at: event.at, text: userText, eventId });
  }
  return messages;
}
