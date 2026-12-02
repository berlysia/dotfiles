import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { deriveRepoKeyFromGitOutputs } from "../core/repo-key.ts";
import { KnowledgeError, type RunGit } from "../core/types.ts";

const ENV_ALLOW = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER"] as const;

export const VAULT_GIT_AUTHOR = [
  "-c",
  "user.name=agent-knowledge",
  "-c",
  "user.email=agent-knowledge@localhost",
] as const;

function buildIsolatedGitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOW) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // Always isolate global and system git configs, optional locks, and prompts
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function createRunGit(timeoutMs = 5_000): RunGit {
  return (args, cwd) => {
    try {
      const out = execFileSync(
        "git",
        [
          "--literal-pathspecs",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgsign=false",
          ...args,
        ],
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          env: buildIsolatedGitEnv(),
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      return { ok: true, stdout: out.toString("utf8").trimEnd() };
    } catch (error) {
      const status = (error as { status?: number | null }).status;
      return { ok: false, status: typeof status === "number" ? status : null };
    }
  };
}

export const defaultRunGit: RunGit = createRunGit(5_000);

export function vaultGitArgs(
  vaultDir: string,
  args: readonly string[],
): string[] {
  return [
    "--git-dir",
    join(vaultDir, ".git"),
    "--work-tree",
    vaultDir,
    ...args,
  ];
}

export function runVaultGitOrThrow(
  runGit: RunGit,
  vaultDir: string,
  args: readonly string[],
  action: string,
): string {
  const res = runGit(vaultGitArgs(vaultDir, args), vaultDir);
  if (!res.ok) {
    throw new KnowledgeError(
      2,
      "git-failed",
      `Git command failed during ${action} (status ${String(res.status)})`,
    );
  }
  return res.stdout;
}

export function readVaultHeadSha(runGit: RunGit, vaultDir: string): string {
  return runVaultGitOrThrow(
    runGit,
    vaultDir,
    ["rev-parse", "--verify", "--end-of-options", "HEAD"],
    "read HEAD",
  ).trim();
}

export function resolveRepoKey(cwd: string, runGit: RunGit): string | null {
  const common = runGit(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    cwd,
  );
  if (!common.ok || common.stdout === "") return null;
  let commonReal: string;
  try {
    commonReal = realpathSync(common.stdout);
  } catch {
    return null;
  }
  const origin = runGit(["config", "--get", "remote.origin.url"], cwd);
  const originUrl = origin.ok ? origin.stdout : null;
  return deriveRepoKeyFromGitOutputs(commonReal, originUrl);
}
