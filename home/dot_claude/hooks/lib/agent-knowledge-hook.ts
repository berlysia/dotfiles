import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getHomeDir } from "./path-utils.ts";

export const HOOK_SUBPROCESS_TIMEOUT_MS = 1500;
export const MAX_HOOK_OUTPUT_BYTES = 8192;

export const ALLOWED_SUBPROCESS_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "USER",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "AGENT_KNOWLEDGE_VAULT",
  "AGENT_KNOWLEDGE_CONFIG_DIR",
  "AGENT_KNOWLEDGE_CACHE_DIR",
] as const;

export type KnowledgeHookRunResult = {
  status: number | null;
  stdout: string;
  error?: unknown;
};

export type KnowledgeHookSubprocessOptions = {
  env: Record<string, string>;
  timeout: number;
  maxBuffer: number;
  shell: false;
  encoding: "utf8";
};

export type KnowledgeHookDeps = {
  bunPath?: string;
  entryPath?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  checkCache?: boolean;
  runSubprocess?: (
    file: string,
    args: readonly string[],
    options: KnowledgeHookSubprocessOptions,
  ) => KnowledgeHookRunResult;
};

function isRegularNonSymlink(path: string, kind: "file" | "dir"): boolean {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return false;
    return kind === "dir" ? st.isDirectory() : st.isFile();
  } catch {
    return false;
  }
}

export function buildKnowledgeHookEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of ALLOWED_SUBPROCESS_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string") {
      clean[key] = value;
    }
  }
  return clean;
}

export function resolveKnowledgeCacheDir(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env.AGENT_KNOWLEDGE_CACHE_DIR;
  if (typeof override === "string" && override.trim() !== "") {
    return override;
  }
  return join(home, ".cache", "knowledge");
}

export function hasValidKnowledgeSqliteCache(cacheDir: string): boolean {
  if (!isRegularNonSymlink(cacheDir, "dir")) return false;
  return isRegularNonSymlink(join(cacheDir, "knowledge.sqlite"), "file");
}

export function resolveKnowledgeEntryPath(home: string): string | null {
  const candidates = [
    join(home, ".local", "share", "agent-knowledge", "main.ts"),
    fileURLToPath(
      new URL(
        "../../../dot_local/share/agent-knowledge/main.ts",
        import.meta.url,
      ),
    ),
  ];
  for (const candidate of candidates) {
    if (isRegularNonSymlink(candidate, "file")) {
      return candidate;
    }
  }
  return null;
}

export function invokeKnowledgeHook(
  hookArgs: readonly string[],
  deps: KnowledgeHookDeps = {},
): string | null {
  try {
    const env = deps.env ?? process.env;
    const rawHome = deps.home ?? env.HOME;
    const home =
      typeof rawHome === "string" && rawHome.trim() !== ""
        ? rawHome
        : getHomeDir();

    const shouldCheckCache =
      deps.checkCache ?? deps.runSubprocess === undefined;
    if (
      shouldCheckCache &&
      !hasValidKnowledgeSqliteCache(resolveKnowledgeCacheDir(home, env))
    ) {
      return null;
    }

    const entryPath = deps.entryPath ?? resolveKnowledgeEntryPath(home);
    if (entryPath === null) return null;
    if (
      deps.entryPath !== undefined &&
      deps.runSubprocess === undefined &&
      !isRegularNonSymlink(entryPath, "file")
    ) {
      return null;
    }

    const bunPath =
      deps.bunPath ??
      (typeof process.versions.bun === "string" ? process.execPath : "bun");
    const argv = [
      "--config=/dev/null",
      "--no-env-file",
      "--no-install",
      "run",
      "--silent",
      entryPath,
      "hook",
      ...hookArgs,
    ];
    const childEnv = buildKnowledgeHookEnv(env);
    const timeout = deps.timeoutMs ?? HOOK_SUBPROCESS_TIMEOUT_MS;
    const maxBuffer = deps.maxOutputBytes ?? MAX_HOOK_OUTPUT_BYTES;

    const result: KnowledgeHookRunResult = deps.runSubprocess
      ? deps.runSubprocess(bunPath, argv, {
          env: childEnv,
          timeout,
          maxBuffer,
          shell: false,
          encoding: "utf8",
        })
      : (() => {
          const r = spawnSync(bunPath, argv, {
            env: childEnv,
            timeout,
            maxBuffer,
            shell: false,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          });
          return {
            status: r.status,
            stdout: typeof r.stdout === "string" ? r.stdout : "",
            ...(r.error !== undefined ? { error: r.error } : {}),
          };
        })();

    if (result.error !== undefined || result.status !== 0) {
      return null;
    }
    const trimmed = result.stdout.trim();
    if (!trimmed || Buffer.byteLength(trimmed, "utf8") > maxBuffer) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function buildSessionKnowledgeContext(input: {
  cwd: string;
  reader?: "claude" | "codex" | "agy";
  env?: Readonly<Record<string, string | undefined>>;
  deps?: KnowledgeHookDeps;
}): string | null {
  if (typeof input.cwd !== "string" || input.cwd.trim() === "") {
    return null;
  }
  return invokeKnowledgeHook(
    ["session-start", "--reader", input.reader ?? "claude", "--cwd", input.cwd],
    {
      ...(input.deps ?? {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
    },
  );
}
