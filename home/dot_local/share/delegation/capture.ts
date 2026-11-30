import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { offloadAgentName } from "./constants.ts";
import {
  CLAUDE_MODELS,
  EFFORTS,
  isOneOf,
  normalizeModel,
  type Effort,
  type Harness,
} from "./schema.ts";

export type Captured = {
  harness: Harness;
  invocation: string[];
  model: string;
  effort: Effort;
};

const SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];
// SUBAGENT_RE only labels the invocation, so it allows `:` and `_`. AGENT_DEF_RE
// builds a file name, so it must not: a plugin agent like `plugin:x` has no
// file under the agents dir, and `_`/`.`/`/` would widen what can be opened.
const SUBAGENT_RE = /^[a-z0-9:_-]{1,40}$/;
const AGENT_DEF_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/**
 * Models an agent definition may pin. Narrower than CLAUDE_MODELS: `inherit`
 * says nothing about which model ran, so it is not recorded.
 */
export const AGENT_DEF_MODELS = ["sonnet", "opus", "haiku", "fable"] as const;
const AGENT_DEF_MAX_BYTES = 64 * 1024;

type HereDoc = { delimiter: string; stripTabs: boolean };

/** Splits shell command heads without interpreting expansions or substitutions. */
function splitBashSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  let expectedHereDoc: boolean | null = null;
  let hereDocs: HereDoc[] = [];

  const pushWord = () => {
    if (!started) return;
    tokens.push(current);
    if (expectedHereDoc !== null) {
      hereDocs.push({ delimiter: current, stripTabs: expectedHereDoc });
      expectedHereDoc = null;
    }
    current = "";
    started = false;
  };
  const pushSegment = () => {
    pushWord();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  const skipHereDocBodies = (from: number): number => {
    let offset = from;
    for (const hereDoc of hereDocs) {
      let found = false;
      while (offset <= command.length) {
        const newline = command.indexOf("\n", offset);
        const end = newline === -1 ? command.length : newline;
        const line = command.slice(offset, end);
        const candidate = hereDoc.stripTabs ? line.replace(/^\t+/, "") : line;
        offset = newline === -1 ? command.length : newline + 1;
        if (candidate === hereDoc.delimiter) {
          found = true;
          break;
        }
        if (newline === -1) break;
      }
      if (!found) return command.length;
    }
    return offset;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";

    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        if (next === "\n") i++;
        else if (
          next === '"' ||
          next === "\\" ||
          next === "$" ||
          next === "`"
        ) {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "\\") {
      if (next === "\n") i++;
      else if (next !== "") {
        current += next;
        started = true;
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "#" && !started) {
      const newline = command.indexOf("\n", i);
      if (newline === -1) break;
      i = newline - 1;
      continue;
    }
    if (ch === "<" && next === "<" && command[i + 2] !== "<") {
      pushWord();
      const stripTabs = command[i + 2] === "-";
      tokens.push(stripTabs ? "<<-" : "<<");
      expectedHereDoc = stripTabs;
      i += stripTabs ? 2 : 1;
      continue;
    }
    if (ch === "<" || ch === ">") {
      pushWord();
      const isPair =
        next === ch || next === "&" || (ch === "<" && next === ">");
      tokens.push(isPair ? `${ch}${next}` : ch);
      if (isPair) i++;
      continue;
    }
    if (ch === "&") {
      if (next === ">") {
        pushWord();
        tokens.push("&>");
        i++;
        continue;
      }
      pushSegment();
      if (next === "&") i++;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "\n") {
      pushSegment();
      if ((ch === "|" && next === "|") || (ch === ";" && next === ";")) {
        i++;
      } else if (ch === "\n" && hereDocs.length > 0) {
        i = skipHereDocBodies(i + 1) - 1;
        hereDocs = [];
      }
      continue;
    }
    if (/\s/.test(ch)) {
      pushWord();
      continue;
    }
    current += ch;
    started = true;
  }
  pushSegment();
  return segments;
}

function isAssignment(word: string | undefined): boolean {
  return word !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function commandStart(tokens: readonly string[]): number {
  let i = 0;
  while (isAssignment(tokens[i])) i++;
  if (basename(tokens[i] ?? "") !== "env") return i;
  i++;
  for (;;) {
    const option = tokens[i];
    if (option === "-i" || option === "--ignore-environment") {
      i++;
    } else if (option === "-u" || option === "--unset") {
      i += 2;
    } else if (option?.startsWith("-u") && option.length > 2) {
      i++;
    } else if (isAssignment(option)) {
      i++;
    } else if (option === "--") {
      return i + 1;
    } else {
      return i;
    }
  }
}

function hasHelpFlag(tokens: readonly string[]): boolean {
  for (const token of tokens) {
    if (token === "--") return false;
    if (["--help", "-h", "--version", "-V"].includes(token)) return true;
  }
  return false;
}

type Flags = {
  model?: string;
  variant?: string;
  reasoningEffort?: string;
  sandbox?: string;
  auto: boolean;
  write: boolean;
};

function readFlags(tokens: readonly string[]): Flags {
  const flags: Flags = { auto: false, write: false };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (t === "--") break;
    const next = tokens[i + 1];
    if ((t === "-m" || t === "--model") && next !== undefined) {
      flags.model = next;
      i++;
    } else if (t.startsWith("--model=")) {
      flags.model = t.slice("--model=".length);
    } else if (t === "--variant" && next !== undefined) {
      flags.variant = next;
      i++;
    } else if (t === "-s" || t === "--sandbox") {
      if (next !== undefined) {
        flags.sandbox = next;
        i++;
      }
    } else if ((t === "-c" || t === "--config") && next !== undefined) {
      const m = /^model_reasoning_effort=(.*)$/.exec(next);
      if (m !== null) flags.reasoningEffort = m[1] ?? "";
      i++;
    } else if (t === "--auto") {
      flags.auto = true;
    } else if (t === "--write") {
      flags.write = true;
    }
  }
  return flags;
}

function effortOf(v: string | undefined): Effort {
  return isOneOf(EFFORTS, v) ? v : "unknown";
}

// executor value of the reviewer entrance (reviewer-run.ts) to the harness its
// runner uses. A copy of the entrance's table (scripts and this CLI deploy to
// different directories and cannot import each other); a test keeps them equal.
export const ENTRANCE_HARNESSES: Readonly<Record<string, Harness>> = {
  codex: "codex-cli",
};

const CASM_VALUE_FLAGS = new Set([
  "--cwd",
  "--model",
  "-m",
  "--effort",
  "--timeout",
  "--board",
]);

const CASM_AGENT_HARNESS: Readonly<Record<string, Harness>> = {
  claude: "claude-cli",
  codex: "codex-cli",
  opencode: "opencode",
};

function captureCasmSpawn(tokens: readonly string[]): Captured | null {
  if (hasHelpFlag(tokens)) return null;
  let model: string | undefined;
  let effort: string | undefined;
  let background = false;
  const modes = new Set<string>();
  const positionals: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (t === "--") break;
    if (t === "--background") {
      background = true;
      continue;
    }
    if (t === "--read-only" || t === "--in-place" || t === "--write") {
      modes.add(t);
      continue;
    }
    if (CASM_VALUE_FLAGS.has(t)) {
      const next = tokens[i + 1];
      if (next !== undefined) {
        if (t === "--model" || t === "-m") model = next;
        else if (t === "--effort") effort = next;
        i++;
      }
      continue;
    }
    const eq = t.indexOf("=");
    if (eq > 0 && t.startsWith("--")) {
      const flag = t.slice(0, eq);
      const val = t.slice(eq + 1);
      if (CASM_VALUE_FLAGS.has(flag)) {
        if (flag === "--model") model = val;
        else if (flag === "--effort") effort = val;
        continue;
      }
    }
    if (!t.startsWith("-")) positionals.push(t);
  }

  // --background returns immediately so duration/result would be corrupt.
  if (background) return null;
  // casm exits 2 when conflicting mode flags are combined before `--`.
  if (modes.size > 1) return null;
  if (positionals.length !== 1) return null;
  const agent = positionals[0];
  if (agent === undefined) return null;
  const harness = CASM_AGENT_HARNESS[agent];
  if (harness === undefined) return null;

  const mode = modes.has("--read-only")
    ? "read-only"
    : modes.has("--in-place") || modes.has("--write")
      ? "in-place"
      : "worktree";

  let normalizedModel = normalizeModel(harness, model);
  let resolvedEffort = effortOf(effort);
  if (agent === "opencode" && typeof model === "string") {
    const hashIdx = model.indexOf("#");
    if (hashIdx !== -1) {
      const base = model.slice(0, hashIdx);
      const variant = model.slice(hashIdx + 1);
      normalizedModel = normalizeModel("opencode", base);
      resolvedEffort = variant ? effortOf(variant) : resolvedEffort;
    }
  }

  return {
    harness,
    invocation: ["casm spawn", `agent:${agent}`, `mode:${mode}`],
    model: normalizedModel,
    effort: resolvedEffort,
  };
}

