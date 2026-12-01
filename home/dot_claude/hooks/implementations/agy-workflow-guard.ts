#!/usr/bin/env -S bun run --silent

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { passwdHome } from "../lib/delivery-policy.ts";
import { prepareDenyInput } from "../lib/deny-input.ts";
import { isUnderRoot } from "../lib/path-containment.ts";
import { expandTilde } from "../lib/path-utils.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { spellWorktreeTmp } from "../lib/shared-tmp.ts";
import {
  AGY_APPROVAL_CONSUMED,
  APPROVALS_LOG,
  isApprovalShapedPrompt,
} from "../lib/workflow-approval.ts";
import { DELEGATION_USES_LOG } from "../lib/workflow-audit-log.ts";
import { CASM_REQUESTS, CASM_RUNS } from "../lib/workflow-casm-names.ts";
import { resolveWithMissingTail } from "../lib/workflow-fs.ts";
import { LENIENT_APPROVED_LINE } from "../lib/workflow-marker.ts";

const MAX_STDIN_BYTES = 1024 * 1024;
const STDIN_WATCHDOG_MS = 5000;

const PROTECTED_LEDGER_NAMES = new Set<string>([
  APPROVALS_LOG,
  AGY_APPROVAL_CONSUMED,
  "test-evidence.log",
  "reviewer-runs.log",
  "reviewer-runs.codex.jsonl",
  CASM_RUNS,
  CASM_REQUESTS,
  DELEGATION_USES_LOG,
]);

const PROTECTED_TRANSCRIPT_BASENAMES = new Set<string>([
  "transcript.jsonl",
  "transcript_full.jsonl",
]);

const INLINE_SHELL_NAMES = new Set<string>(["bash", "sh", "zsh", "dash"]);
const ENV_VALUE_FLAGS = new Set<string>([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-S",
]);
const INTERPRETER_NAMES = new Set<string>([
  "python",
  "python3",
  "node",
  "bun",
  "ruby",
  "perl",
]);
const MUTATING_FILE_CMDS = new Set<string>([
  "tee",
  "cp",
  "mv",
  "rm",
  "ln",
  "install",
  "truncate",
  "dd",
  "touch",
  "sed",
  "chmod",
  "chown",
]);
const WORKFLOW_DOC_BASENAME = /^(spec|plan|plan-[1-9][0-9]*)\.md$/i;
const MAX_SHELL_DEPTH = 2;

export interface AgyPreToolUseInput {
  toolCall?: {
    id?: unknown;
    name?: unknown;
    args?: unknown;
  };
  stepIdx?: unknown;
  conversationId?: unknown;
  workspacePaths?: unknown;
  transcriptPath?: unknown;
  artifactDirectoryPath?: unknown;
  modelName?: unknown;
  lastUserInput?: unknown;
  hookEventName?: unknown;
  cwd?: unknown;
}

export interface AgyPreToolUseOutput {
  decision: "allow" | "deny" | "ask" | "force_ask";
  reason?: string;
}

export interface AgyWorkflowGuardDeps {
  env?: Record<string, string | undefined>;
  passwdHomeDir?: string | null;
  readFile?: (path: string) => string | null;
  exists?: (path: string) => boolean;
}

function allow(): AgyPreToolUseOutput {
  return { decision: "allow" };
}

