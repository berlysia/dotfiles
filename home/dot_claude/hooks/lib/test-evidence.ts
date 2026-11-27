import { closeSync, constants, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type EvidenceRecord =
  | {
      at: string;
      doc: string;
      hash: string;
      kind: "none";
      exit: null;
      data: { reason: string };
    }
  | {
      at: string;
      doc: string;
      hash: string;
      kind: "run";
      exit: number;
      data: {
        argv: string[];
        tail: string;
        fresh: string[];
        trackedTests: string[];
      };
    };

function stringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

export function parseEvidenceLine(line: string): EvidenceRecord | null {
  const parts = line.split("\t");
  if (parts.length !== 6) return null;
  const [at, doc, hash, kind, exit, payload] = parts;
  if (
    !at ||
    Number.isNaN(Date.parse(at)) ||
    !doc ||
    !/^plan(?:-\d+)?\.md$/.test(doc) ||
    !hash ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    !payload
  )
    return null;
  try {
    const data: unknown = JSON.parse(payload);
    if (!data || typeof data !== "object") return null;
    if (
      kind === "none" &&
      exit === "-" &&
      "reason" in data &&
      typeof data.reason === "string" &&
      data.reason.trim()
    ) {
      return { at, doc, hash, kind, exit: null, data: { reason: data.reason } };
    }
    if (
      kind === "run" &&
      exit &&
      /^\d+$/.test(exit) &&
      "argv" in data &&
      stringArray(data.argv) &&
      "tail" in data &&
      typeof data.tail === "string" &&
      "fresh" in data &&
      stringArray(data.fresh) &&
      "trackedTests" in data &&
      stringArray(data.trackedTests)
    ) {
      return {
        at,
        doc,
        hash,
        kind,
        exit: Number(exit),
        data: {
          argv: data.argv,
          tail: data.tail,
          fresh: data.fresh,
          trackedTests: data.trackedTests,
        },
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function readEvidence(wfDir: string): EvidenceRecord[] {
  try {
    const fd = openSync(
      resolve(wfDir, "test-evidence.log"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      return readFileSync(fd, "utf8")
        .split("\n")
        .map(parseEvidenceLine)
        .filter((record): record is EvidenceRecord => record !== null);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

import { spawn, spawnSync } from "node:child_process";
import { lstatSync, realpathSync, statSync, writeSync } from "node:fs";
import { basename, dirname, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { loadRedactList, sanitize } from "./redact-secrets.ts";
import { sanitizeForDisplay } from "./sanitize-display.ts";

function clean(value: string): string {
  return sanitizeForDisplay(sanitize(value, loadRedactList()).text);
}

export function appendEvidence(
  wfDir: string,
  doc: string,
  hash: string,
  kind: "run" | "none",
  exit: number | null,
  data: object,
): void {
  const fd = openSync(
    resolve(wfDir, "test-evidence.log"),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const line = `${new Date().toISOString()}\t${doc}\t${hash}\t${kind}\t${exit ?? "-"}\t${JSON.stringify(data)}\n`;
    if (writeSync(fd, line) !== Buffer.byteLength(line))
      throw new Error("incomplete evidence write");
  } finally {
    closeSync(fd);
  }
}

export function recordNone(
  wfDir: string,
  doc: string,
  hash: string,
  reason: string,
): void {
  appendEvidence(wfDir, doc, hash, "none", null, { reason: clean(reason) });
}

function testName(path: string): boolean {
  return (
    path
      .split(sep)
      .slice(0, -1)
      .some((part) => ["test", "tests", "__tests__", "spec"].includes(part)) ||
    /^(?:test[_-].*|.*[._-](?:test|spec)\..*)$/.test(basename(path))
  );
}

/** The part of a git run that classify reads. */
export interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Runs `git -C <dir> <argv>` for classify; recordRun takes another for tests. */
export type GitRunner = (dir: string, argv: string[]) => GitResult;

function spawnGit(dir: string, argv: string[]): GitResult {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  env.LC_ALL = "C";
  return spawnSync("git", ["-C", dir, "-c", "core.fsmonitor=false", ...argv], {
    env,
    encoding: "utf8",
  });
}

function classify(
  args: string[],
  error: (message: string) => void,
  runGit: GitRunner,
): { files: number; fresh: string[]; trackedTests: string[] } {
  let files = 0;
  const fresh: string[] = [];
  const trackedTests: string[] = [];
  for (const arg of args) {
    let path: string;
    let directory: boolean;
    try {
      path = realpathSync(arg);
      const st = statSync(path);
      directory = st.isDirectory();
      if (!directory && !st.isFile()) continue;
    } catch {
      continue;
    }
    if (!directory) files++;
    const gitDir = directory ? path : dirname(path);
    const git = (argv: string[]) => runGit(gitDir, argv);
    const worktree = git(["rev-parse", "--is-inside-work-tree"]);
    if (worktree.status !== 0) {
      if (!worktree.error && /not a git repository/i.test(worktree.stderr)) {
        if (!directory && testName(path)) fresh.push(clean(path));
      } else
        error(
          `git classification failed for ${clean(path)}: ${clean(worktree.error?.message ?? worktree.stderr)}`,
        );
      continue;
    }
    if (worktree.stdout.trim() !== "true") continue;
    if (directory) {
      trackedTests.push(clean(path));
      continue;
    }
    if (!testName(path)) continue;
    const tracked = git(["ls-files", "--error-unmatch", "--", path]);
    if (tracked.status === 0) trackedTests.push(clean(path));
    else if (tracked.status === 1 && !tracked.error) fresh.push(clean(path));
    else
      error(
        `git classification failed for ${clean(path)}: ${clean(tracked.error?.message ?? tracked.stderr)}`,
      );
  }
  return { files, fresh, trackedTests };
}

export async function recordRun(
  wfDir: string,
  doc: string,
  hash: string,
  argv: string[],
  options: {
    timeoutMs?: number;
    output?: (chunk: string) => void;
    error?: (message: string) => void;
    git?: GitRunner;
  } = {},
): Promise<number> {
  const output =
    options.output ?? ((chunk: string) => process.stdout.write(chunk));
  const error =
    options.error ??
    ((message: string) => process.stderr.write(`${message}\n`));
  const classification = classify(
    argv.slice(1),
    error,
    options.git ?? spawnGit,
  );
  let captured = "";
  let stdoutEndsLine = true;
  const [command, ...args] = argv;
  if (!command) {
    error("missing command");
    return 1;
  }
  const outcome = await new Promise<{
    code: number | null;
    signal: string | null;
    timedOut: boolean;
    failure?: string;
  }>((done) => {
    let finished = false;
    const child = spawn(command, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (result: {
      code: number | null;
      signal: string | null;
      timedOut: boolean;
      failure?: string;
    }) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(result);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* The child may have already exited. */
      }
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ code: null, signal: null, timedOut: true });
    }, options.timeoutMs ?? 120_000);
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout.on("data", (chunk: Buffer) => {
      const value = stdoutDecoder.write(chunk);
      captured += value;
      stdoutEndsLine = chunk[chunk.length - 1] === 10;
      if (options.output) options.output(value);
      else process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const value = stderrDecoder.write(chunk);
      captured += value;
      if (options.error) options.error(value);
      else process.stderr.write(chunk);
    });
    child.on("error", (err) =>
      finish({
        code: null,
        signal: null,
        timedOut: false,
        failure: err.message,
      }),
    );
    child.on("exit", (code, signal) => {
      captured += stdoutDecoder.end() + stderrDecoder.end();
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ code, signal, timedOut: false });
    });
  });
  if (outcome.timedOut) {
    error("command timed out");
    return 1;
  }
  if (outcome.failure) {
    error(`command failed to start: ${outcome.failure}`);
    return 1;
  }
  const failures = [
    classification.files === 0 ? "no existing file argument" : "",
    outcome.code === null ? "command did not exit with a code" : "",
    captured.length === 0 ? "command produced no output" : "",
  ].filter(Boolean);
  if (failures.length || outcome.code === null) {
    error(failures.join("; "));
    return 1;
  }
  const redacted = sanitize(captured, loadRedactList()).text;
  const lines = redacted.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const tail = lines.slice(-20).map(sanitizeForDisplay).join("\n");
  try {
    appendEvidence(wfDir, doc, hash, "run", outcome.code, {
      argv: argv.map(clean),
      tail,
      fresh: classification.fresh,
      trackedTests: classification.trackedTests,
    });
  } catch (err) {
    error(`could not append evidence: ${String(err)}`);
    return 1;
  }
  output(
    `${stdoutEndsLine ? "" : "\n"}recorded: exit=${outcome.code} hash=${hash.slice(0, 12)}\n`,
  );
  return 0;
}

export function isRegularDocument(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}
