// git-sequential-stage: stage chosen hunks of a patch file into the index,
// using only the git CLI (no second implementation reading the repository).
// Same usage as github.com/syou6162/git-sequential-stage, whose go-git status
// check misread repositories (extensions.worktreeconfig, some pack layouts)
// and then reported every file as already staged.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import {
  buildPatch,
  countHunks,
  type FileDiff,
  type Hunk,
  type IndexState,
  parsePatch,
  selectHunks,
  SpecError,
} from "./patch.ts";

const USAGE = `git-sequential-stage: stage chosen hunks of a patch into the git index

Usage:
  git-sequential-stage stage -patch=<file> -hunk=<path>:<n,m|*> [-hunk=...]
  git-sequential-stage count-hunks
  git-sequential-stage -h | --help

stage        Stage the given hunks (1-based, as count-hunks numbers them) of
             <file>, a patch made with \`git diff HEAD\`. "<path>:*" stages the
             whole file. Either every hunk is staged or none is. Refuses when
             the index already has staged changes. The working tree is not
             changed.
count-hunks  Print "<path>: <n>" for each file in \`git diff HEAD\`
             ("<path>: *" for binary files and changes without hunks).

Exit codes: 0 done, 1 not staged (bad hunk, git error, staged changes), 2 usage.
Set GIT_SEQUENTIAL_STAGE_VERBOSE=1 to print a patch that git refused.
`;

class UsageError extends Error {}
class HelpRequest extends Error {}
class StageError extends Error {}

type GitResult = { status: number; stdout: string; stderr: string };

