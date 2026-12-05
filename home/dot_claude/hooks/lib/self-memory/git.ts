import { spawnSync } from "node:child_process";

// self-memory が使う git の呼び出し。子プロセスには決まった変数だけを渡し、
// GIT_DIR・GIT_WORK_TREE・GIT_CONFIG_* などで読む先を差し替えられないようにする

const ALLOWED_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"] as const;

export function childEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWED_ENV) {
    const value = env[key];
    if (typeof value === "string") out[key] = value;
  }
  // 端末から認証を聞かない（hook や非対話で止まらないように）
  out["GIT_TERMINAL_PROMPT"] = "0";
  return out;
}

// 利用者が打つ CLI の fetch・push・commit 用。認証（ssh-agent・proxy・credential の設定）は
// 引き継ぎ、読む repo を差し替える変数だけを落とす
const REDIRECTING_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

export function networkEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env))
    if (typeof value === "string" && !REDIRECTING_ENV.has(key))
      out[key] = value;
  out["GIT_TERMINAL_PROMPT"] = "0";
  return out;
}

export type GitResult = { ok: boolean; stdout: Buffer; stderr: string };

export type Deadline = { at: number };

export const deadlineAfter = (ms: number, now = Date.now()): Deadline => ({
  at: now + ms,
});

export type RunGitFn = (
  args: readonly string[],
  options: {
    cwd: string;
    input?: Buffer | string;
    timeoutMs: number;
    // 既定は strict（hook の読み取り）。network は利用者が打つ CLI の fetch・push 用
    env?: "strict" | "network";
  },
) => GitResult;

export const spawnGit: RunGitFn = (args, options) => {
  const result = spawnSync("git", [...args], {
    cwd: options.cwd,
    env: options.env === "network" ? networkEnv() : childEnv(),
    input: options.input,
    timeout: options.timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    shell: false,
  });
  return {
    ok: result.status === 0 && result.error === undefined,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr?.toString("utf8") ?? "",
  };
};

// 締め切りを共有して呼ぶ。残りが無ければ呼ばずに失敗を返す
export function gitWithin(
  run: RunGitFn,
  deadline: Deadline,
  args: readonly string[],
  options: { cwd: string; input?: Buffer | string },
  now: () => number = Date.now,
): GitResult {
  const remaining = deadline.at - now();
  if (remaining <= 0)
    return { ok: false, stdout: Buffer.alloc(0), stderr: "deadline" };
  return run(args, { ...options, timeoutMs: remaining });
}
