import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type FetchOpts, isRecord } from "../lib.ts";

// Usage is read from agy itself (`agy -p /usage`): it holds the token, renews
// it, and is the only source that lists the Gemini quota group. The REST
// quota endpoints returned the Claude and GPT group alone, so the Gemini
// numbers silently showed 0%.

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
// Fixed on purpose: agy's output and stderr may echo account details.
const FAILURE = "Antigravity usage failed: agy did not return usage";
const EPOCH_ZERO_RESET = 0;

function clean(value: string): string {
  return [...value]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code > 31 && (code < 127 || code > 159);
    })
    .join("")
    .slice(0, 80);
}

// DBUS_SESSION_BUS_ADDRESS lets agy reach the Linux keyring that holds its
// token. Everything else (API keys, AI_USAGE_*) stays out of the child.
function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      (key === "PATH" ||
        key === "HOME" ||
        key === "LANG" ||
        key.startsWith("LC_") ||
        key.startsWith("XDG_") ||
        key === "DBUS_SESSION_BUS_ADDRESS")
    )
      result[key] = value;
  }
  return result;
}

function runAgy(timeoutMs: number): Promise<string> {
  // agy's own cut-off fires first so it can exit on its own terms; the spawn
  // timer below is the backstop. At --timeout 1 both fire together, and both
  // paths end in the same fixed message.
  const printTimeout = Math.max(1, Math.floor(timeoutMs / 1000) - 1);
  return new Promise<string>((resolvePromise, reject) => {
    const fail = () => new Error(FAILURE);
    let settled = false;
    let output = "";
    let bytes = 0;
    const child = spawn(
      process.env.AI_USAGE_AGY || "agy",
      [
        "-p",
        "/usage",
        "--output-format",
        "json",
        "--print-timeout",
        `${printTimeout}s`,
      ],
      {
        env: childEnv(process.env),
        // agy reads project settings from its working directory.
        cwd: tmpdir(),
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group, so a stuck agy and its helpers die together.
        detached: true,
      },
    );
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const timer = setTimeout(() => {
      killGroup();
      settle(() => reject(fail()));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        killGroup();
        settle(() => reject(fail()));
        return;
      }
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", () => {
      // Drained and discarded: it may echo account details.
    });
    child.on("error", () => settle(() => reject(fail())));
    // A helper that outlives agy would keep stdout open and stall "close".
    child.on("exit", killGroup);
    child.on("close", (code) =>
      settle(() => (code === 0 ? resolvePromise(output) : reject(fail()))),
    );
  });
}

function parseUsage(
  stdout: string,
): Array<{ displayName: string; buckets: Array<Record<string, unknown>> }> {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    throw new Error(FAILURE);
  }
  if (
    !isRecord(body) ||
    body.status !== "SUCCESS" ||
    !isRecord(body.command) ||
    body.command.name !== "usage" ||
    !isRecord(body.command.data) ||
    !Array.isArray(body.command.data.groups)
  )
    throw new Error(FAILURE);
  return body.command.data.groups.map((group: unknown) => {
    if (
      !isRecord(group) ||
      typeof group.name !== "string" ||
      !Array.isArray(group.buckets)
    )
      throw new Error(FAILURE);
    return {
      displayName: clean(group.name),
      buckets: group.buckets.map((bucket: unknown) => {
        if (
          !isRecord(bucket) ||
          typeof bucket.remaining_fraction !== "number" ||
          !Number.isFinite(bucket.remaining_fraction) ||
          bucket.remaining_fraction < 0 ||
          bucket.remaining_fraction > 1
        )
          throw new Error(FAILURE);
        const reset =
          typeof bucket.reset_time === "string"
            ? Date.parse(bucket.reset_time)
            : NaN;
        return {
          bucketId: typeof bucket.id === "string" ? clean(bucket.id) : null,
          // Only "5h" and "weekly" are read downstream; others are ignored.
          window: typeof bucket.window === "string" ? bucket.window : null,
          remainingFraction: bucket.remaining_fraction,
          // agy prints 1970-01-01 for a quota it has not started counting.
          resetTime:
            Number.isFinite(reset) && reset > EPOCH_ZERO_RESET
              ? (bucket.reset_time as string)
              : null,
        };
      }),
    };
  });
}

export async function fetchAntigravityUsage(
  opts: FetchOpts,
  now: () => number = Date.now,
): Promise<Record<string, unknown>> {
  // agy owns its credentials; there is no file for us to point it at.
  if (opts.authFile !== undefined)
    throw new Error("--auth-file is not supported for antigravity");
  // agy without a sign-in opens a login window on every run, so a signed-out
  // agy is reported here instead of launched. macOS keeps the token in the
  // Keychain, where a file check cannot see it.
  if (
    process.platform !== "darwin" &&
    !existsSync(
      join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    )
  )
    throw new Error("Antigravity is not signed in; run agy to sign in");
  const groups = parseUsage(await runAgy(opts.timeoutMs));
  // Without a Gemini group the numbers would be Claude and GPT only, which is
  // the 0%-for-Gemini failure this provider replaced.
  if (!groups.some((group) => /^gemini/i.test(group.displayName)))
    throw new Error("invalid_data");
  return {
    fetchedAt: new Date(now()).toISOString(),
    source: "agy",
    groups,
  };
}