function deny(reason: string): AgyPreToolUseOutput {
  return { decision: "deny", reason };
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function resolveGuardCwd(input: AgyPreToolUseInput): string {
  const candidates: string[] = [];
  if (typeof input.cwd === "string" && isAbsolute(input.cwd)) {
    candidates.push(input.cwd);
  }
  if (Array.isArray(input.workspacePaths)) {
    for (const entry of input.workspacePaths) {
      if (typeof entry === "string" && isAbsolute(entry)) {
        candidates.push(entry);
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isDirectory()) {
        return resolve(candidate);
      }
    } catch {
      // Ignore nonexistent directories and continue fallback search.
    }
  }
  if (typeof input.cwd === "string" && input.cwd.length > 0) {
    return resolve(input.cwd);
  }
  return process.cwd();
}

function resolveProjectRoots(input: AgyPreToolUseInput, cwd: string): string[] {
  const roots = new Set<string>([cwd]);
  if (Array.isArray(input.workspacePaths)) {
    for (const entry of input.workspacePaths) {
      if (typeof entry !== "string" || !isAbsolute(entry)) continue;
      const resolved = resolve(entry);
      try {
        if (statSync(resolved).isDirectory()) {
          roots.add(resolved);
        }
      } catch {
        // Ignore nonexistent workspace paths.
      }
    }
  }
  return [...roots];
}

function resolveTargetVariants(
  rawPath: string,
  cwd: string,
  projectRoots: readonly string[],
): string[] {
  const expanded = expandTilde(rawPath);
  const abs = resolve(cwd, expanded);
  const variants = new Set<string>([abs]);
  const realTail = resolveWithMissingTail(abs);
  if (realTail !== null) {
    variants.add(realTail);
  }
  for (const projectRoot of projectRoots) {
    const shared = spellWorktreeTmp(abs, projectRoot);
    if (shared !== null) {
      variants.add(shared);
      const sharedReal = resolveWithMissingTail(shared);
      if (sharedReal !== null) {
        variants.add(sharedReal);
      }
    }
  }
  return [...variants];
}

function collectHomeTargets(
  env: Record<string, string | undefined>,
  passwdHomeDir: string | null,
): string[] {
  const homes = new Set<string>();
  if (passwdHomeDir !== null && passwdHomeDir.length > 0) {
    homes.add(passwdHomeDir);
  }
  if (typeof env.HOME === "string" && env.HOME.length > 0) {
    homes.add(env.HOME);
  }

  const protectedRelatives = [
    ".gemini/config/hooks.json",
    ".local/bin/workflow-approve",
    ".claude/hooks/cli/workflow-approve.ts",
    ".claude/hooks/implementations/agy-approval-recorder.ts",
    ".claude/hooks/implementations/agy-workflow-guard.ts",
  ];

  const targets = new Set<string>();
  for (const home of homes) {
    for (const rel of protectedRelatives) {
      const joined = resolve(home, rel);
      targets.add(joined);
      const realTail = resolveWithMissingTail(joined);
      if (realTail !== null) {
        targets.add(realTail);
      }
    }
  }
  return [...targets];
}

function collectTranscriptTargets(input: AgyPreToolUseInput): string[] {
  const targets = new Set<string>();
  const addFileAndVariants = (raw: string) => {
    const abs = resolve(raw);
    targets.add(abs);
    const real = resolveWithMissingTail(abs);
    if (real !== null) {
      targets.add(real);
    }
  };
  if (
    typeof input.transcriptPath === "string" &&
    input.transcriptPath.length > 0
  ) {
    addFileAndVariants(input.transcriptPath);
    const dir = dirname(resolve(input.transcriptPath));
    for (const name of PROTECTED_TRANSCRIPT_BASENAMES) {
      addFileAndVariants(join(dir, name));
    }
  }
  if (
    typeof input.artifactDirectoryPath === "string" &&
    input.artifactDirectoryPath.length > 0
  ) {
    const logsDir = join(
      resolve(input.artifactDirectoryPath),
      ".system_generated",
      "logs",
    );
    for (const name of PROTECTED_TRANSCRIPT_BASENAMES) {
      addFileAndVariants(join(logsDir, name));
    }
  }
  return [...targets];
}

function countApprovedLines(text: string): number {
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (LENIENT_APPROVED_LINE.test(line)) {
      count += 1;
    }
  }
  return count;
}

