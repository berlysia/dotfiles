import { basename } from "node:path";
import { leadingWords } from "../command-words.ts";

// 外の内容（web、MCP、ネットワークを取るコマンドの出力）を読む道具の呼び出しかを決める（spec の WM-4）。
// Bash は単純コマンドの先頭の語だけを見る。`bash -c "…"` や `$(…)` の中は見ない
const NETWORK_COMMANDS = new Set(["curl", "wget", "gh"]);

export function readsOutsideContent(
  toolName: string,
  toolInput: Record<string, unknown> | null,
): boolean {
  return outsideContentReason(toolName, toolInput) !== null;
}

// 印の理由。道具の名前と、Bash なら該当するコマンドの先頭の 2 語まで（引数の値は秘密を含みうるので残さない）
export function outsideContentReason(
  toolName: string,
  toolInput: Record<string, unknown> | null,
): string | null {
  if (toolName === "WebFetch" || toolName === "WebSearch") return toolName;
  if (toolName.startsWith("mcp__")) return toolName;
  if (toolName !== "Bash") return null;
  const command = toolInput?.command;
  if (typeof command !== "string") return null;
  for (const words of leadingWords(command)) {
    const head = words[0];
    if (head === undefined || !NETWORK_COMMANDS.has(basename(head))) continue;
    const sub = words[1];
    const name = basename(head);
    return sub !== undefined && /^[a-z][a-z-]*$/.test(sub)
      ? `Bash: ${name} ${sub}`
      : `Bash: ${name}`;
  }
  return null;
}
