// Stops git commands that throw away uncommitted work, in Claude Projects threads.
//
// A cloud thread loads neither the repository's deny rules nor its hooks, and auto mode only
// sends these commands to its classifier, which judges from the conversation. A thread's
// uncommitted work exists nowhere else, so losing it cannot be undone.
//
// The first try of a command is denied with the reason and safer ways to get the same
// result, so a slip gets rethought. The same command again in the same session is taken as
// meant and becomes an ask, which leaves the decision to the person.
//
// The same file runs on every machine as a global hook (chezmoi copies it to
// ~/.claude/hooks/lib/git-guard.mjs and runs it with `--everywhere`), outside Projects sessions,
// which this plugin covers. One copy keeps the two from drifting apart.
//
// Bash rules only match the text, so this parses the command: `&&`, `;`, `|` and newlines
// split it, quotes are respected (a commit message that mentions `reset --hard` is not a
// reset), `sh -c '...'` is looked into, and git's global options (`-C dir`) are skipped.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SEPARATORS = new Set(["&&", "||", ";", "|", "&", "\n", "(", ")"]);

/** Splits a command line into words and separators. Quotes group; `$(...)` is left as text. */
export function tokenize(line) {
  const tokens = [];
  let word = null;
  const push = () => {
    if (word !== null) tokens.push(word);
    word = null;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" || c === '"') {
      const end = line.indexOf(c, i + 1);
      const stop = end === -1 ? line.length : end;
      word = (word ?? "") + line.slice(i + 1, stop);
      i = stop;
    } else if (c === "\\" && i + 1 < line.length) {
      word = (word ?? "") + line[i + 1];
      i += 1;
    } else if (c === " " || c === "\t") {
      push();
    } else if (c === "\n" || c === ";" || c === "(" || c === ")") {
      push();
      tokens.push(c);
    } else if (c === "&" || c === "|") {
      push();
      if (line[i + 1] === c) {
        tokens.push(c + c);
        i += 1;
      } else tokens.push(c);
    } else {
      word = (word ?? "") + c;
    }
  }
  push();
  return tokens;
}

/** The simple commands in a line, each as its words, with `sh -c` bodies included. */
export function simpleCommands(line, depth = 0) {
  const commands = [];
  let current = [];
  for (const token of [...tokenize(line), ";"]) {
    if (!SEPARATORS.has(token)) {
      current.push(token);
      continue;
    }
    if (current.length > 0) commands.push(current);
    current = [];
  }
  if (depth > 2) return commands;
  const nested = [];
  for (const words of commands) {
    const shell = words.findIndex((w) => /(?:^|\/)(?:ba|z|da)?sh$/.test(w));
    if (shell === -1) continue;
    const flag = words.indexOf("-c", shell + 1);
    if (flag !== -1 && words[flag + 1] !== undefined)
      nested.push(...simpleCommands(words[flag + 1], depth + 1));
  }
  return [...commands, ...nested];
}

const WRAPPERS = new Set(["sudo", "env", "command", "time", "nice", "nohup"]);
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);

