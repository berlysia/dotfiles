#!/usr/bin/env -S bun run --silent
import { join } from "node:path";
import { getHomeDir } from "../lib/path-utils.ts";
import { readStdinLimited } from "../lib/read-stdin-limited.ts";
import { record, type Event, type Tool } from "../lib/repeat-failure.ts";

const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
export function run(
  input: unknown,
  deps: { stateDir: string; now: () => number },
): unknown {
  try {
    const root = object(input);
    if (
      !root ||
      typeof root.session_id !== "string" ||
      typeof root.tool_use_id !== "string" ||
      (root.agent_id !== undefined && typeof root.agent_id !== "string")
    )
      return null;
    if (
      typeof root.tool_name !== "string" ||
      !["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"].includes(
        root.tool_name,
      )
    )
      return null;
    const tool = root.tool_name as Tool;
    const common = {
      sessionId: root.session_id,
      id: root.tool_use_id,
      tool,
      ...(typeof root.agent_id === "string" ? { agentId: root.agent_id } : {}),
    };
    let event: Event;
    if (root.hook_event_name === "PreToolUse") {
      const target = object(root.tool_input)?.[
        tool === "Bash"
          ? "command"
          : tool === "NotebookEdit"
            ? "notebook_path"
            : "file_path"
      ];
      if (typeof target !== "string") return null;
      event = { ...common, event: "pre", target };
    } else if (root.hook_event_name === "PostToolUse")
      event = { ...common, event: "post", outcome: "ok" };
    else if (root.hook_event_name === "PostToolUseFailure") {
      const match =
        tool === "Bash" &&
        root.is_interrupt !== true &&
        typeof root.error === "string"
          ? /^Exit code (\d{1,3})$/.exec(root.error.split("\n")[0] ?? "")
          : null;
      event = {
        ...common,
        event: "post",
        outcome: match ? `exit:${match[1]}` : "drop",
      };
    } else return null;
    const notice = record(event, deps);
    return notice === null
      ? null
      : {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: notice,
          },
        };
  } catch {
    return null;
  }
}
/** The hook for one raw stdin payload; also called by pretool-advisory. */
export function handle(raw: string): unknown {
  return run(JSON.parse(raw), {
    stateDir: join(getHomeDir(), ".claude/state/repeat-failure"),
    now: Date.now,
  });
}

if (import.meta.main) {
  try {
    const raw = await readStdinLimited(1024 * 1024, 2000);
    if (raw !== null) {
      const output = handle(raw);
      if (output !== null) process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  } catch {
    /* silent */
  }
  process.exitCode = 0;
}
