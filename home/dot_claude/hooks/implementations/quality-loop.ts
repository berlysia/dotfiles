#!/usr/bin/env -S bun run --silent

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { defineHook } from "cc-hooks-ts";
import { logQuality } from "../lib/centralized-logging.ts";
import { runCustomRules } from "../lib/custom-rules.ts";
import {
  evaluateQualityResult,
  type QualityExecution,
  type QualityResult,
} from "../lib/quality-result.ts";
import "../types/tool-schemas.ts";

/**
 * PostToolUse quality feedback loop
 *
 * Runs linters/formatters on edited files and injects errors as additionalContext.
 * This implements the "deterministic quality feedback loop" pattern from
 * Harness Engineering best practices.
 */

const FILE_TOOL_NAMES = new Set(["Write", "Edit", "MultiEdit"]);

interface LintResult {
  tool: string;
  output: string;
  exitCode: number;
}

export interface DetailedLintResult {
  quality: QualityResult;
  diagnostic: LintResult | null;
}

export interface QualityRuntime {
  execute(
    command: string,
    args: string[],
    options: { cwd?: string; timeout: number },
  ): void;
  readHash(filePath: string): string | null;
  binRoots?(root: string): string[];
}

const MAX_VERSION_BYTES = 16 * 1024 * 1024;

