import { expect, test } from "claude-code/testing";
import { register } from "./register";
test("the command opens the timeline pane", async ($, on) => {
  on("ui.panes", () => ({ value: [] }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  const result = await $.command.run({
    command: "timeline",
    args: "",
    origin: { kind: "composer" },
    presentation: { isFullscreen: false, columns: 80 },
  });
  expect(result.text).toBe("Timeline opened.");
});

test("the command does not reopen an existing pane", async ($, on) => {
  let opens = 0;
  on("ui.panes", () => ({
    value: opens
      ? [
          {
            id: "timeline",
            title: "Timeline",
            isShown: true,
            isPlaced: true,
            isFocused: false,
          },
        ]
      : [],
  }));
  on("ui.open", () => {
    opens++;
    return { value: { isPlaced: true } };
  });
  const command = {
    command: "timeline",
    args: "",
    origin: { kind: "composer" },
    presentation: { isFullscreen: false, columns: 80 },
  } as const;
  await $.command.run(command);
  await $.command.run(command);
  expect(opens).toBe(1);
});

test("an empty pane displays its empty state", async ($, on) => {
  on("clock.now", () => ({ value: 0 }));
  const ui = await $.ui.mount({
    plugin: "timeline",
    component: "Pane",
    requestId: "timeline",
    surface: "desktop",
    props: {
      title: "Timeline",
      isFocused: false,
      bodyColumns: 80,
      placement: "dock",
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  });
  expect(
    (await ui.find({ type: "Text", text: /まだ作業がありません/ }))?.text,
  ).toBe("まだ作業がありません");
  await ui.unmount();
});

test("a background shell never displays its command", async ($, on) => {
  on("clock.now", () => ({ value: 0 }));
  on("tool.call", () => ({ result: { backgroundTaskId: "x1" } }));
  await $.tool.call({
    tool: "Bash",
    command: "API_KEY=secret curl",
    run_in_background: true,
  });
  const ui = await $.ui.mount({
    plugin: "timeline",
    component: "Pane",
    requestId: "timeline",
    surface: "desktop",
    props: {
      title: "Timeline",
      isFocused: false,
      bodyColumns: 80,
      placement: "dock",
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  });
  expect(
    await ui.find({ type: "Text", text: /API_KEY|secret/ }),
  ).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /·/ })).not.toBeUndefined();
  await ui.unmount();
});

test("tabs and zoom controls update their state with bounds", async ($, on) => {
  on("clock.now", () => ({ value: 0 }));
  const writes: { key: string; value: unknown }[] = [];
  on("state.set", async (_, e, next) => {
    writes.push({ key: e.key, value: e.value });
    return next(e);
  });
  const ui = await $.ui.mount({
    plugin: "timeline",
    component: "Pane",
    requestId: "timeline",
    surface: "desktop",
    props: {
      title: "Timeline",
      isFocused: false,
      bodyColumns: 80,
      placement: "dock",
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  });
  await ui.press({ key: "tree" });
  await ui.press({ key: "zoom-in" });
  await ui.press({ key: "zoom-in" });
  await ui.press({ key: "zoom-out" });
  await ui.press({ key: "report" });
  expect(writes.map((w) => [w.key, w.value])).toEqual([
    ["tab", "tree"],
    ["scaleIndex", 0],
    ["scaleIndex", 0],
    ["scaleIndex", 1],
    ["tab", "report"],
  ]);
  await ui.unmount();
});

test("empty step answers use safe tool labels and preserve them on completion", async ($, on) => {
  const logs: string[] = [];
  on("ui.log", (_, e) => {
    logs.push(e.text);
    return { value: undefined };
  });
  on("clock.now", () => ({ value: 0 }));
  on("turn.start", (_, e) => ({ turnId: e.turnId }));
  on("turn.complete", () => ({ text: "" }));
  on("turn.step", async function* (_, e) {
    yield* [];
    return {
      turnId: e.turnId,
      index: e.index,
      answer: "",
      toolUses: [
        e.index === 0
          ? { name: "Bash", input: { command: "API_KEY=secret curl example" } }
          : { name: "Read", input: { file_path: "/a/b.ts" } },
      ],
      stopReason: "tool_use",
      usage: null,
    };
  });
  const writes: unknown[] = [];
  on("state.set", async (_, e, next) => {
    writes.push(e.value);
    return next(e);
  });
  await $.turn.start({ turnId: "t", agentId: "a", text: "" });
  for (let index = 0; index < 2; index++) {
    const stream = $.turn.step({
      turnId: "t",
      agentId: "a",
      index,
      model: "test",
      messageCount: 0,
    });
    for await (const chunk of stream) {
      void chunk;
    }
    expect(JSON.stringify(writes)).toContain(
      index === 0 ? '"text":"Bash"' : '"text":"Read /a/b.ts"',
    );
    if (index === 0) {
      const ui = await $.ui.mount({
        plugin: "timeline",
        component: "Pane",
        requestId: "timeline",
        surface: "desktop",
        props: {
          title: "Timeline",
          isFocused: false,
          bodyColumns: 80,
          placement: "dock",
          scroll: { offset: 0, bodyRows: 20 },
          view: {},
        },
      });
      expect(JSON.stringify(await ui.drawn())).not.toContain("API_KEY");
      expect(JSON.stringify(await ui.drawn())).not.toContain("secret");
      await ui.unmount();
    }
  }
  await $.turn.complete({
    turnId: "t",
    agentId: "a",
    answer: "",
    durationMs: 0,
    isAborted: false,
    reason: "answer",
  });
  expect(JSON.stringify(writes.at(-1))).toContain('"text":"Read /a/b.ts"');
  expect(JSON.stringify(writes)).not.toContain("API_KEY");
  expect(JSON.stringify(writes)).not.toContain("secret");
  expect(JSON.stringify(logs)).not.toContain("API_KEY");
  expect(JSON.stringify(logs)).not.toContain("secret");
});

test("notifications close matching shells without storing their text", async ($, on) => {
  const writes: unknown[] = [];
  const logs: string[] = [];
  let calls = 0;
  on("clock.now", () => ({ value: 0 }));
  on("tool.call", () => ({ result: { backgroundTaskId: "x1" } }));
  on("prompt.submit", () => {
    calls++;
    return { drop: "result" };
  });
  on("state.set", async (_, e, next) => {
    writes.push(e.value);
    return next(e);
  });
  on("ui.log", (_, e) => {
    logs.push(e.text);
    return { value: undefined };
  });
  await $.tool.call({
    tool: "Bash",
    command: "API_KEY=x curl",
    run_in_background: true,
  });
  expect(JSON.stringify([writes, logs])).toContain("background shell");
  expect(JSON.stringify([writes, logs])).not.toContain("API_KEY");
  expect(JSON.stringify([writes, logs])).not.toContain("curl");
  const result = await $.prompt.submit({
    text: "<task-id>x1</task-id><status>completed</status>TOKEN=secret",
    origin: { kind: "task-notification" },
    wait: false,
  });
  expect(result).toEqual({ drop: "result" });
  expect(calls).toBe(1);
  expect(JSON.stringify(writes.at(-1))).toContain('"status":"completed"');
  expect(JSON.stringify([writes, logs])).not.toContain("TOKEN");
  expect(JSON.stringify([writes, logs])).not.toContain("secret");
  const count = writes.length;
  await $.prompt.submit({
    text: "<task-id>x1; rm -rf</task-id>",
    origin: { kind: "task-notification" },
    wait: false,
  });
  await $.prompt.submit({
    text: "<task-id>x1</task-id>",
    origin: { kind: "composer" },
    wait: false,
  });
  expect(writes.length).toBe(count);
});

test("Stop keeps pending shell and ignores an absent task list", async ($, on) => {
  const writes: unknown[] = [];
  on("clock.now", () => ({ value: 0 }));
  on("tool.call", () => ({ result: { backgroundTaskId: "x1" } }));
  on("classic.Stop", () => ({}));
  on("state.set", async (_, e, next) => {
    writes.push(e.value);
    return next(e);
  });
  await $.tool.call({
    tool: "Bash",
    command: "sleep",
    run_in_background: true,
  });
  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [
      { id: "x1", type: "shell", status: "pending", description: "" },
    ],
  });
  expect(JSON.stringify(writes.at(-1))).toContain('"status":"running"');
  const count = writes.length;
  await $.classic.Stop({ stop_hook_active: false });
  expect(writes.length).toBe(count);
});

