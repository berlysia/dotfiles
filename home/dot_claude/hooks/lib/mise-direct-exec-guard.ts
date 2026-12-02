import { createHash } from "node:crypto";
import { basename } from "node:path";
import { prepareDenyInput } from "./deny-input.ts";
import { isExemptReadOnlyCommand } from "./read-only-command.ts";
import { isSafeSessionId } from "./session-id.ts";
import {
  appendRow,
  type JsonlStoreDeps,
  logStoreError,
  readRecentRows,
} from "./session-jsonl-store.ts";
import {
  analyzeGateSegment,
  extractInlineShellScript,
  INLINE_SHELL_NAMES,
  isVariableAssignment,
  parseCommandWithEnv,
  stripRedirectionsForGate,
  tokenizeShellForGate,
} from "./workflow-casm-gate.ts";

export interface MiseDirectExecMatch {
  kind: "direct-exec" | "path-prepend";
  suggestedCommand: string | null;
}

export interface MiseGuardRequest {
  harness: "claude" | "agy";
  sessionId: string | undefined;
  agentId?: string | undefined;
  callId: string | undefined;
  command: string;
}

export type MiseGuardDeps = JsonlStoreDeps;

export type MiseGuardResult =
  | { decision: "pass" }
  | { decision: "deny" | "ask"; reason: string }
  | { decision: "allow-retry"; notice: string };

export interface MiseStoreRow {
  v: 1;
  ev: "deny" | "consume";
  key: string;
  id: string;
  at: number;
}

const RETRY_TTL_MS = 300_000;
const MAX_NEST_DEPTH = 2;
const SAFE_COMMAND_NAME = /^[A-Za-z0-9._+-]+$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

const MISE_EXEC_PATH_RE =
  /(?:^|\/)(?:\.local\/share\/mise|\$\{?MISE_DATA_DIR\}?|\$\{?XDG_DATA_HOME\}?\/mise)\/(?:shims|installs)\/(.+)$/;
const MISE_PATH_ENTRY_RE =
  /(?:^|\/)(?:\.local\/share\/mise|\$\{?MISE_DATA_DIR\}?|\$\{?XDG_DATA_HOME\}?\/mise)\/(?:shims|installs)(?:\/|$)/;
const SAFE_CHAIN_SHIMS_ENTRY_RE = /(?:^|\/)\.safe-chain\/shims\/?$/;
const EXISTING_PATH_REF_RE = /^\$(?:PATH|\{PATH\})$/;

const PATH_ASSIGN_WRAPPER_NAMES = new Set([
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

const XARGS_VALUE_FLAGS = new Set([
  "-I",
  "-L",
  "-l",
  "-n",
  "-P",
  "-s",
  "-E",
  "-e",
  "-d",
  "-a",
  "-J",
  "-R",
  "-S",
  "--replace",
  "--max-lines",
  "--max-args",
  "--max-procs",
  "--max-chars",
  "--eof",
  "--delimiter",
  "--arg-file",
  "--process-slot-var",
]);

const DECLARATION_BUILTINS = new Set(["export", "declare", "typeset", "local"]);
const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const LEADING_SHELL_KEYWORDS = new Set([
  "!",
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "{",
]);

function safeCommandName(rawName: string | null | undefined): string | null {
  if (!rawName) return null;
  const base = basename(rawName);
  return SAFE_COMMAND_NAME.test(base) ? base : null;
}

function normalizeSlashes(value: string): string {
  return value.replace(/\/+/g, "/");
}

function isMiseDirectExecPath(cmd: string): boolean {
  const normalized = normalizeSlashes(cmd).replace(/\/$/, "");
  return MISE_EXEC_PATH_RE.test(normalized);
}

/** Return true if a PATH assignment places mise shims/installs before safe-chain/shims or $PATH. */
function isUnsafeMisePathValue(rawValue: string): boolean {
  const entries = rawValue.split(":");
  let seenSafeBeforeMise = false;
  for (const rawEntry of entries) {
    const entry = normalizeSlashes(rawEntry);
    if (
      SAFE_CHAIN_SHIMS_ENTRY_RE.test(entry) ||
      EXISTING_PATH_REF_RE.test(entry)
    ) {
      seenSafeBeforeMise = true;
      continue;
    }
    if (MISE_PATH_ENTRY_RE.test(entry) && !seenSafeBeforeMise) {
      return true;
    }
  }
  return false;
}

function skipDollarParen(text: string, openIndex: number): number {
  let depth = 1;
  let i = openIndex + 2;
  let state: "outside" | "single" | "double" | "ansi" = "outside";
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (state === "single") {
      if (ch === "'") state = "outside";
      i += 1;
      continue;
    }
    if (state === "ansi") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "'") state = "outside";
      i += 1;
      continue;
    }
    if (state === "double") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$") {
        if (text[i + 1] === "(") {
          i = skipDollarParen(text, i);
          continue;
        }
      }
      if (ch === '"') state = "outside";
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      state = "ansi";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      i = skipDollarParen(text, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    i += 1;
  }
  return i;
}

