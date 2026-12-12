/** Verify the latest receiver input without falling back to older handoffs. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { resolveCodexSession, type CodexSession } from "./workflow-codex.ts";
import { parseHandoff, type HandoffRequest } from "./workflow-handoff.ts";

const MAX_ROLLOUT_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
type Obj = Record<string, unknown>;
const object = (value: unknown): Obj | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : null;

function latestInput(session: CodexSession): string | null {
  const current = resolveCodexSession({
    threadId: session.sessionId,
    codexHome: session.codexHome,
  });
  if (
    current.root !== session.root ||
    current.rolloutPath !== session.rolloutPath
  )
    return null;
  const fd = openSync(
    current.rolloutPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let raw: string;
  try {
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      (process.getuid !== undefined && before.uid !== process.getuid()) ||
      before.size === 0 ||
      before.size > MAX_ROLLOUT_BYTES
    )
      return null;
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (length === 0) return null;
      offset += length;
    }
    const after = fstatSync(fd);
    const named = lstatSync(current.rolloutPath);
    if (
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      named.isSymbolicLink() ||
      named.dev !== before.dev ||
      named.ino !== before.ino
    )
      return null;
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }

  const lines = raw.trimEnd().split("\n");
  let latest: { payload: Obj; metadata: Obj } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || Buffer.byteLength(line) > MAX_LINE_BYTES)
      return null;
    const row = object(JSON.parse(line));
    const payload = object(row?.payload);
    if (
      row === null ||
      payload === null ||
      typeof row.type !== "string" ||
      typeof row.timestamp !== "string" ||
      !Number.isFinite(Date.parse(row.timestamp))
    )
      return null;
    if (row.metadata !== undefined && object(row.metadata) === null)
      return null;
    if (index === 0) {
      if (
        row.type !== "session_meta" ||
        payload.id !== session.sessionId ||
        payload.cwd !== session.root ||
        (payload.session_id !== undefined &&
          payload.session_id !== session.sessionId) ||
        typeof payload.source !== "string" ||
        payload.source === "exec" ||
        payload.thread_source === "subagent" ||
        payload.originator === "codex_exec"
      )
        return null;
    } else if (row.type === "session_meta") {
      return null;
    }
    if (row.type === "response_item" && payload.role === "user") {
      // Keep even malformed/inherited input as the latest boundary.
      latest = { payload, metadata: object(row.metadata) ?? {} };
    } else if (row.type === "event_msg" && payload.type === "user_message") {
      // A user event without its canonical message must not revive an old input.
      latest = null;
    }
  }
  if (
    latest === null ||
    latest.metadata.inherited_user_message === true ||
    latest.payload.type !== "message" ||
    typeof latest.payload.id !== "string" ||
    latest.payload.id.length === 0 ||
    !Array.isArray(latest.payload.content) ||
    latest.payload.content.length !== 1
  )
    return null;
  const verified = resolveCodexSession({
    threadId: session.sessionId,
    codexHome: session.codexHome,
  });
  if (
    verified.rolloutPath !== session.rolloutPath ||
    verified.root !== session.root
  )
    return null;
  const part = object(latest.payload.content[0]);
  return part?.type === "input_text" && typeof part.text === "string"
    ? part.text
    : null;
}

export function codexHandoff(
  session: CodexSession,
  targets: string[],
): HandoffRequest | null {
  try {
    if ((process.env.DOCUMENT_WORKFLOW_DIR ?? "").trim() !== "") return null;
    const input = latestInput(session);
    const request = input === null ? null : parseHandoff(input);
    if (
      request === null ||
      request.targets.length !== targets.length ||
      new Set(targets).size !== targets.length ||
      !targets.every((target) => request.targets.includes(target))
    )
      return null;
    return request;
  } catch {
    // Unreadable, changing or unsupported evidence cannot prove receiver identity.
    return null;
  }
}