test("recording failure logs only hook and exception type and returns next result", async ($, on) => {
  const logs: string[] = [];
  let calls = 0;
  on("prompt.submit", () => {
    calls++;
    return { drop: "result" };
  });
  on("clock.now", () => {
    throw new TypeError("TOKEN=secret");
  });
  on("ui.log", (_, e) => {
    logs.push(e.text);
    return { value: undefined };
  });
  const result = await $.prompt.submit({
    text: "<task-id>x1</task-id>",
    origin: { kind: "task-notification" },
    wait: false,
  });
  expect(result).toEqual({ drop: "result" });
  expect(calls).toBe(1);
  expect(logs.length).toBe(1);
  expect(logs[0]).toContain("prompt.submit");
  expect(logs[0]).not.toContain("secret");
  expect(logs[0]).not.toContain("TOKEN");
});

test("main turn completion does not record an agent", async ($, on) => {
  let writes = 0;
  on("turn.complete", () => ({ text: "unchanged" }));
  on("state.set", async (_, e, next) => {
    writes++;
    return next(e);
  });
  const result = await $.turn.complete({
    turnId: "main",
    answer: "hello",
    durationMs: 0,
    isAborted: false,
    reason: "answer",
  });
  expect(result).toEqual({ text: "unchanged" });
  expect(writes).toBe(0);
});

