import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { GIT_REPO_VARS, parseGithubOrigin } from "./repo-visibility.ts";

/**
 * Owner check for the private-ok launch: the git root that opencode will start
 * in must have a github.com origin whose owner is the signed-in user's own
 * personal account. It proves who owns the repository, not that the brief is
 * safe. Any doubt is a refusal; only a match is cached.
 */

export type OwnerRefusal = "not-own-repo" | "owner-unverifiable";

export type OwnerVerdict =
  | { ok: true; cached: boolean }
  | { ok: false; reason: OwnerRefusal; detail: string };

export type OwnerCheckOptions = {
  /** Resolved git root; the checked repository and the launch directory are this one value. */
  root: string;
  /** The caller's environment; HOME locates the cache. */
  env: Record<string, string | undefined>;
  /**
   * gh executable. Arguments only: no environment variable is read for it, so
   * the environment of whoever starts the entry cannot swap in a fake.
   */
  gh?: string;
  /** Per gh call. */
  timeoutMs?: number;
  /** Clock for the cache lifetime. */
  now?: () => number;
  /** Owner uid the cache file must have (tests only). */
  uid?: number;
};

const GH_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 5_000;
const GH_STDOUT_MAX = 64 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_BYTES = 64 * 1024;
const CACHE_MAX_ENTRIES = 64;
const LOGIN_PATTERN = /^[A-Za-z0-9_.-]+$/;

type Env = Record<string, string | undefined>;
type Ran = { ok: true; stdout: string } | { ok: false; why: string };

const unverifiable = (detail: string): OwnerVerdict => ({
  ok: false,
  reason: "owner-unverifiable",
  detail,
});

/**
 * Run gh without a shell or stdin, detached so the whole process group can be
 * killed on the time limit (a fake or real gh may leave children that hold the
 * pipe open), with a bounded stdout.
 */
function runGh(
  gh: string,
  args: string[],
  opts: { cwd: string; env: Env; timeoutMs: number },
): Promise<Ran> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(gh, args, {
        cwd: opts.cwd,
        env: opts.env as NodeJS.ProcessEnv,
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve({ ok: false, why: "gh を起動できない" });
      return;
    }
    const pid = child.pid;
    const killGroup = () => {
      if (pid === undefined) return;
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    let out = "";
    let settled = false;
    const settle = (r: Ran) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup();
      resolve(r);
    };
    const timer = setTimeout(
      () => settle({ ok: false, why: "gh が時間内に終わらない" }),
      opts.timeoutMs,
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
      if (out.length > GH_STDOUT_MAX) {
        settle({ ok: false, why: "gh の出力が大きすぎる" });
      }
    });
    child.on("error", () => settle({ ok: false, why: "gh を起動できない" }));
    child.on("close", (code, signal) => {
      if (code === 0 && signal === null) settle({ ok: true, stdout: out });
      else settle({ ok: false, why: "gh が失敗した（未認証を含む）" });
    });
  });
}

function readOrigin(root: string, env: Env): string | null {
  const gitEnv: Env = { ...env };
  for (const name of GIT_REPO_VARS) delete gitEnv[name];
  const r = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    env: gitEnv as NodeJS.ProcessEnv,
  });
  if (r.error !== undefined || r.signal !== null || r.status !== 0) return null;
  return r.stdout.trim();
}

// ---- cache ------------------------------------------------------------------

type CacheEntry = { key: string; at: number };

function cacheKey(login: string, owner: string, repo: string): string {
  // The URL itself is never stored; the key is a hash of what was compared.
  return createHash("sha256")
    .update(`${login.toLowerCase()}\n${"github.com"}/${owner}/${repo}`)
    .digest("hex");
}

function cacheDir(env: Env): string {
  return join(env.HOME ?? homedir(), ".local", "state", "delegation");
}

