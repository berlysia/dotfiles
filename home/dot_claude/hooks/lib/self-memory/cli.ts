import {
  memoryJson,
  memoryResult,
  type MemoryRead,
  type MemoryReason,
} from "../memory-result.ts";
import {
  renderEntry,
  renderIndex,
  indexLine,
  renderLines,
  sortEntries,
} from "./frame.ts";
import { deadlineAfter, spawnGit, type RunGitFn } from "./git.ts";
import {
  propose,
  spawnGh,
  type RunGhFn,
  type ProposeInput,
} from "./propose.ts";
import {
  REPO_SLUG,
  defaultCloneDir,
  hasClone,
  readCommittedEntries,
} from "./repo.ts";

// self-memory CLI: index・show・status・pull・propose。
// 読む経路は commit 済みの main だけ、書く経路は propose（PR）だけ

export const INDEX_DEADLINE_MS = 1500;
const READ_DEADLINE_MS = 5000;

export type CliDeps = {
  cloneDir?: string;
  runGit?: RunGitFn;
  runGh?: RunGhFn;
  today?: () => string;
  randomHex?: () => string;
  now?: () => number;
};

export type CliResult = { exitCode: number; stdout: string; stderr: string };

const out = (stdout: string, exitCode = 0): CliResult => ({
  exitCode,
  stdout,
  stderr: "",
});
const err = (stderr: string, exitCode: number): CliResult => ({
  exitCode,
  stdout: "",
  stderr,
});

const HELP = `usage: self-memory <command> [--help]
  index [--with-status]    開始時の索引。指定時は本文と取得結果を JSON で返す
  show --id <id>           1 件を出す
  show --grep <語>         title・本文に語を含む件の索引（複数語は AND）
  status                   件数・origin との差・開いている PR の数
  pull                     origin/main へ fast-forward する
  propose --kind <k> --title <t> --body <b> --source <s> [--since YYYY-MM-DD]
          [--origin awai --id awai-<id>] [--via-api]
                           entry を PR で提案する（main には直接書かない）
  help, --help, -h         この説明を出す（各コマンドの後ろに付けても同じ）
`;

type Parsed = {
  command: string;
  flags: Map<string, string[]>;
  bools: Set<string>;
  unknown: string[];
};

const VALUE_FLAGS = new Set([
  "id",
  "grep",
  "kind",
  "title",
  "body",
  "source",
  "since",
  "origin",
]);
const BOOL_FLAGS = new Set(["via-api", "help", "with-status"]);

function parseArgs(argv: readonly string[]): Parsed {
  const [command = "", ...rest] = argv;
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  const unknown: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "-h") {
      bools.add("help");
      continue;
    }
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(arg);
    if (m === null) {
      unknown.push(arg);
      continue;
    }
    const name = m[1] as string;
    if (BOOL_FLAGS.has(name) && m[2] === undefined) {
      bools.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      unknown.push(arg);
      continue;
    }
    let value = m[2];
    if (value === undefined) {
      value = rest[i + 1];
      i += 1;
    }
    if (value === undefined) {
      unknown.push(arg);
      continue;
    }
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command, flags, bools, unknown };
}

const single = (p: Parsed, name: string): string | undefined => {
  const values = p.flags.get(name);
  return values === undefined ? undefined : values[values.length - 1];
};

export function readIndexDetailed(
  deps: CliDeps,
  method: "hook" | "cli",
): MemoryRead {
  const cloneDir = deps.cloneDir ?? defaultCloneDir();
  const read = readCommittedEntries(
    { cloneDir, runGit: deps.runGit, now: deps.now },
    deadlineAfter(INDEX_DEADLINE_MS, (deps.now ?? Date.now)()),
  );
  const result = (
    reason: MemoryReason,
    text = "",
    external: boolean | null = null,
  ): MemoryRead => ({
    text,
    results: [
      memoryResult({
        source: "self-memory",
        scope: "personal",
        phase: "session",
        method,
        reason,
        external,
        partial: text !== "",
      }),
    ],
  });
  if (!read.ok) return result(read.reason);
  const invalid = read.invalid > 0 || read.skipped > 0;
  const index = renderIndex(read.entries);
  if (index === null) return result(invalid ? "invalid-data" : "no-match");
  // Only the renderer emits a separate omission line. Titles are sanitized
  // to a single line and every actual entry starts with a bracketed kind.
  const limited = /^- 他 [0-9]+ 件$/.test(index.split("\n").at(-2) ?? "");
  return result(
    invalid ? "invalid-data" : limited ? "limit" : "ok",
    `${index}\n`,
    read.entries.some((entry) => entry.origin === "awai"),
  );
}