function isDelegationLaunchCommand(command: readonly string[]): boolean {
  const [first, second] = command;
  if (first === undefined) return false;
  if (basename(first) === "delegation" && second === "launch") return true;
  if (basename(first) !== "bun") return false;
  let i = 1;
  while (i < command.length && (command[i] ?? "").startsWith("-")) i++;
  if (command[i] === "run") {
    i++;
    while (i < command.length && (command[i] ?? "").startsWith("-")) i++;
  }
  const script = command[i];
  if (script === undefined) return false;
  return (
    (script === "delegation/main.ts" ||
      script.endsWith("/delegation/main.ts")) &&
    command[i + 1] === "launch"
  );
}

function captureSegment(tokens: readonly string[]): Captured | null {
  const command = tokens.slice(commandStart(tokens));
  const [first, second] = command;
  if (first === undefined) return null;
  // Runners own their rows, including direct invocations or shell-separated launches.
  if (
    basename(first) === "reviewer-casm-run.ts" ||
    (first === "bun" &&
      second !== undefined &&
      [
        "reviewer-run.ts",
        "reviewer-codex-run.ts",
        "reviewer-casm-run.ts",
      ].includes(basename(second))) ||
    isDelegationLaunchCommand(command)
  ) {
    return null;
  }
  if (basename(first) === "casm" && second === "spawn") {
    return captureCasmSpawn(command.slice(2));
  }
  // The offload entry is matched by the basename of the command word, so both
  // `delegation offload` and an absolute path to it count. Other subcommands
  // of delegation are not delegations.
  if (
    first !== undefined &&
    basename(first) === "delegation" &&
    second === "offload"
  ) {
    if (hasHelpFlag(command.slice(2))) return null;
    const f = readFlags(command.slice(2));
    return {
      harness: "opencode",
      invocation: [
        "delegation offload",
        `opencode:--agent=${offloadAgentName(f.write)}`,
      ],
      model: normalizeModel("opencode", f.model),
      effort: effortOf(f.variant),
    };
  }
  if (first === "opencode" && second === "run") {
    if (hasHelpFlag(command.slice(2))) return null;
    const f = readFlags(command.slice(2));
    return {
      harness: "opencode",
      invocation: f.auto
        ? ["opencode run", "opencode:--auto"]
        : ["opencode run"],
      model: normalizeModel("opencode", f.model),
      effort: effortOf(f.variant),
    };
  }
  if (first === "codex" && second === "exec") {
    if (hasHelpFlag(command.slice(2))) return null;
    const f = readFlags(command.slice(2));
    const invocation = ["codex exec"];
    if (f.sandbox !== undefined && SANDBOXES.includes(f.sandbox)) {
      invocation.push(`sandbox:${f.sandbox}`);
    }
    return {
      harness: "codex-cli",
      invocation,
      model: normalizeModel("codex-cli", f.model),
      effort: effortOf(f.reasoningEffort),
    };
  }
  return null;
}

