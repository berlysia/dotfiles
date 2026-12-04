import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import {
  appendLedgerUnderLock,
  isScope,
  ledgerDir,
  parseLedger,
  readLedgerSnapshot,
  withLedgerWriteLock,
  type LedgerWriteLock,
  type Scope,
} from "./delivery-policy.ts";
import {
  findCodexUserMessages,
  type CodexSession,
  type CodexUserMessage,
} from "./workflow-codex.ts";

const REQUEST_DIR_NAME = "codex-requests";
const MAX_REQUEST_BYTES = 16 * 1024;
const REPO_NAME = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;

interface PendingRequest {
  v: 1;
  repo: string;
  session: string;
  at: string;
  nonce: string;
  ledgerHash: string;
  status: "pending";
}

interface ConsumedRequest {
  v: 1;
  repo: string;
  session: string;
  at: string;
  nonce: string;
  ledgerHash: string;
  status: "consumed";
  scope: Scope;
  answerAt: string;
  eventId: string;
}

interface ProcessingRequest extends Omit<ConsumedRequest, "status"> {
  status: "consuming";
}

type RequestState = PendingRequest | ProcessingRequest | ConsumedRequest;

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function validateRepo(repo: string): void {
  if (repo !== repo.toLowerCase() || !REPO_NAME.test(repo))
    throw new Error("repo must be a lowercase owner/repo name");
}

function timestamp(value: string, label: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`invalid ${label} timestamp`);
  return parsed;
}

function requestKey(repo: string, session: string): string {
  return createHash("sha256").update(`${repo}\0${session}`).digest("hex");
}

function requestDir(home: string): string {
  return join(ledgerDir(home), REQUEST_DIR_NAME);
}

function requestPath(home: string, repo: string, session: string): string {
  return join(requestDir(home), `${requestKey(repo, session)}.json`);
}

function assertOwnedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error("Codex delivery-policy request path is not a directory");
  if (process.getuid && stat.uid !== process.getuid())
    throw new Error(
      "Codex delivery-policy request directory has another owner",
    );
  if ((stat.mode & 0o022) !== 0)
    throw new Error(
      "Codex delivery-policy request directory is writable by another user",
    );
}

function ensureRequestDir(home: string): string {
  const path = requestDir(home);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (codeOf(error) !== "EEXIST")
      throw new Error(
        `could not create Codex request directory: ${String(error)}`,
        {
          cause: error,
        },
      );
  }
  assertOwnedDirectory(path);
  return path;
}

function assertOwnedRequestFile(stat: Stats): void {
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new Error("Codex delivery-policy request is not a regular file");
  if (process.getuid && stat.uid !== process.getuid())
    throw new Error("Codex delivery-policy request has another owner");
  if (stat.nlink !== 1)
    throw new Error("Codex delivery-policy request has unexpected hard links");
  if ((stat.mode & 0o022) !== 0)
    throw new Error(
      "Codex delivery-policy request is writable by another user",
    );
  if (stat.size > MAX_REQUEST_BYTES)
    throw new Error("Codex delivery-policy request exceeds its size limit");
}

