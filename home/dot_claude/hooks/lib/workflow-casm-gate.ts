import { basename, join, resolve } from "node:path";
import { prepareDenyInput } from "./deny-input.ts";
import { isUnderRoot } from "./path-containment.ts";
import { expandTilde } from "./path-utils.ts";
import { resolveWithMissingTail } from "./workflow-fs.ts";

/** Flags accepted by `casm spawn` that consume the following argument token. */
export const CASM_VALUE_FLAGS = new Set([
  "--board",
  "--cwd",
  "--device",
  "--effort",
  "--model",
  "--reply-timeout",
  "--request-id",
  "--timeout",
]);

/** Read-only flags accepted by `delegation launch` that consume one value token. */
export const DELEGATION_LAUNCH_READONLY_VALUE_FLAGS = new Set([
  "--agent",
  "--model",
  "--effort",
  "--brief-file",
  "--dir",
  "--board",
  "--out",
  "--timeout",
  "--stall-sec",
  "--session",
]);

/** Standalone informational flags permitted on raw `codex` while gate is closed. */
export const CODEX_INFO_FLAGS = new Set(["--help", "-h", "--version", "-V"]);

/** Shell binaries whose `-c` / `--command` / inline flags execute nested scripts. */
export const INLINE_SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash"]);

const WRAPPER_NAMES = new Set([
  "env",
  "command",
  "exec",
  "nohup",
  "builtin",
  "timeout",
  "sudo",
  "setsid",
  "nice",
  "time",
]);

const SUDO_VALUE_FLAGS = new Set([
  "-u",
  "-g",
  "-C",
  "-D",
  "-h",
  "-p",
  "-r",
  "-t",
  "-T",
  "-U",
  "-R",
  "--user",
  "--group",
  "--close-from",
  "--chdir",
  "--host",
  "--prompt",
  "--role",
  "--type",
  "--command-timeout",
  "--other-user",
  "--chroot",
]);

export type GateToken = { kind: "word" | "redirect"; value: string };

export type GateCommandAnalysis = {
  cmd: string;
  args: string[];
  envKeys: string[];
  hasEnvMod: boolean;
  hasWriteRedirection: boolean;
  envSplitScripts: string[];
};

export type GateContext = Pick<
  GateCommandAnalysis,
  "envKeys" | "hasEnvMod" | "hasWriteRedirection"
>;

/** Return true if a shell token has `NAME=VALUE` environment assignment syntax. */
export function isVariableAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

const REDIRECT_OPS = [
  "&>>",
  "<<<",
  "<<-",
  "&>",
  ">>",
  ">|",
  ">&",
  "<>",
  "<<",
  "<&",
  ">",
  "<",
];

const ANSI_SIMPLE_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  e: 27,
  E: 27,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
};

function readQuotedSegment(
  command: string,
  start: number,
  quote: "'" | '"',
  ansi: boolean,
): { text: string; nextIndex: number } {
  let text = "";
  let i = start;
  while (i < command.length && command[i] !== quote) {
    if (command[i] !== "\\" || (quote === "'" && !ansi)) {
      text += command[i++];
      continue;
    }
    i++;
    const e = command[i++] ?? "";
    if (!ansi) {
      if (quote === '"' && !["$", "`", '"', "\\", "\n"].includes(e)) {
        text += "\\";
      }
      if (e !== "\n") text += e;
      continue;
    }
    const simpleCode = ANSI_SIMPLE_ESCAPES[e];
    if (simpleCode !== undefined) {
      text += String.fromCodePoint(simpleCode);
      continue;
    }
    if (e === "c" && i < command.length) {
      text += String.fromCodePoint(command.charCodeAt(i++) & 31);
      continue;
    }
    const limit =
      e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : /[0-7]/.test(e) ? 3 : 0;
    if (limit) {
      let digits = /[0-7]/.test(e) && !["x", "u", "U"].includes(e) ? e : "";
      const pattern = digits ? /[0-7]/ : /[0-9a-fA-F]/;
      while (digits.length < limit) {
        const nextChar = command[i];
        if (nextChar === undefined || !pattern.test(nextChar)) break;
        digits += nextChar;
        i++;
      }
      const value = Number.parseInt(
        digits,
        pattern.source === "[0-7]" ? 8 : 16,
      );
      if (Number.isFinite(value) && value <= 0x10ffff) {
        text += String.fromCodePoint(value);
      } else {
        text += e + digits;
      }
      continue;
    }
    text += ["\\", "'", '"'].includes(e) ? e : `\\${e}`;
  }
  return { text, nextIndex: i < command.length ? i + 1 : i };
}