test("spawn records the returned agent and description", async ($, on) => {
  const writes: unknown[] = [];
  on("clock.now", () => ({ value: 0 }));
  on("agent.spawn", () => ({ agentId: "a1", model: "test" }));
  on("state.set", async (_, e, next) => {
    writes.push(e.value);
    return next(e);
  });
  const result = await $.agent.spawn({
    tool_use_id: "x",
    prompt: "",
    description: "調査",
    subagentType: "test",
    provider: { plugin: "engine", tier: "core" },
    parentModel: "test",
    background: true,
    fork: false,
  });
  expect(result.agentId).toBe("a1");
  expect(JSON.stringify(writes)).toContain('"id":"a1"');
  expect(JSON.stringify(writes)).toContain("調査");
});

test("a downstream spawn denial leaves state unchanged", async ($, on) => {
  let writes = 0;
  on("state.set", async (_, e, next) => {
    writes++;
    return next(e);
  });
  on("agent.spawn", () => ({ deny: "denied" }));
  expect(
    await $.agent.spawn({
      tool_use_id: "x",
      prompt: "",
      description: "A",
      subagentType: "test",
      provider: { plugin: "engine", tier: "core" },
      parentModel: "test",
      background: true,
      fork: false,
    }),
  ).toEqual({ deny: "denied" });
  expect(writes).toBe(0);
});

test("hook propagates next errors and logs recording errors without messages", async () => {
  const handlers = new Map<string, unknown>();
  register(
    ((name: string, ...args: unknown[]) => {
      handlers.set(name, args.at(-1));
    }) as unknown as Parameters<typeof register>[0],
    {} as Parameters<typeof register>[1],
  );
  const prompt = handlers.get("prompt.submit") as (
    engine: unknown,
    event: unknown,
    next: (event: unknown) => Promise<unknown>,
  ) => Promise<unknown>;
  const logs: string[] = [];
  const engine = {
    clock: {
      now: async () => {
        throw new TypeError("TOKEN=secret");
      },
    },
    ui: {
      log: async (line: string) => {
        logs.push(line);
      },
    },
  };
  const event = {
    text: "<task-id>x1</task-id>",
    origin: { kind: "task-notification" },
  };
  let calls = 0;
  const result = await prompt(engine, event, async () => {
    calls++;
    return { drop: "original" };
  });
  expect(result).toEqual({ drop: "original" });
  expect(calls).toBe(1);
  expect(logs).toEqual(["prompt.submit: TypeError"]);
  const failure = new Error("downstream");
  let caught: unknown;
  try {
    await prompt(engine, event, async () => {
      throw failure;
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
  expect(logs.length).toBe(1);
  const brokenModel = {
    clock: { now: async () => 0 },
    state: {
      get: async () => ({
        value: {
          shape: "timeline-1",
          value: { cards: null, agents: [], dropped: 0, droppedKeys: [] },
        },
        version: 1,
      }),
    },
    ui: engine.ui,
  };
  calls = 0;
  const modelResult = await prompt(brokenModel, event, async () => {
    calls++;
    return { drop: "model result" };
  });
  expect(modelResult).toEqual({ drop: "model result" });
  expect(calls).toBe(1);
  expect(logs.at(-1)).toBe("prompt.submit: TypeError");
  const syntaxEngine = {
    clock: {
      now: async () => {
        throw new SyntaxError("secret");
      },
    },
    ui: engine.ui,
  };
  await prompt(syntaxEngine, event, async () => ({ drop: "result" }));
  expect(logs.at(-1)).toBe("prompt.submit: SyntaxError");
});

test("two cards render headings and tree shows main and nested agent", async ($, on) => {
  let now = 0;
  let task = 0;
  on("clock.now", () => ({ value: now }));
  on("tool.call", () => ({ result: { backgroundTaskId: `x${++task}` } }));
  on("agent.spawn", () => ({ agentId: "a1", model: "test" }));
  await $.agent.spawn({
    tool_use_id: "x",
    prompt: "",
    description: "Review",
    subagentType: "test",
    provider: { plugin: "engine", tier: "core" },
    parentModel: "test",
    background: true,
    fork: false,
  });
  await $.tool.call({
    tool: "Bash",
    command: "sleep",
    run_in_background: true,
    agentId: "a1",
  });
  now = 120000;
  await $.tool.call({
    tool: "Bash",
    command: "sleep",
    run_in_background: true,
  });
  const ui = await $.ui.mount({
    plugin: "timeline",
    component: "Pane",
    requestId: "timeline",
    surface: "desktop",
    props: {
      title: "Timeline",
      isFocused: false,
      bodyColumns: 80,
      placement: "dock",
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  });
  expect((await ui.findAll({ type: "Text", text: /·/ })).length).toBe(2);
  await ui.press({ key: "tree" });
  expect(await ui.find({ type: "Text", text: /^main/ })).not.toBeUndefined();
  expect(
    await ui.find({ type: "Text", text: /^  Review/ }),
  ).not.toBeUndefined();
  expect(
    await ui.find({ type: "Text", text: /^    background shell/ }),
  ).not.toBeUndefined();
  await ui.unmount();
});