/** Captures every directly invoked delegation in source order. */
export function captureBashAll(command: string): Captured[] {
  const captured: Captured[] = [];
  for (const segment of splitBashSegments(command)) {
    const hit = captureSegment(segment);
    if (hit !== null) captured.push(hit);
  }
  return captured;
}

/** Retains the one-delegation API for callers that only accept one row. */
export function captureBash(command: string): Captured | null {
  const captured = captureBashAll(command);
  return captured.length === 1 ? (captured[0] ?? null) : null;
}

export function captureAgent(input: {
  subagentType?: string;
  model?: string;
  effort?: string;
}): Captured {
  if (input.subagentType === "codex:codex-rescue") {
    return {
      harness: "codex-cli",
      invocation: ["via:codex-rescue"],
      model: "unknown",
      effort: "unknown",
    };
  }
  const invocation =
    input.subagentType !== undefined && SUBAGENT_RE.test(input.subagentType)
      ? [`subagent:${input.subagentType}`]
      : [];
  return {
    harness: "claude-code-agent",
    invocation,
    model: isOneOf(CLAUDE_MODELS, input.model) ? input.model : "unknown",
    effort: effortOf(input.effort),
  };
}

/**
 * Where agent definitions live. A malformed DELEGATION_AGENTS_DIR yields null
 * rather than falling back to HOME, so a typo cannot silently read elsewhere.
 */
