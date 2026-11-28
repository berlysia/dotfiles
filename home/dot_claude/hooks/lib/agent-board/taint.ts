import { basename } from "node:path";
import { leadingWords } from "../command-words.ts";

// 外の内容（web、MCP、ネットワークを取るコマンドの出力）を読む道具の呼び出しかを決める（spec の WM-4）。
// Bash は単純コマンドの先頭の語だけを見る。`bash -c "…"` や `$(…)` の中は見ない
const NETWORK_COMMANDS = new Set(["curl", "wget", "gh"]);

export function readsOutsideContent(
  toolName: string,
  toolInput: Record<string, unknown> | null,
): boolean {
  if (toolName === "WebFetch" || toolName === "WebSearch") return true;
  if (toolName.startsWith("mcp__")) return true;
  if (toolName !== "Bash") return false;
  const command = toolInput?.command;
  if (typeof command !== "string") return false;
  return leadingWords(command).some((words) => {
    const head = words[0];
    return head !== undefined && NETWORK_COMMANDS.has(basename(head));
  });
}