function readRequest(path: string): Buffer | null {
  let before: Stats;
  try {
    before = lstatSync(path);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw new Error(
      `could not inspect Codex delivery-policy request: ${String(error)}`,
      {
        cause: error,
      },
    );
  }
  assertOwnedRequestFile(before);
  const fd = openSync(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    assertOwnedRequestFile(stat);
    if (stat.dev !== before.dev || stat.ino !== before.ino)
      throw new Error("Codex delivery-policy request changed while opening");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0)
        throw new Error("Codex delivery-policy request changed while reading");
      offset += count;
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseRequest(bytes: Buffer): RequestState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Codex delivery-policy request is not valid JSON");
  }
  const value = object(parsed);
  if (
    !value ||
    value.v !== 1 ||
    typeof value.repo !== "string" ||
    typeof value.session !== "string" ||
    typeof value.at !== "string" ||
    typeof value.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(value.nonce) ||
    typeof value.ledgerHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.ledgerHash)
  )
    throw new Error("Codex delivery-policy request has an unsupported shape");
  validateRepo(value.repo);
  timestamp(value.at, "request");
  if (value.status === "pending") {
    if (
      Object.keys(value).sort().join(",") !==
      "at,ledgerHash,nonce,repo,session,status,v"
    )
      throw new Error("Codex delivery-policy pending request has extra fields");
    return {
      v: 1,
      repo: value.repo,
      session: value.session,
      at: value.at,
      nonce: value.nonce,
      ledgerHash: value.ledgerHash,
      status: "pending",
    };
  }
  if (
    (value.status === "consuming" || value.status === "consumed") &&
    isScope(value.scope) &&
    typeof value.answerAt === "string" &&
    typeof value.eventId === "string" &&
    value.eventId.length > 0 &&
    Object.keys(value).sort().join(",") ===
      "answerAt,at,eventId,ledgerHash,nonce,repo,scope,session,status,v"
  ) {
    timestamp(value.answerAt, "answer");
    return {
      v: 1,
      repo: value.repo,
      session: value.session,
      at: value.at,
      nonce: value.nonce,
      ledgerHash: value.ledgerHash,
      status: value.status,
      scope: value.scope,
      answerAt: value.answerAt,
      eventId: value.eventId,
    };
  }
  throw new Error("Codex delivery-policy request has an unsupported status");
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (count <= 0)
      throw new Error("Codex delivery-policy state write made no progress");
    offset += count;
  }
}

function safeUnlink(path: string, identity: Stats): void {
  let current: Stats;
  try {
    current = lstatSync(path);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    throw new Error(
      `could not inspect temporary Codex request: ${String(error)}`,
      {
        cause: error,
      },
    );
  }
  if (
    current.isSymbolicLink() ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino
  )
    throw new Error(
      "temporary Codex delivery-policy request changed before cleanup",
    );
  unlinkSync(path);
}

function writeRequest(
  home: string,
  repo: string,
  session: string,
  state: RequestState,
): void {
  const directory = ensureRequestDir(home);
  const path = requestPath(home, repo, session);
  try {
    assertOwnedRequestFile(lstatSync(path));
  } catch (error) {
    if (codeOf(error) !== "ENOENT")
      throw new Error(
        `could not validate Codex request destination: ${String(error)}`,
        {
          cause: error,
        },
      );
  }
  const tempPath = join(
    directory,
    `.codex-request-${randomBytes(12).toString("hex")}.tmp`,
  );
  const fd = openSync(
    tempPath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_NOFOLLOW,
    0o600,
  );
  let identity: Stats | null = null;
  try {
    identity = fstatSync(fd);
    assertOwnedRequestFile(identity);
    writeAll(fd, Buffer.from(`${JSON.stringify(state)}\n`, "utf8"));
    fsyncSync(fd);
  } catch (error) {
    let cleanupError: unknown;
    try {
      closeSync(fd);
      if (identity) safeUnlink(tempPath, identity);
    } catch (failure) {
      cleanupError = failure;
    }
    if (cleanupError !== undefined)
      throw new AggregateError(
        [error, cleanupError],
        "Codex request write and temporary-file cleanup failed",
      );
    throw new Error(
      `could not prepare Codex delivery-policy request: ${String(error)}`,
      {
        cause: error,
      },
    );
  }
  closeSync(fd);
  if (identity === null)
    throw new Error("Codex delivery-policy request has no file identity");
  try {
    // Rename replaces a directory entry; it never follows a planted symlink.
    try {
      assertOwnedRequestFile(lstatSync(path));
    } catch (error) {
      if (codeOf(error) !== "ENOENT")
        throw new Error(
          `could not validate Codex request destination: ${String(error)}`,
          {
            cause: error,
          },
        );
    }
    renameSync(tempPath, path);
    const directoryFd = openSync(
      directory,
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY,
    );
    try {
      fsyncSync(directoryFd);
    } finally {
      closeSync(directoryFd);
    }
  } catch (error) {
    safeUnlink(tempPath, identity);
    throw new Error(
      `could not replace Codex delivery-policy request: ${String(error)}`,
      {
        cause: error,
      },
    );
  }
}

function hashSnapshot(snapshot: Buffer): string {
  return createHash("sha256").update(snapshot).digest("hex");
}

function ledgerHash(home: string): string {
  const snapshot = readLedgerSnapshot(home);
  if (parseLedger(snapshot.toString("utf8")).invalid.length > 0)
    throw new Error("delivery-policy ledger contains invalid lines");
  return hashSnapshot(snapshot);
}

