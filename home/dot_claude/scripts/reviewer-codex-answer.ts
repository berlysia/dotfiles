#!/usr/bin/env -S bun run --silent

import { readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  briefHash,
  errorName,
  exists,
  REVIEWER_PATTERN,
  SAFE_PATH_PATTERN,
  validateAnswer,
} from "./reviewer-codex-run.ts";

export async function readReviewerAnswer(
  args: string[],
  read: typeof readFile = readFile,
): Promise<{ stdout: string; code: number }> {
  const failure = (reason: string) => ({
    stdout: `answer-invalid: ${reason}\n`,
    code: 1,
  });
  const [brief, reviewer] = args;
  if (
    args.length !== 2 ||
    !brief ||
    !SAFE_PATH_PATTERN.test(brief) ||
    brief.split("/").includes("..") ||
    !reviewer ||
    !REVIEWER_PATTERN.test(reviewer)
  ) {
    return failure("arguments");
  }
  const directory = dirname(brief);
  const answerPath = join(directory, "answer.md");
  const voidAnswer = join(directory, "answer.void.md");
  try {
    if (await exists(voidAnswer)) return failure("missing");
    const content = await read(answerPath, "utf8");
    const firstBreak = content.indexOf("\n");
    const secondBreak = content.indexOf("\n", firstBreak + 1);
    if (
      firstBreak < 0 ||
      content.slice(0, firstBreak) !== `reviewer: ${reviewer}`
    ) {
      return failure("reviewer");
    }
    const hash = briefHash(await read(brief));
    if (
      secondBreak < 0 ||
      content.slice(firstBreak + 1, secondBreak) !== `brief-sha256: ${hash}`
    ) {
      return failure("stale");
    }
    const answer = content.slice(secondBreak + 1);
    const invalid = validateAnswer(answer);
    if (invalid) return failure(invalid);
    await rename(answerPath, join(directory, "answer.read.md"));
    if (await exists(voidAnswer)) return failure("missing");
    return { stdout: answer, code: 0 };
  } catch (error) {
    const code = errorName(error);
    return failure(code === "ENOENT" ? "missing" : `read-${code}`);
  }
}

if (import.meta.main) {
  const result = await readReviewerAnswer(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.exitCode = result.code;
}
