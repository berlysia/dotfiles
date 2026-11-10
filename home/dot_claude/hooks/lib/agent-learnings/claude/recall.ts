import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { resolveRepoKey } from "../../repo-key.ts";
import type { RunGit } from "../../run-git.ts";
import {
  reduceTranscriptEntries,
  TRANSCRIPT_READ_MAX_BYTES,
} from "./transcript.ts";

export function isRecallPath(path: string, projectsDir: string): boolean {
  if (!isAbsolute(path) || resolve(path) !== path) return false;
  const local = relative(projectsDir, path);
  if (
    !local ||
    local === ".." ||
    local.startsWith(`..${sep}`) ||
    isAbsolute(local)
  )
    return false;
  try {
    if (realpathSync(projectsDir) !== projectsDir) return false;
    for (
      let parent = dirname(path);
      parent !== projectsDir;
      parent = dirname(parent)
    ) {
      if (!lstatSync(parent).isDirectory()) return false;
    }
    try {
      return lstatSync(path).isFile();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  } catch {
    return false;
  }
}

type ExportMessage = {
  role: string;
  blockType: string;
  content: string;
  turnIndex: number;
};

function isMessage(value: unknown): value is ExportMessage {
  if (value === null || typeof value !== "object") return false;
  const message = value as Partial<ExportMessage>;
  return (
    typeof message.role === "string" &&
    typeof message.blockType === "string" &&
    typeof message.content === "string" &&
    Number.isSafeInteger(message.turnIndex)
  );
}

export function readRecall(
  sessionId: string,
  repoKey: string,
  runGit: RunGit,
  extraRedact: readonly RegExp[],
): ReturnType<typeof reduceTranscriptEntries> | null {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sessionId))
    return null;
  try {
    const raw = execFileSync(
      "recall",
      ["export", sessionId, "--format", "json"],
      {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: TRANSCRIPT_READ_MAX_BYTES,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const { session, messages } = JSON.parse(raw);
    if (
      session?.sessionId !== sessionId ||
      typeof session.projectPath !== "string" ||
      !isAbsolute(session.projectPath) ||
      resolveRepoKey(session.projectPath, runGit) !== repoKey ||
      !Array.isArray(messages) ||
      !messages.every(isMessage)
    )
      return null;
    const entries = new Map<
      number,
      { role: string; blocks: ExportMessage[] }
    >();
    for (const message of messages) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      const turn = entries.get(message.turnIndex);
      if (turn === undefined)
        entries.set(message.turnIndex, {
          role: message.role,
          blocks: [message],
        });
      else if (turn.role === message.role) turn.blocks.push(message);
      else return null;
    }
    const region = [...entries.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, turn]) =>
        JSON.stringify({
          type: turn.role,
          message: {
            content: turn.blocks.map((block) => ({
              type: block.blockType,
              text: block.content,
            })),
          },
        }),
      )
      .join("\n");
    return reduceTranscriptEntries(region, extraRedact);
  } catch {
    return null;
  }
}