function findProtectedWriteReason(
  rawPath: string,
  cwd: string,
  projectRoots: readonly string[],
  input: AgyPreToolUseInput,
  deps: Required<AgyWorkflowGuardDeps>,
): string | null {
  const targetVariants = resolveTargetVariants(rawPath, cwd, projectRoots);

  for (const projectRoot of projectRoots) {
    const sessionsDirRaw = resolve(projectRoot, ".tmp", "sessions");
    const sessionsDirReal =
      resolveWithMissingTail(sessionsDirRaw) ?? sessionsDirRaw;

    for (const target of targetVariants) {
      const base = basename(target).toLowerCase();
      if (
        PROTECTED_LEDGER_NAMES.has(base) &&
        (isUnderRoot(target, sessionsDirRaw) ||
          isUnderRoot(target, sessionsDirReal))
      ) {
        return `Protected Document Workflow ledger (${base}) cannot be modified by agent tools.`;
      }
    }
  }

  const transcriptTargets = new Set(collectTranscriptTargets(input));
  for (const target of targetVariants) {
    if (transcriptTargets.has(target)) {
      return `Transcript file (${basename(target)}) cannot be modified by agent tools.`;
    }
  }

  const protectedHomeFiles = new Set(
    collectHomeTargets(deps.env, deps.passwdHomeDir),
  );
  for (const target of targetVariants) {
    if (protectedHomeFiles.has(target)) {
      return `Protected Antigravity approval hook or guard target (${target}) cannot be modified by agent tools.`;
    }
  }

  return null;
}

function checkMarkdownApprovalFlip(
  args: Record<string, unknown>,
  isEdit: boolean,
  cwd: string,
  projectRoots: readonly string[],
  deps: Required<AgyWorkflowGuardDeps>,
): string | null {
  if (typeof args.Path !== "string" || args.Path.length === 0) {
    return null;
  }
  const targetVariants = resolveTargetVariants(args.Path, cwd, projectRoots);
  const isSessionMarkdown = projectRoots.some((projectRoot) => {
    const sessionsDirRaw = resolve(projectRoot, ".tmp", "sessions");
    const sessionsDirReal =
      resolveWithMissingTail(sessionsDirRaw) ?? sessionsDirRaw;
    return targetVariants.some(
      (target) =>
        (isUnderRoot(target, sessionsDirRaw) ||
          isUnderRoot(target, sessionsDirReal)) &&
        basename(target).toLowerCase().endsWith(".md"),
    );
  });
  if (!isSessionMarkdown) {
    return null;
  }

  const primaryTarget = targetVariants[0];
  const existing =
    primaryTarget !== undefined && deps.exists(primaryTarget)
      ? (deps.readFile(primaryTarget) ?? "")
      : "";

  if (!isEdit) {
    const content = typeof args.Content === "string" ? args.Content : "";
    const append = args.Append === true;
    const nextText = append ? `${existing}${content}` : content;
    if (countApprovedLines(nextText) > countApprovedLines(existing)) {
      return `Writing an approved status line into ${basename(args.Path)} is refused (DW-13); approvals must be recorded via PreInvocation chat approval or workflow-approve.`;
    }
    return null;
  }

  const targetStr = typeof args.Target === "string" ? args.Target : "";
  const replacementStr =
    typeof args.Replacement === "string" ? args.Replacement : "";
  if (targetStr.length === 0) {
    return countApprovedLines(replacementStr) > 0
      ? `Editing an approved status line into ${basename(args.Path)} is refused (DW-13).`
      : null;
  }

  if (existing.includes(targetStr)) {
    const nextText = existing.split(targetStr).join(replacementStr);
    if (countApprovedLines(nextText) > countApprovedLines(existing)) {
      return `Editing an approved status line into ${basename(args.Path)} is refused (DW-13); approvals must be recorded via PreInvocation chat approval or workflow-approve.`;
    }
    return null;
  }

  if (countApprovedLines(replacementStr) > countApprovedLines(targetStr)) {
    return `Editing an approved status line into ${basename(args.Path)} is refused (DW-13).`;
  }
  return null;
}

function splitShellWords(cmd: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escapeNext = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === undefined) break;

    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escapeNext = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    words.push(current);
  }
  return words;
}

function isEnvAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function unwrapCommandWords(words: string[]): {
  cmdName: string;
  cmdPath: string;
  args: string[];
} | null {
  let idx = 0;
  while (idx < words.length) {
    const word = words[idx];
    if (word === undefined) break;
    if (isEnvAssignment(word)) {
      idx += 1;
      continue;
    }
    const base = basename(word);
    if (base === "env") {
      idx += 1;
      while (idx < words.length) {
        const w = words[idx];
        if (w === undefined) break;
        if (w === "--") {
          idx += 1;
          break;
        }
        if (ENV_VALUE_FLAGS.has(w)) {
          idx += 2;
          continue;
        }
        if (w.startsWith("-")) {
          idx += 1;
          continue;
        }
        if (isEnvAssignment(w)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (
      base === "command" ||
      base === "exec" ||
      base === "nohup" ||
      base === "timeout"
    ) {
      idx += 1;
      if (base === "timeout") {
        while (idx < words.length && words[idx]?.startsWith("-")) {
          idx += 1;
        }
        if (idx < words.length) {
          idx += 1;
        }
      }
      while (idx < words.length && words[idx]?.startsWith("-")) {
        idx += 1;
      }
      continue;
    }
    return {
      cmdName: base,
      cmdPath: word,
      args: words.slice(idx + 1),
    };
  }
  return null;
}

function extractInlineScript(words: string[]): string | null {
  const parsed = unwrapCommandWords(words);
  if (parsed === null) {
    return null;
  }
  if (parsed.cmdName === "eval") {
    const joined = parsed.args.join(" ").trim();
    return joined.length > 0 ? joined : null;
  }
  if (INLINE_SHELL_NAMES.has(parsed.cmdName) || parsed.cmdName === "script") {
    for (let i = 0; i < parsed.args.length; i += 1) {
      const arg = parsed.args[i];
      if (arg === undefined) continue;
      if (arg === "--") break;
      if (arg.startsWith("--command=")) {
        return arg.slice("--command=".length);
      }
      if (
        arg === "--command" ||
        arg === "-c" ||
        /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)
      ) {
        return parsed.args[i + 1] ?? null;
      }
      const inlineFlagMatch = /^-[a-zA-Z]*c(.+)$/.exec(arg);
      if (inlineFlagMatch !== null && inlineFlagMatch[1] !== undefined) {
        return inlineFlagMatch[1];
      }
    }
  }
  return null;
}

function isWorkflowApproveInvocation(words: string[]): boolean {
  const parsed = unwrapCommandWords(words);
  if (parsed === null) return false;
  if (parsed.cmdName === "workflow-approve") {
    return true;
  }
  if (parsed.cmdName === "bun" || parsed.cmdName === "bunx") {
    return parsed.args.some(
      (arg) =>
        arg === "workflow-approve.ts" ||
        arg.endsWith("/workflow-approve.ts") ||
        arg.endsWith("/workflow-approve"),
    );
  }
  if (
    parsed.cmdPath.endsWith("/workflow-approve") ||
    parsed.cmdPath.endsWith("/workflow-approve.ts")
  ) {
    return true;
  }
  return false;
}

function extractRedirectionTargets(command: string): string[] {
  const targets: string[] = [];
  const regex =
    /(?:[0-9&]*>>?\|?|<>\s*)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(command)) !== null) {
    const target = match[1] ?? match[2] ?? match[3];
    if (target !== undefined && target.length > 0) {
      targets.push(target);
    }
  }
  return targets;
}

function hasProtectedPathToken(
  token: string,
  cwd: string,
  projectRoots: readonly string[],
  input: AgyPreToolUseInput,
  deps: Required<AgyWorkflowGuardDeps>,
): string | null {
  const lowerBase = basename(token).toLowerCase();
  if (PROTECTED_LEDGER_NAMES.has(lowerBase)) {
    if (
      token === lowerBase ||
      token.includes("sessions") ||
      token.includes(".tmp")
    ) {
      return `Protected ledger (${lowerBase})`;
    }
  }
  if (PROTECTED_TRANSCRIPT_BASENAMES.has(lowerBase)) {
    return `Protected transcript (${lowerBase})`;
  }
  const directReason = findProtectedWriteReason(
    token,
    cwd,
    projectRoots,
    input,
    deps,
  );
  if (directReason !== null) {
    return directReason;
  }
  return null;
}