/** `{ sub, args }` when the words run git, else null. */
export function gitInvocation(words) {
  let i = 0;
  while (
    i < words.length &&
    (WRAPPERS.has(words[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))
  )
    i += 1;
  if (!/(?:^|\/)git$/.test(words[i] ?? "")) return null;
  i += 1;
  while (i < words.length && words[i].startsWith("-")) {
    i += GIT_OPTIONS_WITH_VALUE.has(words[i]) ? 2 : 1;
  }
  if (i >= words.length) return null;
  return { sub: words[i], args: words.slice(i + 1) };
}

const shortFlags = (args) =>
  args.filter((a) => /^-[A-Za-z]+$/.test(a)).flatMap((a) => [...a.slice(1)]);
const has = (args, ...names) => args.some((a) => names.includes(a));

/** Why a git invocation throws away uncommitted work, or null when it does not. */
export function discardReason({ sub, args }) {
  switch (sub) {
    case "reset":
      return has(args, "--hard")
        ? "`git reset --hard` は未コミットの変更を作業ツリーと index から消す。"
        : null;
    case "checkout":
      return has(args, "--", ".", "-f", "--force")
        ? "`git checkout -- <path>`・`git checkout .`・`-f` は作業ツリーの未コミットの変更を上書きする。"
        : null;
    case "restore": {
      const flags = shortFlags(args);
      const staged = has(args, "--staged") || flags.includes("S");
      const worktree = has(args, "--worktree") || flags.includes("W");
      return staged && !worktree
        ? null
        : "`git restore` は作業ツリーの未コミットの変更を上書きする（`--staged` だけなら index を戻すだけで安全）。";
    }
    case "stash":
      return has(args, "drop", "clear")
        ? "`git stash drop`・`clear` は退避した変更を消す。"
        : null;
    case "clean":
      return has(args, "--force") || shortFlags(args).includes("f")
        ? "`git clean -f` は追跡していないファイルを消す。"
        : null;
    case "switch":
      return has(args, "--discard-changes", "-f", "--force")
        ? "`git switch --discard-changes`・`-f` は作業ツリーの未コミットの変更を捨てる。"
        : null;
    default:
      return null;
  }
}

/** The reasons a whole command line throws away uncommitted work. */
export function findDiscards(line) {
  const reasons = [];
  for (const words of simpleCommands(line)) {
    const git = gitInvocation(words);
    const reason = git && discardReason(git);
    if (reason && !reasons.includes(reason)) reasons.push(reason);
  }
  return reasons;
}

const ALTERNATIVES =
  "変更を残したまま進めるなら `git stash push -m <理由>`（後で `git stash pop`）か、作業枝へ commit してから戻す。" +
  "index だけ戻すなら `git restore --staged <path>`。" +
  "本当に捨てる必要があるなら、同じコマンドをもう一度実行すると利用者の確認に回る。";

/** The hook's decision for a command, given the hashes this session was already denied. */
export function decide(command, deniedBefore) {
  const reasons = findDiscards(command);
  if (reasons.length === 0) return { decision: null };
  const key = createHash("sha256").update(command.trim()).digest("hex");
  if (deniedBefore.includes(key))
    return {
      decision: "ask",
      key,
      reason: `[git-guard] 取り消せない操作の 2 回目なので利用者に確認する。${reasons.join(" ")}`,
    };
  return {
    decision: "deny",
    key,
    reason: `[git-guard] ${reasons.join(" ")} ${ALTERNATIVES}`,
  };
}

function statePath(env, session, everywhere) {
  const dir = everywhere
    ? join(env.HOME || homedir(), ".claude", "state", "git-guard")
    : join(
        env.HOME || homedir(),
        ".claude",
        "projects-instructions",
        "git-guard",
      );
  mkdirSync(dir, { recursive: true });
  return join(
    dir,
    `${String(session || "unknown").replace(/[^A-Za-z0-9_-]/g, "_")}.json`,
  );
}

/**
 * `everywhere`: run as the global hook. It then skips Projects sessions, where the plugin
 * runs, so a command is not counted twice.
 */
export function run(input, { env = process.env, everywhere = false } = {}) {
  const projects = env.CLAUDE_CODE_PROJECTS_SESSION === "1";
  if (projects === everywhere) return null;
  if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash")
    return null;
  const command = input.tool_input?.command;
  if (typeof command !== "string") return null;
  const path = statePath(env, input.session_id, everywhere);
  let denied = [];
  try {
    denied = JSON.parse(readFileSync(path, "utf8")).denied ?? [];
  } catch {
    denied = [];
  }
  const result = decide(command, denied);
  if (result.decision === null) return null;
  if (result.decision === "deny") {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ denied: [...denied, result.key] })}\n`,
    );
    renameSync(tmp, path);
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: result.decision,
      permissionDecisionReason: result.reason,
    },
  };
}

async function main() {
  let input = {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    input = {};
  }
  try {
    const result = run(input, {
      everywhere: process.argv.includes("--everywhere"),
    });
    if (result !== null) process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`[git-guard] ${error?.message ?? error}\n`);
  }
  process.exitCode = 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
