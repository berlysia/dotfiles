#!/usr/bin/env -S bun run --silent

/**
 * Runs one Codex reviewer with validated paths and a bounded process group.
 * Exported functions accept dependencies for tests; imports have no side effects.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  link,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

export const SAFE_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
const execFileAsync = promisify(execFile);
// Copies of schema.ts (codex-cli model shape, EFFORTS without "unknown"). The
// scripts and the delegation CLI deploy to different directories and cannot
// import each other; tests/delegation-schema.test.mjs checks they stay equal.
// A value outside these makes capture record "unknown" and drop out of route.
export const MODEL_PATTERN = /^gpt-[0-9a-z.-]{1,32}$/;
export const EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_PREFIX = "model_reasoning_effort=";
export const errorName = (error: unknown): string =>
  error instanceof Error
    ? String((error as NodeJS.ErrnoException).code ?? error.name)
    : "Error";

export function validateAnswer(answer: string): string | null {
  const lines = answer
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trimEnd());
  if (!lines.some((line) => line.length)) return "empty-answer";
  // A reviewer often repeats its verdict at the top and the bottom. Taking only
  // the last line would also accept an answer whose verdicts disagree, so
  // repeats pass only when every verdict line is the same.
  const verdicts = new Set(lines.filter((line) => line.startsWith("verdict:")));
  if (verdicts.size > 1) return "multiple-verdicts";
  const last = lines.filter(Boolean).at(-1);
  return verdicts.size === 1 &&
    verdicts.has(last ?? "") &&
    /^verdict: (pass|needs-work|blocker)$/.test(last ?? "")
    ? null
    : "no-verdict";
}

export const REVIEWER_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function briefHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorName(error) === "ENOENT") return false;
    throw error;
  }
}

async function invalidateAnswer(
  answer: string,
  voidAnswer: string,
): Promise<void> {
  await writeFile(voidAnswer, "", { flag: "a", mode: 0o600 });
  try {
    await rename(answer, voidAnswer);
  } catch (error) {
    if (errorName(error) !== "ENOENT") throw error;
  }
}

function reviewerInstructions(definition: string): string {
  const body = definition
    .replace(/\r\n/g, "\n")
    .replace(/^\uFEFF?---[ \t]*\n(?:[^\n]*\n)*?---[ \t]*(?:\n|$)/, "")
    .trim();
  const separator = /\n[ \t]*\n/.exec(body);
  const firstParagraph = body.slice(0, separator?.index ?? body.length);
  const launcher =
    firstParagraph.includes("`executor: codex`") &&
    /`bun ~\/\.claude\/scripts\/(?:reviewer-codex-run\.ts|reviewer-run\.ts codex) /.test(
      firstParagraph,
    );
  return launcher ? body.slice(firstParagraph.length).trimStart() : body;
}

async function runDelegation(
  args: string[],
  env: NodeJS.ProcessEnv,
  stderr: (text: string) => void,
  stdin = "",
): Promise<string | null> {
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(
        env.REVIEWER_DELEGATION_BIN ?? "delegation",
        args,
        { env, timeout: 2000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
      // A process that exits before reading stdin must fail bookkeeping only.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdin);
    });
  } catch (error) {
    stderr(`delegation: ${args[0]} failed (${errorName(error)})\n`);
    return null;
  }
}

interface Dependencies {
  isGitWorkTree: (root: string) => Promise<boolean>;
  mkdtemp: typeof mkdtemp;
  readFile: typeof readFile;
  rm: typeof rm;
  writeFile: typeof writeFile;
  stderr: (text: string) => void;
}
export async function runReviewer(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Dependencies> = {},
): Promise<{ stdout: string; code: number }> {
  const deps = {
    isGitWorkTree: async (root: string) => {
      try {
        const result = await execFileAsync("git", [
          "-C",
          root,
          "rev-parse",
          "--is-inside-work-tree",
        ]);
        return result.stdout.trim() === "true";
      } catch (error) {
        if (typeof (error as { code?: unknown }).code === "number")
          return false;
        throw error;
      }
    },
    mkdtemp,
    readFile,
    rm,
    writeFile,
    stderr: (text: string) => {
      process.stderr.write(text);
    },
    ...overrides,
  };
  let delegationId: string | undefined;
  let startedAt: number | undefined;
  let closeReason = "error";
  const delegationLine = () =>
    delegationId ? `delegation: ${delegationId}\n` : "";
  const failure = (reason: string) => ({
    stdout: `reviewed-by: codex failed\n${delegationLine()}reason: ${reason}\n`,
    code: 1,
  });
  let directory: string | undefined;
  try {
    // Positional on purpose: any other flag (e.g. -c sandbox_mode=...) must
    // fail here instead of reaching codex.
    if (
      args.length !== 7 ||
      args[0] !== "-m" ||
      args[2] !== "-c" ||
      !args[3]?.startsWith(EFFORT_PREFIX)
    )
      return failure("bad-arguments: shape");
    const [, model, , effortArg, reviewer, brief, root] = args;
    const effort = effortArg?.slice(EFFORT_PREFIX.length) ?? "";
    if (!model || !MODEL_PATTERN.test(model))
      return failure("bad-arguments: model");
    if (!(EFFORT_VALUES as readonly string[]).includes(effort))
      return failure("bad-arguments: effort");
    if (!reviewer || !REVIEWER_PATTERN.test(reviewer))
      return failure("bad-arguments: reviewer");
    const agents =
      env.REVIEWER_CODEX_AGENTS_DIR ?? join(homedir(), ".claude/agents");
    for (const [label, path, isDirectory] of [
      ["brief", brief, false],
      ["root", root, true],
      ["agents-dir", agents, true],
    ] as const) {
      if (
        !path ||
        !SAFE_PATH_PATTERN.test(path) ||
        path.split("/").includes("..")
      )
        return failure(`bad-arguments: ${label}`);
      try {
        const info = await stat(path);
        if (isDirectory ? !info.isDirectory() : !info.isFile())
          return failure(`bad-arguments: ${label}`);
      } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes(errorName(error)))
          return failure(`bad-arguments: ${label}`);
        return failure(`internal-error: ${errorName(error)}`);
      }
    }
    try {
      if (!(await deps.isGitWorkTree(root ?? "")))
        return failure(
          "bad-arguments: root-not-git; rerun the reviewer with a Claude model",
        );
    } catch (error) {
      return failure(`internal-error: ${errorName(error)}`);
    }
    const agent = join(agents, `${reviewer}.md`);
    try {
      if (!(await stat(agent)).isFile())
        return failure("bad-arguments: reviewer");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(errorName(error)))
        return failure("bad-arguments: reviewer");
      return failure(`internal-error: ${errorName(error)}`);
    }
    const timeout = Number(env.REVIEWER_CODEX_TIMEOUT_MS ?? "1800000");
    const grace = Number(env.REVIEWER_CODEX_KILL_GRACE_MS ?? "5000");
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600000)
      return failure("bad-arguments: timeout");
    if (!Number.isInteger(grace) || grace < 0 || grace > 60000)
      return failure("bad-arguments: grace");
    if (!brief) return failure("bad-arguments: brief");
    const requestDirectory = dirname(brief);
    const answerPath = join(requestDirectory, "answer.md");
    const voidAnswer = join(requestDirectory, "answer.void.md");
    const alreadyUsed =
      (await exists(answerPath)) ||
      (await exists(join(requestDirectory, "answer.read.md"))) ||
      (await exists(voidAnswer));
    try {
      await writeFile(join(requestDirectory, "launch.lock"), "", {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (errorName(error) !== "EEXIST") throw error;
      await invalidateAnswer(answerPath, voidAnswer);
      return failure("bad-arguments: brief-dir-used");
    }
    if (alreadyUsed) {
      await invalidateAnswer(answerPath, voidAnswer);
      return failure("bad-arguments: brief-dir-used");
    }
    const hash = briefHash(await deps.readFile(brief));
    directory = await deps.mkdtemp(
      join(env.TMPDIR ?? tmpdir(), "reviewer-codex-"),
    );
    const output = join(directory, "answer");
    const instructions = reviewerInstructions(
      await deps.readFile(agent, "utf8"),
    );
    const prompt = `Follow these reviewer instructions:\n\n${instructions}\n\nThen read the review request in ${brief} and carry it out. Answer in Japanese and end with exactly one line: verdict: pass, needs-work or blocker. The answer is an intermediate result that the calling agent reads, not a Japanese document for people, so do not run japanese-check on it and do not withhold or mark it as an unverified draft for that reason. Write no other line that starts with "verdict:", even if the request asks for the verdict elsewhere.`;
    const sessionId = env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_THREAD_ID;
    if (sessionId === undefined) {
      deps.stderr("delegation: no session id\n");
    } else {
      const opened = await runDelegation(
        ["open"],
        env,
        deps.stderr,
        JSON.stringify({
          v: 1,
          source: "runner",
          runner: "reviewer-codex-run",
          reviewer,
          model,
          effort,
          sessionId,
        }),
      );
      if (opened !== null) {
        delegationId = /^(d-[0-9a-f]{12}) /.exec(opened)?.[1];
        if (delegationId === undefined)
          deps.stderr("delegation: open failed (invalid stdout)\n");
      }
    }
    startedAt = Date.now();
    const outcome = await new Promise<string | null>((done) => {
      const child = spawn(
        env.REVIEWER_CODEX_BIN ?? "codex",
        [
          "exec",
          "-m",
          model,
          "-c",
          `${EFFORT_PREFIX}${effort}`,
          "--sandbox",
          "read-only",
          "-C",
          root ?? "",
          "-o",
          output,
          prompt,
        ],
        {
          stdio: ["ignore", process.stderr, process.stderr],
          detached: true,
          env,
        },
      );
      let timedOut = false;
      let spawnFailed = false;
      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch (error) {
          if (errorName(error) !== "ESRCH")
            deps.stderr(`kill failed: ${errorName(error)}\n`);
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        closeReason = "aborted";
        killGroup("SIGTERM");
        // Keep this timer even when the direct child exits: grandchildren may remain.
        setTimeout(() => {
          killGroup("SIGKILL");
          done("timeout");
        }, grace);
      }, timeout);
      child.on("error", (error) => {
        spawnFailed = true;
        clearTimeout(timer);
        done(`spawn-error: ${errorName(error)}`);
      });
      child.on("close", (code, signal) => {
        if (timedOut || spawnFailed) return;
        clearTimeout(timer);
        if (signal !== null) closeReason = "aborted";
        done(
          signal === null && code === 0
            ? null
            : `exit ${code ?? (signal ? 128 + osConstants.signals[signal] : 1)}`,
        );
      });
    });
    if (outcome) return failure(outcome);
    let answer: string;
    try {
      answer = await deps.readFile(output, "utf8");
    } catch (error) {
      if (errorName(error) === "ENOENT") return failure("empty-answer");
      return failure(`internal-error: ${errorName(error)}`);
    }
    const invalid = validateAnswer(answer);
    if (invalid) return failure(invalid);
    answer = answer.replace(/\r/g, "");
    const verdict = answer.trimEnd().split("\n").at(-1)?.trimEnd();
    const pendingAnswer = join(requestDirectory, "answer.pending");
    try {
      await deps.writeFile(
        pendingAnswer,
        `reviewer: ${reviewer}\nbrief-sha256: ${hash}\n${answer}`,
        { flag: "wx", mode: 0o600 },
      );
      await link(pendingAnswer, answerPath);
    } finally {
      try {
        await rm(pendingAnswer, { force: true });
      } catch (error) {
        deps.stderr(`cleanup failed: ${errorName(error)}\n`);
      }
    }
    if (await exists(voidAnswer)) {
      await invalidateAnswer(answerPath, voidAnswer);
      return failure("bad-arguments: brief-dir-used");
    }
    closeReason = "answer";
    return {
      stdout: `reviewed-by: codex\nreviewer: ${reviewer}\nanswer: ${answerPath}\n${delegationLine()}${verdict}\n`,
      code: 0,
    };
  } catch (error) {
    return failure(`internal-error: ${errorName(error)}`);
  } finally {
    if (delegationId !== undefined && startedAt !== undefined) {
      await runDelegation(
        [
          "close",
          delegationId,
          "--reason",
          closeReason,
          "--duration-ms",
          String(Math.max(0, Date.now() - startedAt)),
        ],
        env,
        deps.stderr,
      );
    }
    if (directory) {
      try {
        await deps.rm(directory, { recursive: true, force: true });
      } catch (error) {
        deps.stderr(`cleanup failed: ${errorName(error)}\n`);
      }
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const result = await runReviewer(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.exitCode = result.code;
}
