// 各 harness の記録の 1 行から、ユーザーの発言とエージェントの文の本文だけを取り出す。
// 道具の呼び出しと結果、hook や system-reminder の注入文、subagent の記録は取らない。
//
// 取るレコード:
// | harness | 行                                                        | role      |
// | claude  | type=user、content が文字列か text ブロックだけ、isMeta でない | user      |
// | claude  | type=assistant の text ブロック                             | assistant |
// | codex   | event_msg の item_completed で item.type=UserMessage の text  | user      |
// | codex   | event_msg の item_completed で item.type=AgentMessage の text | assistant |
// 取らないもの: claude の isSidechain・isCompactSummary・tool_result・`<` で始まる注入文、
// codex の response_item（同じ発言の重複と、AGENTS.md や環境の注入を含む）、subagent の rollout。

export type Harness = "claude" | "codex";
export const HARNESSES: readonly Harness[] = ["claude", "codex"];

export type Utterance = {
  role: "user" | "assistant";
  ts: string;
  cwd: string | null;
  text: string;
};

/** 1 行を読んだ結果。meta は Codex の session_meta（id と cwd と subagent かどうか）。 */
export type LineResult =
  | { kind: "utterance"; utterance: Utterance }
  | { kind: "meta"; sessionId: string; cwd: string | null; subagent: boolean }
  | { kind: "skip" };

const SKIP: LineResult = { kind: "skip" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function clean(text: string): string | null {
  const trimmed = text.replace(REMINDER_RE, "").trim();
  if (trimmed === "") return null;
  return trimmed;
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function claudeUserText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    // tool_result や画像が混ざる行は道具の結果として扱い、取らない。
    if (!isRecord(block) || block["type"] !== "text") return null;
    const text = str(block["text"]);
    if (text === null) return null;
    parts.push(text);
  }
  return parts.join("\n");
}

export function parseClaudeLine(line: string): LineResult {
  const entry = parse(line);
  if (entry === null) return SKIP;
  if (
    entry["isSidechain"] === true ||
    entry["isMeta"] === true ||
    entry["isCompactSummary"] === true
  )
    return SKIP;
  const message = entry["message"];
  if (!isRecord(message)) return SKIP;
  const ts = str(entry["timestamp"]) ?? "";
  const cwd = str(entry["cwd"]);
  if (entry["type"] === "user") {
    const raw = claudeUserText(message["content"]);
    if (raw === null) return SKIP;
    const text = clean(raw);
    if (text === null || text.startsWith("<") || text.startsWith("Caveat:"))
      return SKIP;
    return { kind: "utterance", utterance: { role: "user", ts, cwd, text } };
  }
  if (entry["type"] === "assistant") {
    const content = message["content"];
    const texts = Array.isArray(content)
      ? content.flatMap((block) =>
          isRecord(block) && block["type"] === "text" && str(block["text"])
            ? [block["text"] as string]
            : [],
        )
      : typeof content === "string"
        ? [content]
        : [];
    const text = clean(texts.join("\n"));
    if (text === null) return SKIP;
    return {
      kind: "utterance",
      utterance: { role: "assistant", ts, cwd, text },
    };
  }
  return SKIP;
}

export function parseCodexLine(line: string): LineResult {
  const entry = parse(line);
  if (entry === null) return SKIP;
  const payload = entry["payload"];
  if (!isRecord(payload)) return SKIP;
  const ts = str(entry["timestamp"]) ?? "";
  if (entry["type"] === "session_meta") {
    const id = str(payload["id"]);
    if (id === null) return SKIP;
    const source = payload["source"];
    const subagent =
      (isRecord(source) && "subagent" in source) ||
      payload["thread_source"] === "subagent";
    return { kind: "meta", sessionId: id, cwd: str(payload["cwd"]), subagent };
  }
  if (entry["type"] !== "event_msg" || payload["type"] !== "item_completed")
    return SKIP;
  const item = payload["item"];
  if (!isRecord(item)) return SKIP;
  const kind = item["type"];
  if (kind !== "UserMessage" && kind !== "AgentMessage") return SKIP;
  const content = item["content"];
  if (!Array.isArray(content)) return SKIP;
  // UserMessage は text、AgentMessage は Text の部品で書かれる。画像などの部品は飛ばす。
  const parts = content.flatMap((part) =>
    isRecord(part) &&
    (part["type"] === "text" || part["type"] === "Text") &&
    typeof part["text"] === "string"
      ? [part["text"]]
      : [],
  );
  const text = clean(parts.join("\n"));
  if (text === null) return SKIP;
  return {
    kind: "utterance",
    utterance: {
      role: kind === "UserMessage" ? "user" : "assistant",
      ts,
      cwd: null,
      text,
    },
  };
}