/** Split shell text into top-level statement segments on unquoted operators. */
function splitStatementsQuoteAware(text: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let state: "outside" | "single" | "double" | "ansi" = "outside";

  const flush = (end: number) => {
    const piece = text.slice(start, end).trim();
    if (piece.length > 0) segments.push(piece);
  };

  for (let i = 0; i < text.length;) {
    const ch = text[i] ?? "";
    if (state === "single") {
      if (ch === "'") state = "outside";
      i += 1;
      continue;
    }
    if (state === "ansi") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "'") state = "outside";
      i += 1;
      continue;
    }
    if (state === "double") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        i = skipDollarParen(text, i);
        continue;
      }
      if (ch === '"') state = "outside";
      i += 1;
      continue;
    }

    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "#" && (i === 0 || " \t\n;&|<>()".includes(text[i - 1] ?? ""))) {
      flush(i);
      while (i < text.length && text[i] !== "\n") i += 1;
      if (text[i] === "\n") i += 1;
      start = i;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      state = "ansi";
      i += 2;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      i = skipDollarParen(text, i);
      continue;
    }
    if (ch === "`") {
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      state = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i += 1;
      continue;
    }

    // Consume redirection operators involving `&` or `|` so we don't split inside `>&`, `<&`, `>|`, `&>`.
    if (text.startsWith("&>>", i)) {
      i += 3;
      continue;
    }
    if (
      text.startsWith("&>", i) ||
      text.startsWith(">&", i) ||
      text.startsWith("<&", i) ||
      text.startsWith(">|", i)
    ) {
      i += 2;
      continue;
    }
    if (
      text.startsWith("&&", i) ||
      text.startsWith("||", i) ||
      text.startsWith("|&", i)
    ) {
      flush(i);
      i += 2;
      start = i;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      flush(i);
      i += 1;
      start = i;
      continue;
    }
    i += 1;
  }

  flush(text.length);
  return segments;
}

function stripOuterGrouping(segment: string): string {
  let s = segment.trim();
  while (s.length >= 2) {
    if (s.startsWith("(") && s.endsWith(")")) {
      // Ensure closing ')' at the end closes index 0 outside quotes.
      let depth = 0;
      let closedAtEnd = true;
      let q: "none" | "single" | "double" = "none";
      for (let i = 0; i < s.length; i += 1) {
        const ch = s[i] ?? "";
        if (q === "single") {
          if (ch === "'") q = "none";
          continue;
        }
        if (q === "double") {
          if (ch === "\\") {
            i += 1;
            continue;
          }
          if (ch === '"') q = "none";
          continue;
        }
        if (ch === "\\") {
          i += 1;
          continue;
        }
        if (ch === "'") {
          q = "single";
          continue;
        }
        if (ch === '"') {
          q = "double";
          continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0 && i < s.length - 1) {
            closedAtEnd = false;
            break;
          }
        }
      }
      if (closedAtEnd && depth === 0) {
        s = s.slice(1, -1).trim();
        continue;
      }
    }
    if (/^\{(?:\s|$)/.test(s) && /(?:\s|;)\}$/.test(s)) {
      s = s.slice(1, -1).replace(/;\s*$/, "").trim();
      continue;
    }
    break;
  }
  return s;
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

