import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Shares passing check results between sessions that stop on the same
 * working tree, so N parallel sessions in one checkout run typecheck/lint
 * once instead of N times.
 *
 * Only passes are cached. A cached pass is keyed by the content fingerprint
 * of the tree (lib/working-tree-fingerprint.ts), so it is reused only when
 * every tracked change and untracked file is byte-identical. Ignored files
 * (node_modules, build output) are not in the fingerprint, which is why a
 * pass expires after PASS_TTL_MS. Every failure path returns "not cached"
 * and the caller runs the check, as before this cache existed.
 */

export const PASS_TTL_MS = 10 * 60 * 1000;
const POLL_MS = 250;
const KEY_PATTERN = /^[0-9a-f]{64}$/;
const PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

export type CacheDeps = {
  dir: string;
  now: () => number;
  isAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
};

export function checkKey(
  toplevel: string,
  fingerprint: string,
  command: string,
): string {
  return createHash("sha256")
    .update(toplevel)
    .update("\0")
    .update(fingerprint)
    .update("\0")
    .update(command)
    .digest("hex");
}

function pathFor(dir: string, key: string, kind: "pass" | "running"): string {
  if (!KEY_PATTERN.test(key)) throw new Error("invalid cache key");
  return join(dir, `${key}.${kind}`);
}

/** Reads a small regular file without following a symlink; null on any doubt. */
function readOwnFile(path: string): string | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return readFileSync(fd, "utf-8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function writeAtomically(dir: string, path: string, body: string): boolean {
  const tmp = join(
    dir,
    `.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
    // rename replaces a symlink at `path` instead of writing through it.
    renameSync(tmp, path);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
    return false;
  }
}

export function hasFreshPass(deps: CacheDeps, key: string): boolean {
  try {
    const body = readOwnFile(pathFor(deps.dir, key, "pass"));
    if (body === null) return false;
    const at = Number(JSON.parse(body)?.at);
    if (!Number.isFinite(at)) return false;
    const age = deps.now() - at;
    return age >= 0 && age <= PASS_TTL_MS;
  } catch {
    return false;
  }
}

export function recordPass(deps: CacheDeps, key: string): void {
  try {
    writeAtomically(
      deps.dir,
      pathFor(deps.dir, key, "pass"),
      JSON.stringify({ at: deps.now() }),
    );
    prune(deps);
  } catch {
    // a missing record only means the next session runs the check
  }
}

/**
 * Claims the run for this key. Returns false when another live process holds
 * a claim younger than `maxAgeMs`; a dead or stale claim is taken over.
 */
export function claimRun(
  deps: CacheDeps,
  key: string,
  maxAgeMs: number,
): boolean {
  let path: string;
  try {
    path = pathFor(deps.dir, key, "running");
  } catch {
    return true;
  }
  const holder = runningHolder(deps, path, maxAgeMs);
  if (holder !== null && holder !== process.pid) return false;
  writeAtomically(
    deps.dir,
    path,
    JSON.stringify({ pid: process.pid, at: deps.now() }),
  );
  return true;
}

export function releaseRun(deps: CacheDeps, key: string): void {
  try {
    const path = pathFor(deps.dir, key, "running");
    const body = readOwnFile(path);
    if (body === null) return;
    if (Number(JSON.parse(body)?.pid) !== process.pid) return;
    unlinkSync(path);
  } catch {
    // a leftover claim expires by age or by its pid exiting
  }
}

function runningHolder(
  deps: CacheDeps,
  path: string,
  maxAgeMs: number,
): number | null {
  const body = readOwnFile(path);
  if (body === null) return null;
  try {
    const parsed = JSON.parse(body);
    const pid = Number(parsed?.pid);
    const at = Number(parsed?.at);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(at)) return null;
    const age = deps.now() - at;
    if (age < 0 || age > maxAgeMs) return null;
    return deps.isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Waits while another live process holds the claim, up to `maxWaitMs`.
 * Returns true when a fresh pass appeared meanwhile.
 */
export async function waitForOtherRun(
  deps: CacheDeps,
  key: string,
  maxWaitMs: number,
): Promise<boolean> {
  let path: string;
  try {
    path = pathFor(deps.dir, key, "running");
  } catch {
    return false;
  }
  const deadline = deps.now() + maxWaitMs;
  while (deps.now() < deadline) {
    if (hasFreshPass(deps, key)) return true;
    const holder = runningHolder(deps, path, maxWaitMs);
    if (holder === null || holder === process.pid) break;
    await deps.sleep(POLL_MS);
  }
  return hasFreshPass(deps, key);
}

function prune(deps: CacheDeps): void {
  try {
    const cutoff = deps.now() - PRUNE_AGE_MS;
    for (const entry of readdirSync(deps.dir)) {
      const path = join(deps.dir, entry);
      try {
        const stat = lstatSync(path);
        if (stat.isFile() && stat.mtimeMs < cutoff) unlinkSync(path);
      } catch {
        // skip entries we cannot stat or remove
      }
    }
  } catch {
    // missing dir: nothing to prune
  }
}

export function defaultCacheDeps(dir: string): CacheDeps {
  return {
    dir,
    now: () => Date.now(),
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
