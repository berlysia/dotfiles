import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type FetchOpts, isRecord, readJsonFile } from "../lib.ts";

import { readAntigravityKeychain, usesMacOSLoginHome } from "../macos-auth.ts";

const RPC_STATUSES = new Set([
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
]);

class AntigravityError extends Error {
  readonly httpStatus: number | undefined;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

function clean(value: string): string {
  return [...value]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code > 31 && (code < 127 || code > 159);
    })
    .join("")
    .slice(0, 80);
}

function authPath(opts: FetchOpts): string {
  return (
    opts.authFile ??
    join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token")
  );
}

function readCredential(
  path: string,
  credential?: unknown,
): {
  accessToken: string;
  expiryMs: number;
} {
  let data: unknown;
  try {
    data = credential ?? readJsonFile(path);
  } catch {
    throw new AntigravityError(`Invalid Antigravity credential at ${path}`);
  }
  if (
    !isRecord(data) ||
    !isRecord(data.token) ||
    typeof data.token.access_token !== "string"
  )
    throw new AntigravityError(`Invalid Antigravity credential at ${path}`);
  const expiryMs =
    typeof data.token.expiry === "string" ? Date.parse(data.token.expiry) : NaN;
  return { accessToken: data.token.access_token, expiryMs };
}

function defaultMarkerPath(): string {
  const database = process.env.AI_USAGE_DB;
  const stateDirectory =
    process.env.XDG_STATE_HOME && isAbsolute(process.env.XDG_STATE_HOME)
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  const historyPath = database
    ? resolve(database)
    : join(stateDirectory, "ai-usage", "usage.db");
  return join(dirname(historyPath), "antigravity-rejected-token");
}

function markerError(operation: string, error: unknown): void {
  const code =
    error instanceof Error && "code" in error ? String(error.code) : "failed";
  if (operation === "read" && code === "ENOENT") return;
  process.stderr.write(
    `ai-usage: antigravity rejected-token marker ${operation} failed (${code})\n`,
  );
}

function closeMarkerDescriptor(fd: number): void {
  try {
    closeSync(fd);
  } catch (error) {
    markerError("close", error);
  }
}

function readMarker(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    markerError("read", error);
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65) return null;
    const value = readFileSync(fd, "utf8");
    return /^[a-f0-9]{64}\n?$/.test(value) ? value.trimEnd() : null;
  } catch (error) {
    markerError("read", error);
    return null;
  } finally {
    closeMarkerDescriptor(fd);
  }
}

function writeMarker(path: string, hash: string): void {
  let directoryFd: number | undefined;
  let markerFd: number | undefined;
  try {
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    directoryFd = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    fchmodSync(directoryFd, 0o700);
    markerFd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_TRUNC |
        constants.O_NOFOLLOW,
      0o600,
    );
    fchmodSync(markerFd, 0o600);
    writeFileSync(markerFd, `${hash}\n`, "utf8");
  } catch (error) {
    markerError("write", error);
  } finally {
    if (markerFd !== undefined) closeMarkerDescriptor(markerFd);
    if (directoryFd !== undefined) closeMarkerDescriptor(directoryFd);
  }
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

function safeStatus(body: unknown): string {
  if (
    isRecord(body) &&
    isRecord(body.error) &&
    typeof body.error.status === "string" &&
    RPC_STATUSES.has(body.error.status)
  )
    return ` ${body.error.status}`;
  return "";
}

