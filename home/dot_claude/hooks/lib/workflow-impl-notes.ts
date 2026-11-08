import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sanitizeForDisplay } from "./sanitize-display.ts";

export function countPendingImplNotes(
  content: string,
  heading?: string,
): number {
  let inSection = heading === undefined;
  let count = 0;
  for (const line of content.split(/\r?\n/)) {
    if (heading !== undefined && /^#{1,2}[ \t]+/.test(line)) {
      inSection = line.trimEnd() === `## ${heading}`;
    } else if (inSection && /^[ \t]*- \[ \](?:[ \t]|$)/.test(line)) {
      count++;
    }
  }
  return count;
}

export function readImplNotes(wfDir: string): {
  content: string;
  notice: string | null;
} {
  const path = resolve(wfDir, "impl-notes.md");
  try {
    const content = readFileSync(path, "utf8");
    const pending = countPendingImplNotes(content);
    return {
      content,
      notice:
        pending === 0
          ? null
          : `impl-notes: 未処理 ${pending} 件 — ${sanitizeForDisplay(path)}`,
    };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code === "ENOENT") return { content: "", notice: null };
    return {
      content: "",
      notice: `impl-notes.md を読めなかった: ${sanitizeForDisplay(failure.message)} — ${sanitizeForDisplay(path)}`,
    };
  }
}
