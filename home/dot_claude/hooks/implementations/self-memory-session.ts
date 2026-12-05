import { runSelfMemoryCli } from "../lib/self-memory/cli.ts";

/**
 * Claude Code SessionStart: 利用者についての記憶（self-memory）の索引を足す。
 * clone が無い・読めない・締め切りを過ぎたときは何も出さず exit 0。
 * session.ts の項目とは別の項目で、並列に動く
 */
export function sessionOutput(index: string): string | null {
  if (index.trim() === "") return null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: index.trimEnd(),
    },
  });
}

if (import.meta.main) {
  try {
    const output = sessionOutput(runSelfMemoryCli(["index"]).stdout);
    if (output !== null) process.stdout.write(`${output}\n`);
  } catch {
    // 記憶の索引が無くてもセッションは始める
  }
  process.exitCode = 0;
}
