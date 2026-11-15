import { atom, read, update } from "claude-code";
import type { EngineInterface, Register, TurnStepResult } from "claude-code";
import { empty, reduceData, tree } from "./model";
import type { Event } from "./model";
import { layout } from "./layout";
import { clean, parseTaskNotification } from "./sanitize";
const data = atom({ plugin: "timeline", key: "data" } as const, empty(), {
  shape: "timeline-1",
});
const tab = atom(
  { plugin: "timeline", key: "tab" } as const,
  "report" as "report" | "tree",
);
const scale = atom({ plugin: "timeline", key: "scaleIndex" } as const, 1);
let timer: { cancel: () => void } | undefined;
async function record($: EngineInterface, event: Event) {
  const state = await update($, data, (d) => reduceData(d, event));
  if (state.cards.some((c) => c.status === "running")) {
    if (!timer)
      timer = $.clock.every(1000, () => {
        void tick($);
      });
  } else {
    timer?.cancel();
    timer = undefined;
  }
}
async function tick($: EngineInterface) {
  try {
    const list = await $.agent.list();
    await record($, {
      type: "listSnapshot",
      agents: list.map((a) => ({ id: a.id, status: a.status })),
      at: await $.clock.now(),
    });
    $.ui.invalidate("ui.render");
  } catch (err) {
    await logError($, "timer", err);
  }
}
async function logError($: EngineInterface, name: string, error: unknown) {
  try {
    const errorTypes = [
      TypeError,
      RangeError,
      SyntaxError,
      ReferenceError,
      URIError,
      EvalError,
      Error,
    ];
    const errorType =
      errorTypes.find((type) => error instanceof type)?.name ?? typeof error;
    await $.ui.log(`${name}: ${errorType}`, { to: "debug" });
  } catch {}
}
async function safe($: EngineInterface, name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    await logError($, name, err);
  }
}
function stepText(r: TurnStepResult): string {
  if (r.answer) return clean(r.answer.split(/\r?\n/, 1)[0] ?? "");
  const t = r.toolUses.at(-1);
  if (!t) return "";
  const input =
    typeof t.input === "object" && t.input !== null
      ? (t.input as Record<string, unknown>)
      : {};
  let target: unknown;
  if (t.name === "Bash") target = input.description;
  else if (["Read", "Edit", "Write", "Grep", "Glob"].includes(t.name))
    target = input.file_path ?? input.path;
  return clean(
    `${t.name}${typeof target === "string" && target ? ` ${target}` : ""}`,
  );
}
export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    const r = await next(e);
    await safe($, "session.start", async () => {
      await $.command.register({
        name: "timeline",
        description: "Show the timeline pane",
      });
      const d = await read($, data);
      if (d.cards.some((c) => c.status === "running") && !timer)
        timer = $.clock.every(1000, () => {
          void tick($);
        });
    });
    return r;
  });
  on("command.run", { command: "timeline" }, async ($) => {
    if (!(await $.ui.panes()).some((pane) => pane.id === "timeline"))
      await $.ui.open({
        id: "timeline",
        title: "Timeline",
        focus: true,
        closeOnEscape: true,
      });
    return { text: "Timeline opened." };
  });
  on("agent.spawn", async ($, e, next) => {
    const r = await next(e);
    await safe($, "agent.spawn", async () => {
      if (r.agentId)
        await record($, {
          type: "spawn",
          agentId: r.agentId,
          parentAgentId: e.parentAgentId,
          kind: e.workflow ? "workflow" : "agent",
          label: clean(e.description || e.subagentType),
          background: e.background,
          at: await $.clock.now(),
        });
    });
    return r;
  });
  on("turn.start", async ($, e, next) => {
    const r = await next(e);
    await safe($, "turn.start", async () => {
      if (e.agentId)
        await record($, {
          type: "turnStart",
          agentId: e.agentId,
          turnId: e.turnId,
          at: await $.clock.now(),
        });
    });
    return r;
  });
  on("turn.step", async function* ($, e, next) {
    const r = yield* next(e);
    await safe($, "turn.step", async () => {
      if (e.agentId)
        await record($, {
          type: "step",
          agentId: e.agentId,
          turnId: e.turnId,
          index: e.index,
          text: stepText(r),
          at: await $.clock.now(),
        });
    });
    return r;
  });
  on("turn.complete", async ($, e, next) => {
    const r = await next(e);
    await safe($, "turn.complete", async () => {
      if (e.agentId)
        await record($, {
          type: "turnEnd",
          agentId: e.agentId,
          turnId: e.turnId,
          reason: e.reason,
          text: clean(e.answer.split(/\r?\n/).slice(0, 2).join(" ")),
          at: await $.clock.now(),
        });
    });
    return r;
  });
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    const r = await next(e);
    await safe($, "tool.call", async () => {
      if (
        e.run_in_background &&
        r.result &&
        typeof r.result === "object" &&
        "backgroundTaskId" in r.result &&
        typeof r.result.backgroundTaskId === "string"
      )
        await record($, {
          type: "bashStart",
          taskId: r.result.backgroundTaskId,
          parentAgentId: e.agentId,
          label: clean(e.description || "background shell"),
          endsWithOwner:
            "backgroundEndsWithFinalResponse" in r.result &&
            r.result.backgroundEndsWithFinalResponse === true,
          at: await $.clock.now(),
        });
    });
    return r;
  });
  on("prompt.submit", async ($, e, next) => {
    const r = await next(e);
    await safe($, "prompt.submit", async () => {
      if (e.origin.kind === "task-notification") {
        const n = parseTaskNotification(e.text);
        if (n)
          await record($, { type: "bashEnd", ...n, at: await $.clock.now() });
      }
    });
    return r;
  });
  on("classic.Stop", async ($, e, next) => {
    const r = await next(e);
    await safe($, "classic.Stop", async () => {
      if (e.background_tasks !== undefined)
        await record($, {
          type: "bashListed",
          taskIds: e.background_tasks
            .filter((t) => t.type === "shell")
            .map((t) => t.id),
          at: await $.clock.now(),
        });
    });
    return r;
  });
  on("session.end", async ($, e, next) => {
    const r = await next(e);
    await safe($, "session.end", async () => {
      await record($, { type: "sessionEnd", at: await $.clock.now() });
      timer?.cancel();
      timer = undefined;
    });
    return r;
  });
  on(
    "ui.render",
    { component: "Pane", requestId: "timeline" },
    async ($, e) => {
      const { Box, Text, Button } = $.ui.resolve(e);
      const d = await read($, data);
      const active = await read($, tab);
      const zoom = await read($, scale);
      const now = await $.clock.now();
      const cols = layout(
        d.cards,
        now,
        [15, 60, 300, 900][zoom] ?? 60,
        Math.max(1, Math.floor(e.props.bodyColumns / 30)),
        2,
      );
      return (
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Button
              key="report"
              label="レポート"
              onPress={() => update($, tab, () => "report")}
            />
            <Button
              key="tree"
              label="タスクツリー"
              onPress={() => update($, tab, () => "tree")}
            />
            <Button
              key="zoom-out"
              label="−"
              onPress={() => update($, scale, (n) => Math.min(3, n + 1))}
            />
            <Button
              key="zoom-in"
              label="+"
              onPress={() => update($, scale, (n) => Math.max(0, n - 1))}
            />
            <Button
              key="now"
              label="現在に戻る"
              onPress={() => $.ui.scroll({ in: "timeline", to: "end" })}
            />
          </Box>
          {d.dropped > 0 && <Text>{`古い ${d.dropped} 件は省いた`}</Text>}
          {d.cards.length === 0 && d.agents.length === 0 ? (
            <Text>まだ作業がありません</Text>
          ) : active === "tree" ? (
            <Box flexDirection="column">
              {tree(d).map((row) => (
                <Text key={row.id}>
                  {row.id === "main"
                    ? "main"
                    : `${"  ".repeat(row.depth)}${clean(row.label)} 最新ターン: ${row.status}`}
                </Text>
              ))}
            </Box>
          ) : (
            <Box flexDirection="row">
              {cols.map((col, i) => (
                <Box
                  key={String(i)}
                  flexDirection="column"
                  width={Math.max(
                    1,
                    Math.floor(e.props.bodyColumns / cols.length),
                  )}
                >
                  {/* Cards flow down the column; a spacer before each card
                      holds its start row. Absolute boxes were dropped
                      because stacked cards need the flow to push them down. */}
                  {col.flatMap((c, j) => {
                    const prev = col[j - 1];
                    const gap = c.top - (prev ? prev.top + prev.height : 0);
                    return [
                      ...(gap > 0
                        ? [<Box key={`gap-${j}`} height={gap} flexShrink={0} />]
                        : []),
                      <Box
                        key={`card-${j}`}
                        height={c.height}
                        flexShrink={0}
                        paddingRight={1}
                        flexDirection="column"
                      >
                        {/* Heading and text get a row each; sharing one row
                            left no room for the text in a narrow column. */}
                        <Text wrap="truncate-end" dimColor={c.shifted}>
                          {c.heading}
                        </Text>
                        <Text wrap="truncate-end">{c.text}</Text>
                      </Box>,
                    ];
                  })}
                </Box>
              ))}
            </Box>
          )}
        </Box>
      );
    },
  );
};