async function request(
  kind: "quota" | "models",
  method: string,
  token: string,
  baseUrl: string,
  opts: FetchOpts,
): Promise<{ body: unknown; status: number }> {
  let response: Response;
  try {
    response = await fetch(
      `${baseUrl.replace(/\/$/, "")}/v1internal:${method}`,
      {
        method: "POST",
        body: "{}",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "antigravity",
        },
        redirect: "error",
        signal: AbortSignal.timeout(opts.timeoutMs),
      },
    );
  } catch (error) {
    throw new AntigravityError(
      `Antigravity ${kind} failed: ${isTimeout(error) ? "timeout" : "network error"}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isTimeout(error))
      throw new AntigravityError(
        `Antigravity ${kind} failed: timeout`,
        response.status,
      );
    if (response.ok)
      throw new AntigravityError(
        `Antigravity ${kind} failed (HTTP ${response.status}): unexpected response`,
      );
  }
  if (!response.ok)
    throw new AntigravityError(
      `Antigravity ${kind} failed (HTTP ${response.status}${safeStatus(body)})`,
      response.status,
    );
  return { body, status: response.status };
}

function quotaGroups(
  body: unknown,
  status: number,
): Array<Record<string, unknown>> {
  if (!isRecord(body) || !Array.isArray(body.groups))
    throw new AntigravityError(
      `Antigravity quota failed (HTTP ${status}): unexpected response`,
    );
  return body.groups.map((group) => {
    if (!isRecord(group) || !Array.isArray(group.buckets))
      throw new AntigravityError(
        `Antigravity quota failed (HTTP ${status}): unexpected response`,
      );
    return {
      displayName:
        typeof group.displayName === "string" ? clean(group.displayName) : "",
      buckets: group.buckets.map((bucket) => {
        if (!isRecord(bucket))
          throw new AntigravityError(
            `Antigravity quota failed (HTTP ${status}): unexpected response`,
          );
        return {
          bucketId:
            typeof bucket.bucketId === "string" ? clean(bucket.bucketId) : null,
          window: typeof bucket.window === "string" ? bucket.window : null,
          remainingFraction:
            typeof bucket.remainingFraction === "number" ||
            typeof bucket.remainingFraction === "string"
              ? bucket.remainingFraction
              : null,
          resetTime:
            typeof bucket.resetTime === "string" ? bucket.resetTime : null,
        };
      }),
    };
  });
}

function modelList(
  body: unknown,
  status: number,
): Array<Record<string, unknown>> {
  if (!isRecord(body) || !isRecord(body.models))
    throw new AntigravityError(
      `Antigravity models failed (HTTP ${status}): unexpected response`,
    );
  return Object.entries(body.models).flatMap(([id, model]) => {
    if (!isRecord(model) || typeof model.displayName !== "string") return [];
    if (
      (model.modelProvider != null &&
        typeof model.modelProvider !== "string") ||
      (model.quotaInfo != null && !isRecord(model.quotaInfo))
    )
      return [];
    const quota = isRecord(model.quotaInfo) ? model.quotaInfo : {};
    if (
      quota.remainingFraction != null &&
      typeof quota.remainingFraction !== "number"
    )
      return [];
    return [
      {
        id: clean(id),
        displayName: clean(model.displayName),
        modelProvider:
          typeof model.modelProvider === "string" ? model.modelProvider : null,
        remainingFraction:
          typeof quota.remainingFraction === "number"
            ? quota.remainingFraction
            : null,
        resetTime: typeof quota.resetTime === "string" ? quota.resetTime : null,
      },
    ];
  });
}

export async function fetchAntigravityUsage(
  opts: FetchOpts,
  baseUrl = "https://cloudcode-pa.googleapis.com",
  now: () => number = Date.now,
  markerFile = defaultMarkerPath(),
): Promise<Record<string, unknown>> {
  const credential =
    !opts.authFile && usesMacOSLoginHome()
      ? readAntigravityKeychain()
      : undefined;
  const path = credential === undefined ? authPath(opts) : "macOS Keychain";
  const auth = readCredential(path, credential);
  const nowMs = now();
  // An expired or already-rejected token is the normal state while agy sits
  // idle, not a failure: report it as stale so callers' exit codes stay 0.
  const stale = (reason: string) => ({
    fetchedAt: new Date(nowMs).toISOString(),
    authSource: path,
    stale: reason,
  });
  if (Number.isFinite(auth.expiryMs) && auth.expiryMs <= nowMs + 60_000)
    return stale(
      `Antigravity credential expired at ${new Date(auth.expiryMs).toISOString()}; run agy to refresh`,
    );

  const hash = createHash("sha256").update(auth.accessToken).digest("hex");
  if (readMarker(markerFile) === hash)
    return stale(
      `Antigravity credential rejected earlier (marker: ${markerFile}); run agy to sign in again`,
    );

  const [quota, models] = await Promise.allSettled([
    request(
      "quota",
      "retrieveUserQuotaSummary",
      auth.accessToken,
      baseUrl,
      opts,
    ).then(({ body, status }) => quotaGroups(body, status)),
    request(
      "models",
      "fetchAvailableModels",
      auth.accessToken,
      baseUrl,
      opts,
    ).then(({ body, status }) => modelList(body, status)),
  ]);
  if (quota.status === "rejected") {
    if (
      quota.reason instanceof AntigravityError &&
      quota.reason.httpStatus === 401
    )
      writeMarker(markerFile, hash);
    throw quota.reason;
  }

  return {
    fetchedAt: new Date(nowMs).toISOString(),
    authSource: path,
    groups: quota.value,
    models: models.status === "fulfilled" ? models.value : null,
    ...(models.status === "rejected"
      ? {
          modelsError:
            models.reason instanceof Error
              ? models.reason.message
              : "Antigravity models failed: network error",
        }
      : {}),
  };
}