function readCache(dir: string, uid: number): CacheEntry[] {
  let fd: number | null = null;
  try {
    fd = openSync(
      join(dir, "owner-cache.json"),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || st.size > CACHE_MAX_BYTES) return [];
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    const parsed: unknown = JSON.parse(buf.subarray(0, got).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return [];
    const o = parsed as { v?: unknown; entries?: unknown };
    if (o.v !== 1 || !Array.isArray(o.entries)) return [];
    const entries: CacheEntry[] = [];
    for (const e of o.entries as unknown[]) {
      if (typeof e !== "object" || e === null) continue;
      const { key, at } = e as { key?: unknown; at?: unknown };
      if (typeof key === "string" && typeof at === "number") {
        entries.push({ key, at });
      }
    }
    return entries;
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function dirIsPrivate(dir: string, uid: number): boolean {
  try {
    const st = lstatSync(dir);
    return st.isDirectory() && st.uid === uid && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/** Best effort: a cache that cannot be written only costs a gh call. */
function writeCache(dir: string, uid: number, entries: CacheEntry[]): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!dirIsPrivate(dir, uid)) return;
    const tmp = join(dir, `owner-cache.json.${randomBytes(6).toString("hex")}`);
    const fd = openSync(
      tmp,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, JSON.stringify({ v: 1, entries }));
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(tmp, join(dir, "owner-cache.json"));
    } catch (e) {
      unlinkSync(tmp);
      throw e;
    }
  } catch {
    // ignored on purpose
  }
}

// ---- check ------------------------------------------------------------------

export async function checkRepoOwner(
  opts: OwnerCheckOptions,
): Promise<OwnerVerdict> {
  const now = opts.now ?? Date.now;
  const gh = opts.gh ?? "gh";
  const timeoutMs = opts.timeoutMs ?? GH_TIMEOUT_MS;
  const uid = opts.uid ?? process.getuid?.() ?? -1;

  const url = readOrigin(opts.root, opts.env);
  if (url === null || url === "") return unverifiable("origin がない");
  const origin = parseGithubOrigin(url);
  if (origin === null) return unverifiable("origin が github.com の形でない");
  // A name starting with "-" would reach gh as an option.
  if (origin.owner.startsWith("-") || origin.repo.startsWith("-")) {
    return unverifiable("origin の名前が - で始まる");
  }

  const ghEnv: Env = { ...opts.env };
  delete ghEnv.GH_REPO;
  delete ghEnv.GH_HOST;
  ghEnv.GH_PROMPT_DISABLED = "1";
  const run = { cwd: opts.root, env: ghEnv, timeoutMs };

  const who = await runGh(gh, ["api", "user", "--jq", ".login"], run);
  if (!who.ok) return unverifiable(who.why);
  const login = who.stdout.trim();
  if (!LOGIN_PATTERN.test(login))
    return unverifiable("ユーザーの login を読めない");

  const dir = cacheDir(opts.env);
  const key = cacheKey(login, origin.owner, origin.repo);
  const at = now();
  const known = readCache(dir, uid);
  if (
    known.some(
      (e) => e.key === key && at - e.at >= 0 && at - e.at < CACHE_TTL_MS,
    )
  ) {
    return { ok: true, cached: true };
  }

  const view = await runGh(
    gh,
    [
      "repo",
      "view",
      `${origin.owner}/${origin.repo}`,
      "--json",
      "owner,isInOrganization",
    ],
    run,
  );
  if (!view.ok) return unverifiable(view.why);
  let body: unknown;
  try {
    body = JSON.parse(view.stdout);
  } catch {
    return unverifiable("gh の応答が JSON でない");
  }
  const o = (body ?? {}) as {
    owner?: { login?: unknown } | null;
    isInOrganization?: unknown;
  };
  const ownerLogin = o.owner?.login;
  if (
    typeof ownerLogin !== "string" ||
    typeof o.isInOrganization !== "boolean"
  ) {
    return unverifiable("gh の応答の形が違う");
  }
  if (o.isInOrganization) return unverifiable("持ち主が組織");
  if (ownerLogin.toLowerCase() !== login.toLowerCase()) {
    return {
      ok: false,
      reason: "not-own-repo",
      detail: "持ち主がユーザーでない",
    };
  }

  const fresh = known
    .filter((e) => e.key !== key && at - e.at >= 0 && at - e.at < CACHE_TTL_MS)
    .slice(-(CACHE_MAX_ENTRIES - 1));
  writeCache(dir, uid, [...fresh, { key, at }]);
  return { ok: true, cached: false };
}