function checkWordsForUnsafePathAssign(
  words: readonly string[],
  unwrappedCmd: string | null,
): MiseDirectExecMatch | null {
  let i = 0;
  let sawCommandQueryFlag = false;
  const effectiveCmd =
    unwrappedCmd && !DECLARATION_BUILTINS.has(basename(unwrappedCmd))
      ? safeCommandName(unwrappedCmd)
      : null;

  const evalAssign = (
    token: string,
    cmdSuggestion: string | null,
  ): MiseDirectExecMatch | null => {
    if (token.startsWith("PATH+=")) return null;
    if (token.startsWith("PATH=")) {
      if (isUnsafeMisePathValue(token.slice(5))) {
        return {
          kind: "path-prepend",
          suggestedCommand: cmdSuggestion,
        };
      }
    }
    return null;
  };

  while (i < words.length) {
    const token = words[i];
    if (token === undefined) {
      i += 1;
      continue;
    }
    if (token.startsWith("PATH+=")) {
      i += 1;
      continue;
    }
    if (isVariableAssignment(token)) {
      const hit = evalAssign(token, effectiveCmd);
      if (hit) return hit;
      i += 1;
      continue;
    }
    const name = basename(token);
    if (DECLARATION_BUILTINS.has(name)) {
      let j = i + 1;
      let afterDoubleDash = false;
      while (j < words.length) {
        const arg = words[j];
        if (arg === undefined) {
          j += 1;
          continue;
        }
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          j += 1;
          continue;
        }
        if (
          !afterDoubleDash &&
          (arg.startsWith("-") || arg.startsWith("+")) &&
          !arg.includes("=")
        ) {
          j += 1;
          continue;
        }
        if (!arg.startsWith("PATH+=")) {
          const hit = evalAssign(arg, null);
          if (hit) return hit;
        }
        j += 1;
      }
      return null;
    }
    if (!PATH_ASSIGN_WRAPPER_NAMES.has(name)) {
      break;
    }
    if (name === "command") {
      let j = i + 1;
      while (j < words.length) {
        const flag = words[j];
        if (flag === undefined || !flag.startsWith("-") || flag === "--") break;
        if (/^-[^-]*[vV]/.test(flag)) {
          sawCommandQueryFlag = true;
          break;
        }
        j += 1;
      }
      if (sawCommandQueryFlag) return null;
      i = words[j] === "--" ? j + 1 : j;
      continue;
    }
    i += 1;
    if (name === "builtin") {
      if (words[i] === "--") i += 1;
      continue;
    }
    while (i < words.length) {
      const arg = words[i];
      if (arg === undefined) break;
      if (arg === "--") {
        i += 1;
        break;
      }
      if ((name === "env" || name === "sudo") && arg.startsWith("PATH+=")) {
        i += 1;
        continue;
      }
      if ((name === "env" || name === "sudo") && isVariableAssignment(arg)) {
        const hit = evalAssign(arg, effectiveCmd);
        if (hit) return hit;
        i += 1;
        continue;
      }
      if (name === "env" && (arg === "-S" || arg === "--split-string")) {
        i += 2;
        continue;
      }
      if (name === "env" && arg.startsWith("--split-string=")) {
        i += 1;
        continue;
      }
      if (isWrapperValueFlag(name, arg)) {
        i += 2;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") break;
      i += 1;
    }
    if (name === "timeout" && i < words.length) i += 1;
  }

  return null;
}

function stripLeadingKeywords(words: string[]): string[] {
  const out = [...words];
  while (out.length > 1 && LEADING_SHELL_KEYWORDS.has(out[0] ?? "")) {
    out.shift();
  }
  return out;
}

function extractXargsTargetWords(args: readonly string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const tok = args[i] ?? "";
    if (tok === "--") {
      i += 1;
      break;
    }
    if (!tok.startsWith("-") || tok === "-") break;
    if (XARGS_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("--") && tok.includes("=")) {
      i += 1;
      continue;
    }
    // Single short flag with attached value like `-I{}` or `-n1` or `-P4`.
    if (/^-[ILlnPsEedaJRS].+/.test(tok)) {
      i += 1;
      continue;
    }
    i += 1;
  }
  return args.slice(i);
}