/** Tokenize a single shell command segment into decoded words and redirections. */
export function tokenizeShellForGate(command: string): GateToken[] {
  const tokens: GateToken[] = [];
  let word = "";
  let active = false;
  let plainDigits = true;
  const flush = () => {
    if (active) tokens.push({ kind: "word", value: word });
    word = "";
    active = false;
    plainDigits = true;
  };
  for (let i = 0; i < command.length;) {
    const c = command[i];
    if (c === undefined) break;
    if (/\s/.test(c)) {
      flush();
      i++;
      continue;
    }
    const op = REDIRECT_OPS.find((value) => command.startsWith(value, i));
    if (op) {
      if (active && plainDigits && /^\d+$/.test(word)) {
        word = "";
        active = false;
      } else {
        flush();
      }
      tokens.push({ kind: "redirect", value: op });
      i += op.length;
      continue;
    }
    if (c === "\\") {
      active = true;
      plainDigits = false;
      word += command[i + 1] ?? "";
      i += 2;
      continue;
    }
    const ansi = c === "$" && command[i + 1] === "'";
    const locale = c === "$" && command[i + 1] === '"';
    if (c === "'" || c === '"' || ansi || locale) {
      active = true;
      plainDigits = false;
      const quote: "'" | '"' = ansi ? "'" : locale || c === '"' ? '"' : "'";
      const chunk = readQuotedSegment(
        command,
        i + (ansi || locale ? 2 : 1),
        quote,
        ansi,
      );
      word += chunk.text;
      i = chunk.nextIndex;
      continue;
    }
    active = true;
    if (!/\d/.test(c)) plainDigits = false;
    word += c;
    i++;
  }
  flush();
  return tokens;
}

/** Strip redirections from decoded tokens and report if any write redirection appears. */
export function stripRedirectionsForGate(tokens: GateToken[]): {
  words: string[];
  hasWriteRedirection: boolean;
} {
  const words: string[] = [];
  let hasWriteRedirection = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (token.kind === "word") {
      words.push(token.value);
      continue;
    }
    const nextToken = tokens[i + 1];
    const target = nextToken?.kind === "word" ? nextToken.value : undefined;
    if (nextToken?.kind === "word") i += 1;
    if (
      [">", ">>", ">|", "&>", "&>>", "<>"].includes(token.value) ||
      (token.value === ">&" &&
        (target === undefined || !/^(?:\d+|-)$/.test(target)))
    ) {
      hasWriteRedirection = true;
    }
  }
  return { words, hasWriteRedirection };
}

function isWrapperValueFlag(name: string, arg: string): boolean {
  return (
    (name === "env" && ["-u", "--unset", "-C", "--chdir"].includes(arg)) ||
    (name === "sudo" && SUDO_VALUE_FLAGS.has(arg)) ||
    (name === "timeout" &&
      ["-k", "--kill-after", "-s", "--signal"].includes(arg)) ||
    (name === "exec" && arg === "-a") ||
    (name === "nice" && ["-n", "--adjustment"].includes(arg)) ||
    (name === "time" && ["-f", "--format", "-o", "--output"].includes(arg))
  );
}

/** Unwrap leading env assignments and supported command wrappers from words. */
export function parseCommandWithEnv(
  words: string[],
): Omit<GateCommandAnalysis, "hasWriteRedirection"> | null {
  const envKeys: string[] = [];
  const envSplitScripts: string[] = [];
  let index = 0;
  let hasEnvMod = false;
  const assignment = (value: string) => {
    envKeys.push(value.slice(0, value.indexOf("=")));
    hasEnvMod = true;
  };
  const result = (cmd: string) => ({
    cmd,
    args: words.slice(index + 1),
    envKeys,
    hasEnvMod,
    envSplitScripts,
  });

  while (index < words.length) {
    const token = words[index];
    if (token === undefined) {
      index++;
      continue;
    }
    if (isVariableAssignment(token)) {
      assignment(token);
      index++;
      continue;
    }
    const name = basename(token);
    if (!WRAPPER_NAMES.has(name)) {
      return result(token);
    }
    if (name === "command") {
      let j = index + 1;
      while (j < words.length) {
        const flag = words[j];
        if (flag === undefined || !flag.startsWith("-") || flag === "--") break;
        if (/^-[^-]*[vV]/.test(flag)) return result(token);
        j++;
      }
      index = words[j] === "--" ? j + 1 : j;
      continue;
    }
    index++;
    if (name === "builtin") {
      if (words[index] === "--") index++;
      continue;
    }
    if (name === "sudo") hasEnvMod = true;
    while (index < words.length) {
      const arg = words[index];
      if (arg === undefined) break;
      if (arg === "--") {
        index++;
        break;
      }
      if ((name === "env" || name === "sudo") && isVariableAssignment(arg)) {
        assignment(arg);
        index++;
        continue;
      }
      if (name === "env" && (arg === "-S" || arg === "--split-string")) {
        hasEnvMod = true;
        envSplitScripts.push(words[index + 1] ?? "");
        index += 2;
        continue;
      }
      if (name === "env" && arg.startsWith("--split-string=")) {
        hasEnvMod = true;
        envSplitScripts.push(arg.slice(15));
        index++;
        continue;
      }
      if (isWrapperValueFlag(name, arg)) {
        if (name === "env" || name === "exec") hasEnvMod = true;
        index += 2;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") break;
      if (name === "env" || (name === "exec" && /^-[^-]*c/.test(arg))) {
        hasEnvMod = true;
      }
      index++;
    }
    if (name === "timeout" && index < words.length) index++;
  }
  return envSplitScripts.length
    ? { cmd: "", args: [], envKeys, hasEnvMod, envSplitScripts }
    : null;
}

/** Parse one command segment into its unwrapped command, flags, and redirection state. */
export function analyzeGateSegment(
  segment: string,
): GateCommandAnalysis | null {
  const { words, hasWriteRedirection } = stripRedirectionsForGate(
    tokenizeShellForGate(segment),
  );
  const parsed = parseCommandWithEnv(words);
  return parsed === null ? null : { ...parsed, hasWriteRedirection };
}

/** Extract the inline `-c` script argument from shell flags if present. */
export function extractInlineShellScript(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && !arg.startsWith("--")) {
      return args[i + 1] ?? "";
    }
  }
  return null;
}