export function agentsDirFrom(
  env: Record<string, string | undefined>,
): string | null {
  const override = env.DELEGATION_AGENTS_DIR;
  if (override !== undefined) {
    if (
      isAbsolute(override) &&
      override !== "/" &&
      !override.endsWith("/") &&
      normalize(override) === override
    ) {
      return override;
    }
    return null;
  }
  const home = env.HOME;
  if (home === undefined || home === "" || !isAbsolute(home)) return null;
  return join(home, ".claude", "agents");
}

function stripQuotes(v: string): string {
  const q = v[0];
  if ((q === '"' || q === "'") && v.length >= 2 && v.endsWith(q)) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * Reads `model:` from the frontmatter. Two `model:` lines are refused: YAML
 * parsers disagree on duplicate keys, and recording the other one than the
 * harness uses would be worse than recording nothing.
 */
export function parseAgentModel(text: string): string | null {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = body
    .split("\n")
    .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines[0] !== "---") return null;
  const end = lines.indexOf("---", 1);
  if (end === -1) return null;
  const hits: string[] = [];
  for (const line of lines.slice(1, end)) {
    if (!line.startsWith("model:")) continue;
    const rest = line.slice("model:".length);
    // `model:sonnet` is one YAML scalar, not a key.
    if (rest !== "" && rest[0] !== " " && rest[0] !== "\t") continue;
    hits.push(rest);
  }
  if (hits.length !== 1) return null;
  const value = stripQuotes(
    (hits[0] as string).replace(/^[ \t]+|[ \t]+$/g, ""),
  );
  return isOneOf(AGENT_DEF_MODELS, value) ? value : null;
}

function readCapped(fd: number): string | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.alloc(8192);
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > AGENT_DEF_MAX_BYTES) return null;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Never throws: any failure to read or parse the definition is null. */
export function readAgentModel(
  dir: string,
  subagentType: unknown,
): string | null {
  if (typeof subagentType !== "string" || !AGENT_DEF_RE.test(subagentType)) {
    return null;
  }
  const path = join(dir, `${subagentType}.md`);
  if (dirname(path) !== dir) return null;
  let fd: number | null = null;
  try {
    const l = lstatSync(path);
    if (!l.isFile() || l.size > AGENT_DEF_MAX_BYTES) return null;
    fd = openSync(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    const f = fstatSync(fd);
    if (!f.isFile() || f.size > AGENT_DEF_MAX_BYTES) return null;
    const text = readCapped(fd);
    return text === null ? null : parseAgentModel(text);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // nothing to recover
      }
    }
  }
}

/** Same shape as captureAgent, with the model taken from the definition. */
export function captureAgentFromDefinition(
  subagentType: string,
  model: string,
  effort?: string,
): Captured {
  return {
    harness: "claude-code-agent",
    invocation: [`subagent:${subagentType}`],
    model,
    effort: effortOf(effort),
  };
}