function git(
  args: string[],
  opts: { input?: string; env?: NodeJS.ProcessEnv } = {},
): GitResult {
  const r = spawnSync("git", args, {
    input: opts.input,
    env: opts.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw new StageError(`could not run git: ${r.error.message}`);
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function gitOk(
  args: string[],
  opts: { input?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const r = git(args, opts);
  if (r.status !== 0) {
    throw new StageError(
      `git ${args.join(" ")} failed:\n${r.stderr.trimEnd()}`,
    );
  }
  return r.stdout;
}

// Fixed diff options so the numbering does not depend on user config.
const DIFF_ARGS = [
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
];

function diffHead(): string {
  const head = git(["rev-parse", "--verify", "-q", "HEAD"]);
  const base =
    head.status === 0
      ? "HEAD"
      : gitOk(["hash-object", "-t", "tree", "/dev/null"]).trim();
  return gitOk([...DIFF_ARGS, base]);
}

function parseStageArgs(args: string[]): { patch: string; specs: string[] } {
  let patch: string | null = null;
  const specs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-h" || arg === "--help") throw new HelpRequest();
    const m = /^--?(patch|hunk)(?:=(.*))?$/s.exec(arg);
    if (!m) throw new UsageError(`unknown argument: ${arg}`);
    let value = m[2];
    if (value === undefined) {
      value = args[++i];
      if (value === undefined) throw new UsageError(`-${m[1]} needs a value`);
    }
    if (m[1] === "patch") patch = value;
    else specs.push(value);
  }
  if (patch === null) throw new UsageError("-patch is required");
  if (specs.length === 0)
    throw new UsageError("at least one -hunk is required");
  return { patch, specs };
}

function isIntentToAdd(path: string, env: NodeJS.ProcessEnv): boolean {
  // An intent-to-add entry is "added" between the index and the working tree,
  // and absent from \`diff --cached\`.
  const out = gitOk(
    [
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      "--",
      `:(literal)${path}`,
    ],
    { env },
  );
  return out.trimEnd() !== "";
}

function indexState(env: NodeJS.ProcessEnv): IndexState {
  return {
    modeOf(path: string) {
      const out = gitOk(["ls-files", "-s", "--", `:(literal)${path}`], { env });
      const line = out.split("\n").find((l) => l.endsWith(`\t${path}`));
      if (!line || isIntentToAdd(path, env)) return null;
      return line.split(" ")[0] ?? null;
    },
  };
}

function absoluteGitPath(name: string): string {
  return gitOk([
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    name,
  ]).trimEnd();
}

function refuseWhenStaged(): void {
  const staged = gitOk([
    "diff",
    "--cached",
    "--name-status",
    "--no-renames",
  ]).trimEnd();
  if (staged === "") return;
  throw new StageError(
    "SAFETY_CHECK_FAILED: staging_area_not_clean\n\n" +
      `STAGED_FILES:\n${staged
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n")}\n\n` +
      "Commit them (git commit) or unstage them (git reset -q) first.",
  );
}

function applyCached(
  patch: string,
  env: NodeJS.ProcessEnv,
  label: string,
): void {
  const r = git(["apply", "--cached", "--whitespace=nowarn", "-"], {
    input: patch,
    env,
  });
  if (r.status === 0) return;
  const reverse = git(["apply", "--cached", "--reverse", "--check", "-"], {
    input: patch,
    env,
  });
  if (reverse.status === 0) throw new StageError(`${label} is already staged`);
  if (process.env.GIT_SEQUENTIAL_STAGE_VERBOSE === "1") {
    process.stderr.write(
      `--- patch git refused (${label}) ---\n${patch}--- end ---\n`,
    );
  }
  throw new StageError(
    `git apply --cached refused ${label}:\n${r.stderr.trimEnd()}`,
  );
}

function stageFile(
  file: FileDiff,
  hunks: number[] | "all",
  env: NodeJS.ProcessEnv,
): void {
  const name = (file.newPath ?? file.oldPath) as string;
  if (hunks === "all" && (file.isBinary || file.hunks.length === 0)) {
    const paths = [file.oldPath, file.newPath].filter(
      (p): p is string => p !== null,
    );
    gitOk(["add", "-A", "--", ...new Set(paths.map((p) => `:(literal)${p}`))], {
      env,
    });
    return;
  }
  const numbers = hunks === "all" ? file.hunks.map((_, n) => n) : hunks;
  // One hunk per apply: each header is decided from the index as it is then,
  // and git finds each hunk by its context (line offsets from earlier commits).
  for (const n of numbers) {
    const hunk = file.hunks[n] as Hunk; // selectHunks checked the range
    const state = indexState(env);
    const patch = buildPatch(file, [hunk], state);
    // A patch that creates the new path cannot apply over its intent-to-add
    // entry on every git version; drop that entry from the work index first.
    if (
      file.newPath !== null &&
      /^(new file mode|rename to) /m.test(patch) &&
      isIntentToAdd(file.newPath, env)
    ) {
      gitOk(["update-index", "--force-remove", "--", file.newPath], { env });
    }
    applyCached(patch, env, `hunk ${n + 1} of "${name}"`);
  }
}

function stage(args: string[]): void {
  const { patch, specs } = parseStageArgs(args);
  let text: string;
  try {
    text = readFileSync(patch, "utf8");
  } catch (error) {
    throw new StageError(
      `cannot read patch ${patch}: ${(error as Error).message}`,
    );
  }
  const selections = selectHunks(parsePatch(text), specs);
  refuseWhenStaged();

  const index = absoluteGitPath("index");
  const lock = `${index}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new StageError(
        `${lock} exists: another git process is running, or one crashed and left it`,
      );
    }
    throw error;
  }
  closeSync(fd);
  const work = `${index}.git-sequential-stage-${process.pid}`;
  const cleanup = () => {
    rmSync(work, { force: true });
    rmSync(lock, { force: true });
  };
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup();
    process.kill(process.pid, signal);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (existsSync(index)) copyFileSync(index, work);
    const env = { ...process.env, GIT_INDEX_FILE: work };
    for (const { file, hunks } of selections) stageFile(file, hunks, env);
    if (existsSync(work)) renameSync(work, index);
  } finally {
    cleanup();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  process.stdout.write("Successfully staged specified hunks\n");
}

export function run(argv: string[]): number {
  const [command, ...rest] = argv;
  try {
    if (
      command === undefined ||
      command === "-h" ||
      command === "--help" ||
      command === "help"
    ) {
      process.stdout.write(USAGE);
      return command === undefined ? 2 : 0;
    }
    if (command === "count-hunks") {
      if (rest.length === 1 && (rest[0] === "-h" || rest[0] === "--help"))
        throw new HelpRequest();
      if (rest.length > 0)
        throw new UsageError(
          `count-hunks takes no arguments: ${rest.join(" ")}`,
        );
      const lines = countHunks(parsePatch(diffHead()));
      if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    }
    if (command === "stage") {
      stage(rest);
      return 0;
    }
    throw new UsageError(`unknown command: ${command}`);
  } catch (error) {
    if (error instanceof HelpRequest) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (error instanceof UsageError) {
      process.stderr.write(
        `git-sequential-stage: ${error.message}\n\n${USAGE}`,
      );
      return 2;
    }
    if (error instanceof SpecError || error instanceof StageError) {
      process.stderr.write(`git-sequential-stage: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

if (import.meta.main) process.exitCode = run(process.argv.slice(2));