function checkInterpreterSnippet(
  command: string,
  words: string[],
  cwd: string,
  projectRoots: readonly string[],
  input: AgyPreToolUseInput,
  deps: Required<AgyWorkflowGuardDeps>,
): string | null {
  const parsed = unwrapCommandWords(words);
  if (parsed === null || !INTERPRETER_NAMES.has(parsed.cmdName)) {
    return null;
  }
  const lowerCmd = command.toLowerCase();
  if (lowerCmd.includes("workflow-approve")) {
    return "Running workflow-approve via script interpreter is refused.";
  }

  const protectedMentions: string[] = [
    ...PROTECTED_LEDGER_NAMES,
    ...PROTECTED_TRANSCRIPT_BASENAMES,
    "hooks.json",
  ];
  const mentioned = protectedMentions.find((name) =>
    lowerCmd.includes(name.toLowerCase()),
  );
  if (mentioned !== undefined) {
    const hasWriteHint =
      /\b(open|write|append|unlink|rename|replace|truncate|subprocess|spawn|exec|system|bun\.write|writefile|appendfile)\b/i.test(
        command,
      ) ||
      /['"][wa]\+?['"]/.test(command) ||
      />>?/.test(command);
    if (hasWriteHint) {
      return `Interpreter command attempting to modify or invoke protected target (${mentioned}) is refused.`;
    }
  }

  for (const arg of parsed.args) {
    if (
      (arg.includes("/") || arg.includes("~")) &&
      !arg.startsWith("-") &&
      arg.length > 2
    ) {
      const targetReason = findProtectedWriteReason(
        arg,
        cwd,
        projectRoots,
        input,
        deps,
      );
      if (
        targetReason !== null &&
        /\b(write|open|unlink|rename|replace)\b/i.test(command)
      ) {
        return targetReason;
      }
    }
  }

  return null;
}

async function inspectShellCommand(
  rawCommand: string,
  cwd: string,
  projectRoots: readonly string[],
  input: AgyPreToolUseInput,
  deps: Required<AgyWorkflowGuardDeps>,
  depth: number,
): Promise<string | null> {
  if (depth > MAX_SHELL_DEPTH) {
    return null;
  }

  const prep = await prepareDenyInput(rawCommand);
  const segments =
    prep.individualCommands.length > 0 ? prep.individualCommands : [rawCommand];

  for (const segment of segments) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) continue;

    const words = splitShellWords(trimmed);
    if (isWorkflowApproveInvocation(words)) {
      return "workflow-approve is restricted to interactive human terminals; agent execution is refused (DW-27).";
    }

    const inlineScript = extractInlineScript(words);
    if (inlineScript !== null) {
      const nestedReason = await inspectShellCommand(
        inlineScript,
        cwd,
        projectRoots,
        input,
        deps,
        depth + 1,
      );
      if (nestedReason !== null) {
        return nestedReason;
      }
    }

    const interpreterReason = checkInterpreterSnippet(
      trimmed,
      words,
      cwd,
      projectRoots,
      input,
      deps,
    );
    if (interpreterReason !== null) {
      return interpreterReason;
    }

    for (const redirTarget of extractRedirectionTargets(trimmed)) {
      const protectedReason = hasProtectedPathToken(
        redirTarget,
        cwd,
        projectRoots,
        input,
        deps,
      );
      if (protectedReason !== null) {
        return `Shell redirection targeting protected file is refused: ${protectedReason}`;
      }
      if (
        WORKFLOW_DOC_BASENAME.test(basename(redirTarget)) &&
        trimmed.includes("approved")
      ) {
        return `Shell redirection writing approval status to ${basename(redirTarget)} is refused (DW-13).`;
      }
    }

    const parsed = unwrapCommandWords(words);
    if (parsed !== null && MUTATING_FILE_CMDS.has(parsed.cmdName)) {
      for (const arg of parsed.args) {
        if (arg.startsWith("-")) continue;
        const protectedReason = hasProtectedPathToken(
          arg,
          cwd,
          projectRoots,
          input,
          deps,
        );
        if (protectedReason !== null) {
          return `Mutating command (${parsed.cmdName}) targeting protected file is refused: ${protectedReason}`;
        }
        if (
          parsed.cmdName === "sed" &&
          parsed.args.some((flag) => flag === "-i" || flag.startsWith("-i")) &&
          WORKFLOW_DOC_BASENAME.test(basename(arg)) &&
          trimmed.toLowerCase().includes("approved")
        ) {
          return `In-place sed editing approval status in ${basename(arg)} is refused (DW-13).`;
        }
      }
    }
  }

  // Catch top-level redirections that masked/unparsed chunks might leave behind
  for (const redirTarget of extractRedirectionTargets(rawCommand)) {
    const protectedReason = hasProtectedPathToken(
      redirTarget,
      cwd,
      projectRoots,
      input,
      deps,
    );
    if (protectedReason !== null) {
      return `Shell redirection targeting protected file is refused: ${protectedReason}`;
    }
  }

  return null;
}