const defaultRuntime: QualityRuntime = {
  execute(command, args, options) {
    execFileSync(command, args, {
      ...options,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  },
  readHash(filePath) {
    let fd: number | undefined;
    try {
      fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_VERSION_BYTES) return null;
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(64 * 1024);
      let total = 0;
      for (;;) {
        const bytes = readSync(fd, buffer, 0, buffer.length, null);
        if (bytes === 0) return hash.digest("hex");
        total += bytes;
        if (total > MAX_VERSION_BYTES) return null;
        hash.update(buffer.subarray(0, bytes));
      }
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  },
};

function readHash(runtime: QualityRuntime, filePath: string): string | null {
  try {
    return runtime.readHash(filePath);
  } catch {
    // Missing version facts must not skip the existing check or its diagnostic.
    return null;
  }
}

interface ExecutionError {
  status?: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  code?: string;
  signal?: string | null;
}

function failedExecution(error: ExecutionError): QualityExecution {
  if (
    error.code === "ETIMEDOUT" ||
    (typeof error.status !== "number" && !error.signal)
  ) {
    return { status: "unavailable" };
  }
  return { status: "exited", exitCode: error.status ?? null };
}

function unchecked(kind: "format" | "lint"): DetailedLintResult {
  return {
    quality: evaluateQualityResult({
      kind,
      beforeHash: null,
      afterHash: null,
      execution: { status: "not-run" },
    }),
    diagnostic: null,
  };
}

function getFilePath(
  tool_name: string,
  tool_input: Record<string, unknown>,
): string | null {
  if (!FILE_TOOL_NAMES.has(tool_name)) return null;
  const filePath =
    (tool_input.file_path as string) || (tool_input.path as string);
  return filePath || null;
}

export function isInsideRepo(filePath: string, repoRoot: string): boolean {
  try {
    const resolved = realpathSync(resolve(filePath));
    const root = realpathSync(repoRoot);
    return resolved.startsWith(root + sep);
  } catch {
    return false;
  }
}

/** Repo root of the edited file (not of the hook process's cwd). */
export function findRepoRoot(filePath: string): string | null {
  try {
    const dir = dirname(realpathSync(resolve(filePath)));
    return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Roots whose node_modules/.bin may be searched: the repo root and, when the
 * root is a linked worktree, the parent repo root. Nothing above them.
 */
export function findBinRoots(root: string): string[] {
  const roots = [root];
  try {
    const common = execFileSync(
      "git",
      ["-C", root, "rev-parse", "--git-common-dir"],
      { encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const commonDir = resolve(root, common);
    if (basename(commonDir) === ".git") {
      const parent = dirname(commonDir);
      if (parent !== root) roots.push(parent);
    }
  } catch {
    // not a git repo or git unavailable: root only
  }
  return roots;
}

export function findLocalBin(roots: string[], tool: string): string | null {
  for (const r of roots) {
    const candidate = join(r, "node_modules", ".bin", tool);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export type FormatterName = "oxfmt" | "biome" | "prettier";

function hasAny(root: string, names: string[]): boolean {
  return names.some((n) => existsSync(join(root, n)));
}

function hasPrettierKeyInPackageJson(root: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
    return (
      typeof pkg === "object" && pkg !== null && "prettier" in (pkg as object)
    );
  } catch {
    return false;
  }
}

/** Formatters configured at the repo root, in priority order oxfmt > biome > prettier. */
export function detectFormatters(root: string): FormatterName[] {
  const found: FormatterName[] = [];
  if (hasAny(root, [".oxfmtrc.json", ".oxfmtrc.jsonc"])) found.push("oxfmt");
  if (hasAny(root, ["biome.json", "biome.jsonc"])) found.push("biome");
  let prettier = hasPrettierKeyInPackageJson(root);
  if (!prettier) {
    try {
      prettier = readdirSync(root).some(
        (n) => n.startsWith(".prettierrc") || n.startsWith("prettier.config."),
      );
    } catch {
      prettier = false;
    }
  }
  if (prettier) found.push("prettier");
  return found;
}

const COMMON_FORMAT_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".json",
  ".jsonc",
]);
const YAML_EXTS = new Set([".yaml", ".yml"]);

export function isFormattable(tool: FormatterName, filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  if (COMMON_FORMAT_EXTS.has(ext)) return true;
  return YAML_EXTS.has(ext) && tool !== "biome";
}

export function formatArgs(
  tool: FormatterName,
  file: string,
  root: string,
): string[] {
  switch (tool) {
    case "oxfmt":
      return existsSync(join(root, ".oxfmtignore"))
        ? ["--write", "--ignore-path", ".oxfmtignore", file]
        : ["--write", file];
    case "prettier":
      return ["--write", "--ignore-unknown", file];
    case "biome":
      return ["format", "--write", "--no-errors-on-unmatched", file];
  }
}

const OXFMT_EXCLUDED_MESSAGE = "Expected at least one target file";
const STDERR_LIMIT = 300;

export function runFormat(
  filePath: string,
  root: string,
  timeoutMs = 10_000,
): LintResult | null {
  return runFormatDetailed(filePath, root, timeoutMs).diagnostic;
}

export function runFormatDetailed(
  filePath: string,
  root: string,
  timeoutMs = 10_000,
  runtime: QualityRuntime = defaultRuntime,
): DetailedLintResult {
  const candidates = detectFormatters(root).filter((t) =>
    isFormattable(t, filePath),
  );
  if (candidates.length === 0) return unchecked("format");

  const roots = runtime.binRoots?.(root) ?? findBinRoots(root);
  let tool: FormatterName | undefined;
  let bin: string | null = null;
  for (const c of candidates) {
    bin = findLocalBin(roots, c);
    if (bin) {
      tool = c;
      break;
    }
  }
  if (!tool || !bin) {
    const first = candidates[0];
    return {
      quality: evaluateQualityResult({
        kind: "format",
        beforeHash: null,
        afterHash: null,
        execution: { status: "unavailable" },
      }),
      diagnostic: {
        tool: "formatter",
        output: `${first} is configured but not installed (node_modules/.bin/${first} not found)`,
        exitCode: 1,
      },
    };
  }

  const beforeHash = readHash(runtime, filePath);
  try {
    runtime.execute(bin, formatArgs(tool, resolve(filePath), root), {
      cwd: root,
      timeout: timeoutMs,
    });
    return {
      quality: evaluateQualityResult({
        kind: "format",
        beforeHash,
        afterHash: readHash(runtime, filePath),
        execution: { status: "exited", exitCode: 0 },
      }),
      diagnostic: null,
    };
  } catch (error: unknown) {
    const err = (error ?? {}) as ExecutionError;
    const stderr = String(err.stderr ?? "");
    // oxfmt reports a file excluded by the config as exit 2 with this message;
    // any other exit 2 (e.g. a config parse error) is a real failure.
    if (
      tool === "oxfmt" &&
      err.status === 2 &&
      stderr.includes(OXFMT_EXCLUDED_MESSAGE)
    ) {
      return {
        quality: evaluateQualityResult({
          kind: "format",
          beforeHash: null,
          afterHash: null,
          execution: { status: "excluded" },
        }),
        diagnostic: null,
      };
    }
    let detail = stderr.replace(/\s+/g, " ").trim();
    if (!detail) {
      detail =
        err.code === "ETIMEDOUT"
          ? `timed out after ${timeoutMs}ms`
          : `exit ${err.status ?? "unknown"}`;
    }
    return {
      quality: evaluateQualityResult({
        kind: "format",
        beforeHash,
        afterHash: readHash(runtime, filePath),
        execution: failedExecution(err),
      }),
      diagnostic: {
        tool: "formatter",
        output: `${tool} failed: ${detail.slice(0, STDERR_LIMIT)}`,
        exitCode: err.status || 1,
      },
    };
  }
}

function runCommandLint(
  tool: string,
  command: string | null,
  filePath: string,
  options: { cwd?: string; timeout: number },
  runtime: QualityRuntime,
  args: string[],
): DetailedLintResult {
  if (!command) {
    return {
      quality: evaluateQualityResult({
        kind: "lint",
        beforeHash: null,
        afterHash: null,
        execution: { status: "unavailable" },
      }),
      diagnostic: null,
    };
  }
  const beforeHash = readHash(runtime, filePath);
  let execution: QualityExecution = { status: "exited", exitCode: 0 };
  let diagnostic: LintResult | null = null;
  try {
    runtime.execute(command, args, options);
  } catch (error: unknown) {
    const err = (error ?? {}) as ExecutionError;
    execution = failedExecution(err);
    const output = String(err.stdout ?? "") + String(err.stderr ?? "");
    if (output.trim()) {
      diagnostic = { tool, output: output.trim(), exitCode: err.status || 1 };
    } else if (
      tool === "shellcheck" &&
      (err.code === "ENOENT" || err.code === "EACCES")
    ) {
      diagnostic = {
        tool,
        output:
          err.code === "ENOENT"
            ? "shellcheck: not found"
            : "shellcheck: permission denied",
        exitCode: 1,
      };
    }
  }
  return {
    quality: evaluateQualityResult({
      kind: "lint",
      beforeHash,
      afterHash: readHash(runtime, filePath),
      execution,
    }),
    diagnostic,
  };
}

function runOxlint(
  filePath: string,
  repoRoot: string,
  runtime: QualityRuntime,
): DetailedLintResult {
  const bin = findLocalBin(
    runtime.binRoots?.(repoRoot) ?? findBinRoots(repoRoot),
    "oxlint",
  );
  return runCommandLint(
    "oxlint",
    bin,
    filePath,
    { cwd: repoRoot, timeout: 10000 },
    runtime,
    [resolve(filePath)],
  );
}

function runShellcheck(
  filePath: string,
  runtime: QualityRuntime,
): DetailedLintResult {
  return runCommandLint(
    "shellcheck",
    "shellcheck",
    filePath,
    { timeout: 10000 },
    runtime,
    ["--severity=warning", resolve(filePath)],
  );
}

function runCustomLint(
  filePath: string,
  runtime: QualityRuntime,
): DetailedLintResult {
  const beforeHash = readHash(runtime, filePath);
  let diagnostic: LintResult | null = null;
  let execution: QualityExecution;
  try {
    const resolved = resolve(filePath);
    const content = readFileSync(resolved, "utf-8");
    const output = runCustomRules(resolved, content);
    if (output) {
      diagnostic = { tool: "custom-rules", output, exitCode: 1 };
    }
    execution = { status: "exited", exitCode: output ? 1 : 0 };
  } catch {
    execution = { status: "unavailable" };
  }
  return {
    quality: evaluateQualityResult({
      kind: "lint",
      beforeHash,
      afterHash: readHash(runtime, filePath),
      execution,
    }),
    diagnostic,
  };
}

export function getLinters(
  filePath: string,
  repoRoot: string,
): (() => LintResult | null)[] {
  return getDetailedLinters(filePath, repoRoot).map(
    (run) => () => run().diagnostic,
  );
}

export function getDetailedLinters(
  filePath: string,
  repoRoot: string,
  runtime: QualityRuntime = defaultRuntime,
): (() => DetailedLintResult)[] {
  const ext = extname(filePath).toLowerCase();

  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".js":
    case ".jsx":
      return [
        () => runFormatDetailed(filePath, repoRoot, 10000, runtime),
        () => runOxlint(filePath, repoRoot, runtime),
      ];
    case ".mjs":
    case ".cjs":
    case ".mts":
    case ".cts":
      return [() => runFormatDetailed(filePath, repoRoot, 10000, runtime)];
    case ".json":
    case ".jsonc":
    case ".yaml":
    case ".yml":
      return [() => runFormatDetailed(filePath, repoRoot, 10000, runtime)];
    case ".sh":
      return [
        () => runShellcheck(filePath, runtime),
        () => runCustomLint(filePath, runtime),
      ];
    case ".tmpl":
      return [() => runCustomLint(filePath, runtime)];
    default:
      return [];
  }
}

const hook = defineHook({
  trigger: { PostToolUse: true },
  run: (context) => {
    const { tool_name, tool_input, session_id } = context.input;

    try {
      const filePath = getFilePath(
        tool_name,
        tool_input as Record<string, unknown>,
      );
      if (!filePath) return context.success({});

      // Only lint files that exist (Write creates new files, but file may have been deleted)
      if (!existsSync(filePath)) return context.success({});

      const repoRoot = findRepoRoot(filePath);
      if (!repoRoot) return context.success({});

      // Only lint files inside the repository
      if (!isInsideRepo(filePath, repoRoot)) return context.success({});

      const linters = getDetailedLinters(filePath, repoRoot);
      if (linters.length === 0) return context.success({});

      const errors: string[] = [];
      for (const runLinter of linters) {
        const { diagnostic: result } = runLinter();
        if (result) {
          errors.push(`[${result.tool}] ${result.output}`);
          logQuality(
            "quality-loop",
            result.tool,
            result.output,
            session_id,
            filePath,
          );
        }
      }

      if (errors.length > 0) {
        const head = errors.join("\n").split("\n").slice(0, 30).join("\n");
        return context.json({
          event: "PostToolUse",
          output: {
            hookSpecificOutput: {
              hookEventName: "PostToolUse" as const,
              additionalContext: `Quality loop found issues in ${filePath}:\n${head}`,
            },
          },
        });
      }

      return context.success({});
    } catch (error) {
      // Never block on quality loop errors
      console.error(`Quality loop error: ${error}`);
      return context.success({});
    }
  },
});

export default hook;

if (import.meta.main) {
  const { runHook } = await import("cc-hooks-ts");
  await runHook(hook);
}