function extractFindExecWordLists(args: readonly string[]): string[][] {
  const lists: string[][] = [];
  let i = 0;
  while (i < args.length) {
    const tok = args[i];
    if (tok !== undefined && FIND_EXEC_ACTIONS.has(tok)) {
      let end = i + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") {
        end += 1;
      }
      const slice = args.slice(i + 1, end);
      if (slice.length > 0) lists.push(slice);
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return lists;
}

function inspectWords(
  rawWords: string[],
  depth: number,
): MiseDirectExecMatch | null {
  if (rawWords.length === 0) return null;
  const words = stripLeadingKeywords(rawWords);
  const parsed = parseCommandWithEnv(words);

  const pathMatch = checkWordsForUnsafePathAssign(
    words,
    parsed?.cmd ? parsed.cmd : null,
  );
  if (pathMatch) return pathMatch;

  if (parsed === null) return null;

  if (parsed.envSplitScripts.length > 0 && depth < MAX_NEST_DEPTH) {
    for (const script of parsed.envSplitScripts) {
      const hit = inspectScriptText(script, depth + 1);
      if (hit) return hit;
    }
  }

  if (!parsed.cmd) return null;
  const base = basename(parsed.cmd);

  // Per-statement exemption for `command -v/-V` (preserved by parseCommandWithEnv).
  if (base === "command") return null;

  // Per-statement exemption for `mise` CLI itself (e.g. `mise exec`, `mise which`, `mise ls`).
  if (base === "mise" && !isMiseDirectExecPath(parsed.cmd)) return null;

  if (isMiseDirectExecPath(parsed.cmd)) {
    return {
      kind: "direct-exec",
      suggestedCommand: safeCommandName(parsed.cmd),
    };
  }

  if (depth >= MAX_NEST_DEPTH) return null;

  if (INLINE_SHELL_NAMES.has(base)) {
    const inlineScript = extractInlineShellScript(parsed.args);
    if (inlineScript !== null) {
      const hit = inspectScriptText(inlineScript, depth + 1);
      if (hit) return hit;
    }
  }

  if (base === "eval") {
    const evalArgs =
      parsed.args[0] === "--" ? parsed.args.slice(1) : parsed.args;
    const script = evalArgs.join(" ").trim();
    if (script.length > 0) {
      const hit = inspectScriptText(script, depth + 1);
      if (hit) return hit;
    }
  }

  if (base === "xargs") {
    const targetWords = extractXargsTargetWords(parsed.args);
    if (targetWords.length > 0) {
      const hit = inspectWords(targetWords, depth + 1);
      if (hit) return hit;
    }
  }

  if (base === "find") {
    for (const slice of extractFindExecWordLists(parsed.args)) {
      const hit = inspectWords(slice, depth + 1);
      if (hit) return hit;
    }
  }

  return null;
}

function inspectSegment(
  segment: string,
  depth: number,
): MiseDirectExecMatch | null {
  if (!/mise/i.test(segment)) return null;
  const stripped = stripOuterGrouping(segment);
  if (stripped !== segment && stripped.length > 0) {
    return inspectScriptText(stripped, depth);
  }
  const { words } = stripRedirectionsForGate(tokenizeShellForGate(stripped));
  const hit = inspectWords(words, depth);
  if (hit) return hit;

  // Keep parity with analyzeGateSegment on leading assignments/redirections if words had extra forms.
  if (depth === 0) {
    const direct = analyzeGateSegment(stripped);
    if (direct && direct.cmd && isMiseDirectExecPath(direct.cmd)) {
      return {
        kind: "direct-exec",
        suggestedCommand: safeCommandName(direct.cmd),
      };
    }
  }
  return null;
}

function inspectScriptText(
  script: string,
  depth: number,
): MiseDirectExecMatch | null {
  if (!/mise/i.test(script)) return null;
  for (const sub of splitStatementsQuoteAware(script)) {
    const hit = inspectSegment(sub, depth);
    if (hit) return hit;
  }
  return null;
}

/**
 * Pure detector for direct invocations of `mise/shims` / `mise/installs` or unsafe `PATH=` overrides.
 */
export async function detectMiseDirectExec(
  rawCommand: string,
): Promise<MiseDirectExecMatch | null> {
  if (!/mise/i.test(rawCommand)) return null;

  const prep = await prepareDenyInput(rawCommand);
  if (
    isExemptReadOnlyCommand(prep.maskedText, {
      parsingMethod: prep.parsingMethod,
    })
  ) {
    return null;
  }

  const seen = new Set<string>();
  const candidates: string[] = [];
  const pushCandidate = (piece: string) => {
    const trimmed = piece.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  for (const piece of splitStatementsQuoteAware(prep.maskedText)) {
    pushCandidate(piece);
  }
  for (const fragment of prep.individualCommands) {
    for (const piece of splitStatementsQuoteAware(fragment)) {
      pushCandidate(piece);
    }
  }

  for (const candidate of candidates) {
    const hit = inspectSegment(candidate, 0);
    if (hit) return hit;
  }

  return null;
}

/** Parse one validated state JSONL row, returning null on invalid records. */
export function parseMiseStoreRow(line: string): MiseStoreRow | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (obj.ev !== "deny" && obj.ev !== "consume") return null;
    if (typeof obj.key !== "string" || !SHA256_HEX.test(obj.key)) return null;
    if (
      typeof obj.id !== "string" ||
      obj.id.length === 0 ||
      Buffer.byteLength(obj.id, "utf8") > 200
    ) {
      return null;
    }
    if (typeof obj.at !== "number" || !Number.isFinite(obj.at)) return null;
    return {
      v: 1,
      ev: obj.ev,
      key: obj.key,
      id: obj.id,
      at: obj.at,
    };
  } catch {
    return null;
  }
}