export async function handleAgyPreToolUse(
  input: AgyPreToolUseInput,
  deps: AgyWorkflowGuardDeps = {},
): Promise<AgyPreToolUseOutput> {
  const resolvedDeps: Required<AgyWorkflowGuardDeps> = {
    env: deps.env ?? process.env,
    passwdHomeDir:
      deps.passwdHomeDir !== undefined ? deps.passwdHomeDir : passwdHome(),
    readFile: deps.readFile ?? defaultReadFile,
    exists: deps.exists ?? existsSync,
  };

  const toolName =
    typeof input.toolCall?.name === "string" ? input.toolCall.name : "";
  const rawArgs = input.toolCall?.args;
  const args: Record<string, unknown> =
    typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};

  if (
    toolName === "schedule" ||
    toolName === "invoke_subagent" ||
    toolName === "send_message"
  ) {
    const promptCandidate =
      toolName === "send_message" ? args.Message : args.Prompt;
    if (
      typeof promptCandidate === "string" &&
      isApprovalShapedPrompt(promptCandidate)
    ) {
      return deny(
        `Sending or scheduling an approval-shaped prompt via ${toolName} is refused (DW-15).`,
      );
    }
    return allow();
  }

  const cwd = resolveGuardCwd(input);
  const projectRoots = resolveProjectRoots(input, cwd);

  if (toolName === "write_file" || toolName === "edit_file") {
    if (typeof args.Path !== "string" || args.Path.length === 0) {
      return allow();
    }
    const protectedReason = findProtectedWriteReason(
      args.Path,
      cwd,
      projectRoots,
      input,
      resolvedDeps,
    );
    if (protectedReason !== null) {
      return deny(protectedReason);
    }
    const flipReason = checkMarkdownApprovalFlip(
      args,
      toolName === "edit_file",
      cwd,
      projectRoots,
      resolvedDeps,
    );
    if (flipReason !== null) {
      return deny(flipReason);
    }
    return allow();
  }

  if (toolName === "run_command") {
    const commandLine =
      typeof args.CommandLine === "string" ? args.CommandLine : "";
    if (commandLine.trim().length === 0) {
      return allow();
    }
    const shellReason = await inspectShellCommand(
      commandLine,
      cwd,
      projectRoots,
      input,
      resolvedDeps,
      0,
    );
    if (shellReason !== null) {
      return deny(shellReason);
    }
    return allow();
  }

  return allow();
}

export async function runAgyPreToolUseFailClosed(
  rawStdin: string,
  deps: AgyWorkflowGuardDeps = {},
): Promise<AgyPreToolUseOutput> {
  try {
    const parsed: unknown =
      rawStdin.trim().length > 0 ? JSON.parse(rawStdin) : {};
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return deny(
        "Antigravity workflow guard fail-closed: invalid JSON payload.",
      );
    }
    return await handleAgyPreToolUse(parsed as AgyPreToolUseInput, deps);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return deny(`Antigravity workflow guard fail-closed: ${detail}`);
  }
}

if (import.meta.main) {
  let output: AgyPreToolUseOutput;
  try {
    const stdinText = await readStdinLimited(
      MAX_STDIN_BYTES,
      STDIN_WATCHDOG_MS,
    );
    if (stdinText === null) {
      output = deny(
        "Antigravity workflow guard fail-closed: stdin unreadable or exceeded limit.",
      );
    } else {
      output = await runAgyPreToolUseFailClosed(stdinText);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    output = deny(`Antigravity workflow guard fail-closed: ${detail}`);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = 0;
}
