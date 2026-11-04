import { homedir } from "node:os";
import { join } from "node:path";
import { type FetchOpts, isRecord } from "../lib.ts";
import {
  OPENCODE_GO_INTEGRATION_ID,
  readOpencodeCredentialKey,
} from "../opencode-credential.ts";

/** Go quota comes only from the authenticated usage endpoint. */
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const MAX_BODY_BYTES = 65_536;
const KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;

type ReportedWindow = {
  usedPercent: number;
  limited: boolean;
  resetsAt: string;
};
type OpencodeGoReportedUsage = {
  configured: true;
  fiveHour: ReportedWindow;
  weekly: ReportedWindow;
  monthly: ReportedWindow;
};
export type OpencodeGoUsage = OpencodeGoReportedUsage;

export type OpencodeGoDeps = {
  /** Test seam; the CLI path always derives the path from HOME. */
  dbPath?: string;
  /** Test seam; production always calls the fixed URL above. */
  fetch?: typeof globalThis.fetch;
};

function reportedWindow(raw: unknown): ReportedWindow {
  if (
    !isRecord(raw) ||
    (raw.status !== "ok" && raw.status !== "rate-limited") ||
    typeof raw.percent !== "number" ||
    !Number.isFinite(raw.percent) ||
    raw.percent < 0 ||
    raw.percent > 100 ||
    typeof raw.resetsAt !== "string"
  )
    throw new Error("invalid_response");
  const reset = Date.parse(raw.resetsAt);
  if (!Number.isSafeInteger(reset) || reset <= 0)
    throw new Error("invalid_response");
  return {
    usedPercent: raw.percent,
    limited: raw.status === "rate-limited",
    resetsAt: new Date(reset).toISOString(),
  };
}

async function reportedUsage(
  key: string,
  opts: FetchOpts,
  request: typeof globalThis.fetch,
): Promise<{ data: OpencodeGoReportedUsage } | { reason: string }> {
  if (!KEY_PATTERN.test(key)) return { reason: "invalid_credential" };
  let res: Response;
  try {
    res = await request(OPENCODE_GO_USAGE_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch {
    // Never carry fetch's message or cause: they may echo the credential.
    return { reason: "request_failed" };
  }
  try {
    if (res.status !== 200) return { reason: `http_${res.status}` };
    const declared = res.headers.get("content-length");
    if (declared !== null && Number(declared) > MAX_BODY_BYTES)
      return { reason: "invalid_response" };
    if (!res.body) return { reason: "invalid_response" };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) return { reason: "invalid_response" };
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const raw: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(raw) || !isRecord(raw.usage))
      return { reason: "invalid_response" };
    return {
      data: {
        configured: true,
        fiveHour: reportedWindow(raw.usage.rolling),
        weekly: reportedWindow(raw.usage.weekly),
        monthly: reportedWindow(raw.usage.monthly),
      },
    };
  } catch {
    return { reason: "invalid_response" };
  } finally {
    // No error body or upstream free text leaves this provider.
    if (res.body && !res.body.locked) {
      try {
        await res.body.cancel();
      } catch {
        // Cleanup failure cannot invalidate a complete usage response.
      }
    }
  }
}

export async function fetchOpencodeGoUsage(
  opts: FetchOpts,
  deps: OpencodeGoDeps = {},
): Promise<OpencodeGoUsage> {
  const dbPath =
    deps.dbPath ??
    join(homedir(), ".local", "share", "opencode", "opencode.db");
  const key = readOpencodeCredentialKey(dbPath, OPENCODE_GO_INTEGRATION_ID);
  if (key === undefined) {
    throw new Error(
      `opencode-go is not configured: ${dbPath} has no active opencode-go credential (run opencode auth login)`,
    );
  }
  const reported = await reportedUsage(
    key,
    opts,
    deps.fetch ?? globalThis.fetch,
  );
  if ("data" in reported) return reported.data;
  throw new Error(`opencode-go usage unavailable: ${reported.reason}`);
}