function ownsMiseStoreRow(firstRow: unknown): boolean {
  if (!firstRow || typeof firstRow !== "object" || Array.isArray(firstRow)) {
    return false;
  }
  const obj = firstRow as Record<string, unknown>;
  return obj.v === 1 && (obj.ev === "deny" || obj.ev === "consume");
}

function activeRowsForKey(
  rows: readonly MiseStoreRow[],
  key: string,
  nowMs: number,
): MiseStoreRow[] {
  const minAt = nowMs - RETRY_TTL_MS;
  return rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.key === key && row.at >= minAt && row.at <= nowMs)
    .sort((a, b) => a.row.at - b.row.at || a.index - b.index)
    .map(({ row }) => row);
}

/**
 * Determine which consume callId won after the latest active deny for a key.
 */
export function selectWinningConsumeId(
  rows: readonly MiseStoreRow[],
  key: string,
  nowMs: number,
): string | null {
  const active = activeRowsForKey(rows, key, nowMs);
  let latestDenyIdx = -1;
  for (let i = active.length - 1; i >= 0; i -= 1) {
    if (active[i]?.ev === "deny") {
      latestDenyIdx = i;
      break;
    }
  }
  if (latestDenyIdx === -1) return null;
  for (let i = latestDenyIdx + 1; i < active.length; i += 1) {
    const row = active[i];
    if (row?.ev === "consume") return row.id;
  }
  return null;
}

function buildDenyReason(match: MiseDirectExecMatch): string {
  const suggestion = match.suggestedCommand
    ? `素のコマンド \`${match.suggestedCommand}\` を使ってください。`
    : "PATH 上の素のコマンド名を使ってください。";
  const what =
    match.kind === "path-prepend"
      ? "safe-chain/shims より前に mise shims/installs を置く PATH 上書きは ~/.safe-chain/shims を迂回するため抑止しました。"
      : "mise の shims/installs の直接実行は ~/.safe-chain/shims の迂回とプレフィックス自動承認の崩れを招くため抑止しました。";
  return `${what}${suggestion}まず素のコマンド名を試してください。PATH が故障して素のコマンドが使えない場合の非常用として、5 分以内に同じコマンドを再実行すると 1 回だけ通過します。`;
}