/** Return `casm` CLI arguments when a segment invokes `casm` or `node .../casm/src/cli.ts`. */
export function casmInvocationArgs(
  cmd: string,
  args: string[],
): string[] | null {
  const name = basename(cmd);
  if (name === "casm") return args;
  if (/^node(?:\d+(?:\.\d+)*)?$/.test(name)) {
    const scriptIdx = args.findIndex((arg) => !arg.startsWith("-"));
    if (scriptIdx !== -1) {
      const script = args[scriptIdx] ?? "";
      if (script === "casm/src/cli.ts" || script.endsWith("/casm/src/cli.ts")) {
        return args.slice(scriptIdx + 1);
      }
    }
  }
  return null;
}

/** Return a DW-16 deny reason when a segment invokes `casm` unsafely, or null. */
export function casmSegmentDenyReason(
  analysis: GateCommandAnalysis,
  context: GateContext,
): string | null {
  const casmArgs = casmInvocationArgs(analysis.cmd, analysis.args);
  const envKeys = context.envKeys;
  if (casmArgs === null) return null;
  if (envKeys.includes("CASM_SRC") || envKeys.includes("PATH")) {
    return "Document workflow gate: overriding CASM_SRC or PATH on casm is refused while the gate is closed.";
  }
  const sepIdx = casmArgs.indexOf("--");
  const beforeSep = sepIdx === -1 ? casmArgs : casmArgs.slice(0, sepIdx);
  const subcommand = beforeSep[0];
  if (subcommand === "resume") {
    return "Document workflow gate: casm resume is refused while the gate is closed.";
  }
  if (subcommand !== "spawn") return null;

  let hasReadOnly = false;
  let hasWriteFlag = false;
  for (let i = 1; i < beforeSep.length; i += 1) {
    const tok = beforeSep[i];
    if (tok === undefined) continue;
    if (CASM_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    const eqIdx = tok.indexOf("=");
    if (eqIdx !== -1 && CASM_VALUE_FLAGS.has(tok.slice(0, eqIdx))) {
      continue;
    }
    if (tok === "--read-only") {
      hasReadOnly = true;
    } else if (tok === "--in-place" || tok === "--write") {
      hasWriteFlag = true;
    }
  }
  if (!hasReadOnly || hasWriteFlag) {
    return "Document workflow gate: casm spawn requires standalone --read-only (without --in-place or --write) before -- while the gate is closed.";
  }
  return null;
}

/** Return `delegation launch` arguments when a segment invokes `delegation` or `bun .../delegation/main.ts`. */
export function delegationLaunchArgs(
  cmd: string,
  args: string[],
): string[] | null {
  const name = basename(cmd);
  if (name === "delegation") {
    return args[0] === "launch" ? args.slice(1) : null;
  }
  if (name !== "bun") return null;
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-")) i += 1;
  if (args[i] === "run") {
    i += 1;
    while (i < args.length && (args[i] ?? "").startsWith("-")) i += 1;
  }
  const rawScript = args[i];
  if (rawScript === undefined) return null;
  const script = expandTilde(rawScript);
  if (
    (script === "delegation/main.ts" ||
      script.endsWith("/delegation/main.ts")) &&
    args[i + 1] === "launch"
  ) {
    return args.slice(i + 2);
  }
  return null;
}

/** Synchronously evaluate `delegation launch` flags and `--out` paths against gate-closed project roots. */
export function delegationLaunchDenyReason(
  analysis: GateCommandAnalysis,
  context: GateContext,
  cwd: string,
  projectRoots: string | readonly string[],
): string | null {
  const launchArgs = delegationLaunchArgs(analysis.cmd, analysis.args);
  if (launchArgs === null) return null;
  if (context.envKeys.length > 0 || context.hasEnvMod) {
    return "Document workflow gate: environment variable overrides on delegation launch are refused while the gate is closed.";
  }
  const outValues: string[] = [];
  for (let i = 0; i < launchArgs.length; i += 1) {
    const tok = launchArgs[i];
    if (tok === undefined) continue;
    if (tok === "-h" || tok === "--help") continue;
    if (DELEGATION_LAUNCH_READONLY_VALUE_FLAGS.has(tok)) {
      const value = launchArgs[i + 1];
      if (value === undefined) {
        return "Document workflow gate: malformed delegation launch arguments are refused while the gate is closed.";
      }
      if (tok === "--out") outValues.push(value);
      i += 1;
      continue;
    }
    return "Document workflow gate: delegation launch is restricted to read-only flags while the gate is closed.";
  }
  const roots =
    typeof projectRoots === "string" ? [projectRoots] : projectRoots;
  for (const outVal of outValues) {
    const expandedOut = resolve(cwd, expandTilde(outVal));
    const resolvedOut = resolveWithMissingTail(expandedOut) ?? expandedOut;
    for (const root of roots) {
      const resolvedRoot = resolveWithMissingTail(root) ?? root;
      const resolvedTmp = resolveWithMissingTail(join(root, ".tmp"));
      if (
        isUnderRoot(resolvedOut, resolvedRoot) &&
        (resolvedTmp === null || !isUnderRoot(resolvedOut, resolvedTmp))
      ) {
        return "Document workflow gate: delegation launch --out inside project root (outside .tmp/) is refused while the gate is closed.";
      }
    }
  }
  return null;
}

/** Return a DW-16 deny reason for raw `codex` invocations while the gate is closed, or null. */
export function codexSegmentDenyReason(
  analysis: GateCommandAnalysis,
  context: GateContext,
): string | null {
  if (basename(analysis.cmd).toLowerCase() !== "codex") return null;
  const firstArg = analysis.args[0];
  if (
    context.envKeys.length === 0 &&
    !context.hasEnvMod &&
    !context.hasWriteRedirection &&
    analysis.args.length === 1 &&
    firstArg !== undefined &&
    CODEX_INFO_FLAGS.has(firstArg)
  ) {
    return null;
  }
  return "Document workflow gate: raw codex is refused. Use delegation launch --model <model> --effort <effort> --brief-file <abs-path> for read-only work, or wait until approval.";
}

/** Asynchronously inspect a shell command and nested inline scripts for DW-16 violations. */
export async function casmGateDenyReason(
  command: string,
  gateClosed: boolean,
  cwd: string,
  projectRoots: string | readonly string[],
  depth = 0,
  inherited: GateContext = {
    envKeys: [],
    hasEnvMod: false,
    hasWriteRedirection: false,
  },
): Promise<string | null> {
  if (!gateClosed) return null;
  const { individualCommands } = await prepareDenyInput(command);
  for (const segment of individualCommands) {
    const analysis = analyzeGateSegment(segment);
    if (analysis === null) continue;
    const context: GateContext = {
      envKeys: [...inherited.envKeys, ...analysis.envKeys],
      hasEnvMod: inherited.hasEnvMod || analysis.hasEnvMod,
      hasWriteRedirection:
        inherited.hasWriteRedirection || analysis.hasWriteRedirection,
    };
    const reason =
      casmSegmentDenyReason(analysis, context) ??
      delegationLaunchDenyReason(analysis, context, cwd, projectRoots) ??
      codexSegmentDenyReason(analysis, context);
    if (reason !== null) return reason;
    const scripts = [...analysis.envSplitScripts];
    const base = basename(analysis.cmd);
    if (INLINE_SHELL_NAMES.has(base)) {
      const script = extractInlineShellScript(analysis.args);
      if (script !== null) scripts.push(script);
    }
    if (base === "eval") {
      const script = analysis.args.join(" ").trim();
      if (script) scripts.push(script);
    }
    for (const script of scripts) {
      if (depth >= 2) {
        return "Document workflow gate: nested inline shell exceeding depth 2 is refused while the gate is closed.";
      }
      const nested = await casmGateDenyReason(
        script,
        gateClosed,
        cwd,
        projectRoots,
        depth + 1,
        context,
      );
      if (nested !== null) return nested;
    }
  }
  return null;
}