function cmdShow(p: Parsed, deps: CliDeps): CliResult {
  const cloneDir = deps.cloneDir ?? defaultCloneDir();
  const id = single(p, "id");
  const greps = p.flags.get("grep") ?? [];
  if ((id === undefined) === (greps.length === 0))
    return err("self-memory show: --id か --grep のどちらか 1 つを渡す\n", 2);
  const read = readCommittedEntries(
    { cloneDir, runGit: deps.runGit, now: deps.now },
    deadlineAfter(READ_DEADLINE_MS, (deps.now ?? Date.now)()),
  );
  if (!read.ok) return err(`self-memory show: 読めない（${read.reason}）\n`, 1);
  if (id !== undefined) {
    const entry = read.entries.find((e) => e.id === id);
    if (entry === undefined) return err(`self-memory show: 無い（${id}）\n`, 1);
    return out(`${renderEntry(entry)}\n`);
  }
  const words = greps
    .flatMap((g) => g.split(/\s+/))
    .filter((w) => w !== "")
    .map((w) => w.toLowerCase());
  const hits = sortEntries(read.entries).filter((entry) => {
    const text = `${entry.title}\n${entry.body}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  if (hits.length === 0) return out("");
  return out(`${renderLines(hits.map(indexLine))}\n`);
}

function behindState(cloneDir: string, run: RunGitFn): string {
  const git = (args: string[], timeoutMs = 5000) =>
    run(args, { cwd: cloneDir, timeoutMs, env: "network" });
  if (
    !git([
      "fetch",
      "--quiet",
      "origin",
      // fetch の refspec が無い clone でも origin/main を更新する
      "+refs/heads/main:refs/remotes/origin/main",
    ]).ok
  )
    return "unknown";
  const local = git(["rev-parse", "refs/heads/main"]);
  const remote = git(["rev-parse", "refs/remotes/origin/main"]);
  if (!local.ok || !remote.ok) return "unknown";
  if (local.stdout.toString().trim() === remote.stdout.toString().trim())
    return "0";
  if (
    !git([
      "merge-base",
      "--is-ancestor",
      "refs/heads/main",
      "refs/remotes/origin/main",
    ]).ok
  )
    return "diverged";
  const count = git([
    "rev-list",
    "--count",
    "refs/heads/main..refs/remotes/origin/main",
  ]);
  return count.ok ? count.stdout.toString().trim() : "unknown";
}

function cmdStatus(deps: CliDeps): CliResult {
  const cloneDir = deps.cloneDir ?? defaultCloneDir();
  if (!hasClone(cloneDir)) return out("self-memory: clone なし\n");
  const run = deps.runGit ?? spawnGit;
  const lines: string[] = [];
  const behind = behindState(cloneDir, run);
  const read = readCommittedEntries(
    { cloneDir, runGit: run, now: deps.now },
    deadlineAfter(READ_DEADLINE_MS, (deps.now ?? Date.now)()),
  );
  lines.push(
    read.ok
      ? `entries: ${read.entries.length} invalid: ${read.invalid}`
      : `entries: 読めない（${read.reason}）`,
  );
  lines.push(`behind: ${behind}`);
  const prs = (deps.runGh ?? spawnGh)([
    "api",
    `repos/${REPO_SLUG}/pulls?state=open&per_page=100`,
    "--jq",
    "length",
  ]);
  lines.push(`open-prs: ${prs.ok ? prs.stdout.trim() : "unknown"}`);
  return out(`${lines.join("\n")}\n`);
}

function cmdPull(deps: CliDeps): CliResult {
  const cloneDir = deps.cloneDir ?? defaultCloneDir();
  if (!hasClone(cloneDir)) return err("self-memory pull: clone なし\n", 1);
  const run = deps.runGit ?? spawnGit;
  const git = (args: string[]) =>
    run(args, { cwd: cloneDir, timeoutMs: 30_000, env: "network" });
  const head = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!head.ok || head.stdout.toString().trim() !== "main")
    return err("self-memory pull: HEAD が main でない\n", 1);
  const state = behindState(cloneDir, run);
  if (state === "0") return out("self-memory pull: 最新\n");
  if (state === "diverged")
    return err(
      "self-memory pull: diverged（main が origin/main と分かれている）\n",
      1,
    );
  if (state === "unknown")
    return err("self-memory pull: origin を読めない\n", 1);
  if (!git(["merge", "--quiet", "--ff-only", "refs/remotes/origin/main"]).ok)
    return err("self-memory pull: fast-forward できない\n", 1);
  return out(`self-memory pull: ${state} commit 進めた\n`);
}

function cmdPropose(p: Parsed, deps: CliDeps): CliResult {
  const input: ProposeInput = {
    kind: single(p, "kind"),
    title: single(p, "title"),
    body: single(p, "body"),
    source: single(p, "source"),
    since: single(p, "since"),
    origin: single(p, "origin"),
    id: single(p, "id"),
    viaApi: p.bools.has("via-api"),
  };
  return propose(input, {
    cloneDir: deps.cloneDir ?? defaultCloneDir(),
    runGit: deps.runGit,
    runGh: deps.runGh,
    today: deps.today,
    randomHex: deps.randomHex,
  });
}

export function runSelfMemoryCli(
  argv: readonly string[],
  deps: CliDeps = {},
): CliResult {
  const p = parseArgs(argv);
  if (
    argv
      .slice(1)
      .some(
        (arg) => arg === "--with-status" || arg.startsWith("--with-status="),
      ) &&
    (p.command !== "index" || argv.length !== 2 || !p.bools.has("with-status"))
  )
    return err("self-memory: use index --with-status alone\n", 2);
  if (["", "help", "--help", "-h"].includes(p.command) || p.bools.has("help"))
    return out(HELP);
  if (p.unknown.length > 0)
    return err(`self-memory: 知らない引数: ${p.unknown.join(" ")}\n`, 2);
  switch (p.command) {
    case "index": {
      // Session hooks import this module and call the plain index command.
      const read = readIndexDetailed(
        deps,
        import.meta.main || p.bools.has("with-status") ? "cli" : "hook",
      );
      return out(
        p.bools.has("with-status")
          ? memoryJson(read.text, read.results)
          : read.text,
      );
    }
    case "show":
      return cmdShow(p, deps);
    case "status":
      return cmdStatus(deps);
    case "pull":
      return cmdPull(deps);
    case "propose":
      return cmdPropose(p, deps);
    default:
      return err(`self-memory: 知らないコマンド: ${p.command}\n${HELP}`, 2);
  }
}

if (import.meta.main) {
  const result = runSelfMemoryCli(process.argv.slice(2));
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