function buildAskReason(match: MiseDirectExecMatch): string {
  const suggestion = match.suggestedCommand
    ? `推奨は素のコマンド \`${match.suggestedCommand}\` です。`
    : "通常は PATH 上の素のコマンド名を使ってください。";
  return `mise の直接実行または safe-chain 迂回 PATH 設定を検知しましたが、再実行ガードの状態を利用できないため確認を求めます。${suggestion}`;
}

function buildRetryNotice(match: MiseDirectExecMatch): string {
  const cmdHint = match.suggestedCommand ? `（${match.suggestedCommand}）` : "";
  return `[mise-direct-exec-guard] 5 分以内の同一コマンド再実行のため 1 回限り通過させました${cmdHint}。PATH 復旧後は素のコマンド名を使用してください。`;
}

function validateIdentifiers(req: MiseGuardRequest): string | null {
  if (typeof req.sessionId !== "string" || !isSafeSessionId(req.sessionId)) {
    return "missing or invalid sessionId";
  }
  if (
    req.agentId !== undefined &&
    (typeof req.agentId !== "string" || !isSafeSessionId(req.agentId))
  ) {
    return "invalid agentId";
  }
  if (
    typeof req.callId !== "string" ||
    req.callId.length === 0 ||
    Buffer.byteLength(req.callId, "utf8") > 200
  ) {
    return "missing or invalid callId";
  }
  return null;
}

/**
 * Evaluate mise direct-exec guard with 5-minute single-use retry escape hatch and ask fallback.
 */
export async function evaluateMiseDirectExecGuard(
  req: MiseGuardRequest,
  deps: MiseGuardDeps,
): Promise<MiseGuardResult> {
  const match = await detectMiseDirectExec(req.command);
  if (match === null) {
    return { decision: "pass" };
  }

  const idError = validateIdentifiers(req);
  if (idError !== null) {
    logStoreError(deps, "invalid-id", new Error(idError));
    return { decision: "ask", reason: buildAskReason(match) };
  }

  const nowMs = deps.now();
  if (!Number.isFinite(nowMs)) {
    logStoreError(deps, "invalid-time", new Error("non-finite timestamp"));
    return { decision: "ask", reason: buildAskReason(match) };
  }

  const prefix = `${req.harness}-${req.sessionId}${
    req.agentId !== undefined ? `.agent-${req.agentId}` : ""
  }`;
  const key = createHash("sha256").update(req.command.trim()).digest("hex");

  const rows = readRecentRows(prefix, parseMiseStoreRow, deps);
  if (rows === null) {
    logStoreError(deps, "state-read", new Error("state store unavailable"));
    return { decision: "ask", reason: buildAskReason(match) };
  }

  const active = activeRowsForKey(rows, key, nowMs);
  const latest = active.at(-1);

  if (
    latest !== undefined &&
    latest.ev === "deny" &&
    latest.id !== req.callId
  ) {
    const consumeRow: MiseStoreRow = {
      v: 1,
      ev: "consume",
      key,
      id: req.callId as string,
      at: nowMs,
    };
    const wrote = appendRow(prefix, consumeRow, ownsMiseStoreRow, deps);
    if (!wrote) {
      return { decision: "ask", reason: buildAskReason(match) };
    }
    const afterRows = readRecentRows(prefix, parseMiseStoreRow, deps);
    if (afterRows === null) {
      logStoreError(deps, "state-reread", new Error("state store unavailable"));
      return { decision: "ask", reason: buildAskReason(match) };
    }
    const winnerId = selectWinningConsumeId(afterRows, key, nowMs);
    if (winnerId === req.callId) {
      return { decision: "allow-retry", notice: buildRetryNotice(match) };
    }
    return { decision: "deny", reason: buildDenyReason(match) };
  }

  const denyRow: MiseStoreRow = {
    v: 1,
    ev: "deny",
    key,
    id: req.callId as string,
    at: nowMs,
  };
  const wrote = appendRow(prefix, denyRow, ownsMiseStoreRow, deps);
  if (!wrote) {
    return { decision: "ask", reason: buildAskReason(match) };
  }

  return { decision: "deny", reason: buildDenyReason(match) };
}