function scopeForAnswer(
  message: CodexUserMessage,
  request: PendingRequest,
): Scope | null {
  const answer = message.text.replace(/\r?\n$/, "");
  for (const scope of [
    "commit",
    "push",
    "pr",
    "merge",
    "direct",
    "local",
  ] as const) {
    if (answer === `delivery-policy ${request.repo} ${scope} ${request.nonce}`)
      return scope;
  }
  return null;
}

function validateRequestIdentity(
  state: RequestState,
  repo: string,
  session: CodexSession,
): void {
  if (state.repo !== repo || state.session !== session.sessionId)
    throw new Error("Codex delivery-policy request identity mismatch");
}

export function createCodexDeliveryPolicyRequest(options: {
  home: string;
  repo: string;
  session: CodexSession;
  at: string;
}): { nonce: string } {
  validateRepo(options.repo);
  timestamp(options.at, "request");
  return withLedgerWriteLock(options.home, () => {
    // This validates the supplied session against its current parent rollout.
    findCodexUserMessages({ session: options.session, after: options.at });
    const hash = ledgerHash(options.home);
    const nonce = randomBytes(16).toString("hex");
    writeRequest(options.home, options.repo, options.session.sessionId, {
      v: 1,
      repo: options.repo,
      session: options.session.sessionId,
      at: options.at,
      nonce,
      ledgerHash: hash,
      status: "pending",
    });
    return { nonce };
  });
}

export function syncCodexDeliveryPolicyAnswer(options: {
  home: string;
  repo: string;
  session: CodexSession;
  at: string;
  /** Why the repo cannot take this scope now (deliveryPolicyOrgs), or null. */
  refuseScope?: (scope: Scope) => string | null;
}):
  | { kind: "recorded" | "consumed"; scope: Scope }
  | { kind: "pending" }
  | { kind: "stale"; reason: string } {
  validateRepo(options.repo);
  const syncAt = timestamp(options.at, "sync");
  return withLedgerWriteLock(options.home, (lock: LedgerWriteLock) => {
    ensureRequestDir(options.home);
    const path = requestPath(
      options.home,
      options.repo,
      options.session.sessionId,
    );
    const bytes = readRequest(path);
    if (bytes === null)
      throw new Error("no Codex delivery-policy request; run ask first");
    const state = parseRequest(bytes);
    validateRequestIdentity(state, options.repo, options.session);
    const messages = findCodexUserMessages({
      session: options.session,
      after: state.at,
    });
    if (state.status === "consumed")
      return { kind: "consumed", scope: state.scope };
    if (state.status === "consuming")
      return {
        kind: "stale",
        reason:
          "a previous sync stopped while recording this answer; run ask again",
      };

    const currentSnapshot = readLedgerSnapshot(options.home);
    const currentHash = hashSnapshot(currentSnapshot);
    if (currentHash !== state.ledgerHash)
      return {
        kind: "stale",
        reason:
          "the delivery-policy ledger changed after this request was issued",
      };
    if (parseLedger(currentSnapshot.toString("utf8")).invalid.length > 0)
      throw new Error("delivery-policy ledger contains invalid lines");

    let answer: { message: CodexUserMessage; scope: Scope } | null = null;
    for (const message of messages) {
      const scope = scopeForAnswer(message, state);
      if (scope !== null) answer = { message, scope };
    }
    if (answer === null) return { kind: "pending" };
    const refused = options.refuseScope?.(answer.scope) ?? null;
    if (refused !== null) return { kind: "stale", reason: refused };
    if (syncAt < timestamp(answer.message.at, "answer"))
      throw new Error("sync timestamp predates the verified user answer");

    const processing: ProcessingRequest = {
      ...state,
      status: "consuming",
      scope: answer.scope,
      answerAt: answer.message.at,
      eventId: answer.message.eventId,
    };
    writeRequest(options.home, state.repo, state.session, processing);
    appendLedgerUnderLock(
      options.home,
      { repo: state.repo, scope: answer.scope, at: options.at },
      lock,
    );
    const consumed: ConsumedRequest = {
      ...processing,
      status: "consumed",
    };
    writeRequest(options.home, state.repo, state.session, consumed);
    return { kind: "recorded", scope: answer.scope };
  });
}
