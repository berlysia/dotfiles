import { expect, test } from "claude-code/testing";
import { empty, reduceData, tree } from "./model";
test("late spawn, steps and completion preserve a turn", () => {
  let d = reduceData(empty(), {
    type: "turnStart",
    agentId: "a",
    turnId: "t",
    at: 0,
  });
  d = reduceData(d, {
    type: "spawn",
    agentId: "a",
    kind: "agent",
    label: "A",
    background: false,
    at: 3,
  });
  d = reduceData(d, {
    type: "step",
    agentId: "a",
    turnId: "t",
    index: 3,
    text: "later",
    at: 30,
  });
  d = reduceData(d, {
    type: "step",
    agentId: "a",
    turnId: "t",
    index: 2,
    text: "earlier",
    at: 31,
  });
  expect(d.cards[0]?.text).toBe("later");
  d = reduceData(d, {
    type: "turnEnd",
    agentId: "a",
    turnId: "t",
    reason: "answer",
    at: 90,
  });
  expect(d.cards[0]?.status).toBe("completed");
  expect(tree(d)[1]?.label).toBe("A");
});
test("notifications replace approximate shell ends", () => {
  let d = reduceData(empty(), {
    type: "bashStart",
    taskId: "x",
    label: "shell",
    endsWithOwner: false,
    at: 0,
  });
  d = reduceData(d, { type: "bashListed", taskIds: [], at: 40000 });
  d = reduceData(d, {
    type: "bashEnd",
    taskId: "x",
    status: "completed",
    durationMs: 20000,
    at: 90000,
  });
  expect(d.cards[0]?.end).toBe(20000);
  expect(d.cards[0]?.endApprox).toBeUndefined();
});

test("late starts correct approximate cards and later turns share a node", () => {
  let d = reduceData(empty(), {
    type: "turnEnd",
    agentId: "a",
    turnId: "t1",
    reason: "answer",
    at: 90,
  });
  d = reduceData(d, { type: "turnStart", agentId: "a", turnId: "t1", at: 10 });
  d = reduceData(d, { type: "turnStart", agentId: "a", turnId: "t2", at: 200 });
  expect(d.cards.map((c) => [c.start, c.end, c.startApprox])).toEqual([
    [10, 90, undefined],
    [200, undefined, undefined],
  ]);
  expect(tree(d).length).toBe(2);
  expect(tree(d)[1]?.status).toBe("running");
});
test("parent is updated after turn start", () => {
  let d = reduceData(empty(), {
    type: "spawn",
    agentId: "a",
    kind: "agent",
    label: "A",
    background: false,
    at: 0,
  });
  d = reduceData(d, { type: "turnStart", agentId: "b", turnId: "t", at: 0 });
  d = reduceData(d, {
    type: "spawn",
    agentId: "b",
    parentAgentId: "a",
    kind: "agent",
    label: "B",
    background: false,
    at: 3,
  });
  expect(tree(d).map((r) => [r.id, r.depth])).toEqual([
    ["main", 0],
    ["a", 1],
    ["b", 2],
  ]);
});
test("pending shells stay open and owner-bound shells close approximately", () => {
  let d = reduceData(empty(), {
    type: "bashStart",
    taskId: "x",
    parentAgentId: "a",
    label: "shell",
    endsWithOwner: true,
    at: 0,
  });
  d = reduceData(d, { type: "bashListed", taskIds: ["x"], at: 30 });
  expect(d.cards[0]?.status).toBe("running");
  d = reduceData(d, {
    type: "turnEnd",
    agentId: "a",
    turnId: "t",
    reason: "answer",
    at: 50,
  });
  expect(d.cards[0]?.endApprox).toBe(true);
  expect(d.cards[0]?.end).toBe(50);
  expect(d.cards[0]?.status).toBe("unknown");
});
test("card cap drops completed work and ignores its later events", () => {
  let d = empty();
  for (let i = 0; i < 301; i++) {
    d = reduceData(d, {
      type: "turnStart",
      agentId: "a",
      turnId: String(i),
      at: i,
    });
    if (i < 300)
      d = reduceData(d, {
        type: "turnEnd",
        agentId: "a",
        turnId: String(i),
        reason: "answer",
        at: i,
      });
  }
  expect(d.cards.length).toBe(300);
  expect(d.dropped).toBe(1);
  d = reduceData(d, {
    type: "step",
    agentId: "a",
    turnId: "0",
    index: 1,
    text: "stale",
    at: 500,
  });
  expect(d.cards.length).toBe(300);
  expect(d.dropped).toBe(1);
});
test("unverified workflow agent is excluded even when its turn arrives first", () => {
  let d = reduceData(empty(), {
    type: "turnStart",
    agentId: "w",
    turnId: "t",
    at: 0,
  });
  d = reduceData(d, {
    type: "spawn",
    agentId: "w",
    kind: "workflow",
    label: "workflow",
    background: true,
    at: 1,
  });
  d = reduceData(d, {
    type: "turnEnd",
    agentId: "w",
    turnId: "t",
    reason: "answer",
    at: 2,
  });
  expect(d.cards).toEqual([]);
  expect(d.agents).toEqual([]);
});

test("turn reasons and snapshot close states", () => {
  for (const [reason, status] of [
    ["error", "failed"],
    ["refusal", "failed"],
    ["aborted", "killed"],
  ] as const) {
    let d = reduceData(empty(), {
      type: "turnStart",
      agentId: "a",
      turnId: "t",
      at: 0,
    });
    d = reduceData(d, {
      type: "turnEnd",
      agentId: "a",
      turnId: "t",
      reason,
      at: 90,
    });
    expect(d.cards[0]?.status).toBe(status);
  }
  let d = reduceData(empty(), {
    type: "turnStart",
    agentId: "a",
    turnId: "t",
    at: 0,
  });
  d = reduceData(d, {
    type: "listSnapshot",
    agents: [{ id: "a", status: "killed" }],
    at: 50,
  });
  expect([d.cards[0]?.status, d.cards[0]?.end, d.cards[0]?.endApprox]).toEqual([
    "killed",
    50,
    true,
  ]);
});
test("a session end closes running cards without a time-based timeout", () => {
  let d = reduceData(empty(), {
    type: "turnStart",
    agentId: "a",
    turnId: "t",
    at: 0,
  });
  d = reduceData(d, { type: "listSnapshot", agents: [], at: 1200000 });
  expect(d.cards[0]?.status).toBe("running");
  d = reduceData(d, { type: "sessionEnd", at: 1200001 });
  expect([d.cards[0]?.status, d.cards[0]?.end]).toEqual(["unknown", 1200001]);
});
test("all-running card and agent caps drop their oldest entries", () => {
  let cards = empty();
  for (let i = 0; i < 301; i++)
    cards = reduceData(cards, {
      type: "turnStart",
      agentId: "a",
      turnId: String(i),
      at: i,
    });
  expect(cards.cards.length).toBe(300);
  expect(cards.dropped).toBe(1);
  expect(cards.cards.some((c) => c.key === "agent:0")).toBe(false);
  let agents = empty();
  for (let i = 0; i < 301; i++)
    agents = reduceData(agents, {
      type: "turnStart",
      agentId: String(i),
      turnId: String(i),
      at: i,
    });
  expect(agents.agents.length).toBe(300);
  expect(agents.droppedKeys).toContain("agent-id:0");
  const before = agents.cards.length;
  agents = reduceData(agents, {
    type: "turnStart",
    agentId: "0",
    turnId: "new",
    at: 400,
  });
  expect(agents.cards.length).toBe(before);
});

test("complete turn records final text and bounds", () => {
  let d = reduceData(empty(), {
    type: "spawn",
    agentId: "a",
    kind: "agent",
    label: "A",
    background: false,
    at: 0,
  });
  d = reduceData(d, { type: "turnStart", agentId: "a", turnId: "t1", at: 0 });
  d = reduceData(d, {
    type: "step",
    agentId: "a",
    turnId: "t1",
    index: 1,
    text: "searching",
    at: 30,
  });
  d = reduceData(d, {
    type: "turnEnd",
    agentId: "a",
    turnId: "t1",
    reason: "answer",
    text: "found three",
    at: 90,
  });
  expect([
    d.cards[0]?.start,
    d.cards[0]?.end,
    d.cards[0]?.status,
    d.cards[0]?.text,
  ]).toEqual([0, 90, "completed", "found three"]);
  d = reduceData(d, { type: "turnStart", agentId: "a", turnId: "t2", at: 200 });
  d = reduceData(d, {
    type: "turnEnd",
    agentId: "a",
    turnId: "t2",
    reason: "answer",
    at: 260,
  });
  expect(d.cards.map((c) => c.key)).toEqual(["agent:t1", "agent:t2"]);
  expect(tree(d).length).toBe(2);
});

test("shell notifications correlate and definitive end is immutable", () => {
  let d = empty();
  for (const [taskId, at] of [
    ["x1", 0],
    ["x2", 1000],
  ] as const)
    d = reduceData(d, {
      type: "bashStart",
      taskId,
      label: "shell",
      endsWithOwner: false,
      at,
    });
  d = reduceData(d, {
    type: "bashEnd",
    taskId: "x2",
    status: "completed",
    at: 2000,
  });
  d = reduceData(d, {
    type: "bashEnd",
    taskId: "x1",
    status: "failed",
    at: 3000,
  });
  expect(d.cards.map((c) => [c.start, c.end, c.status])).toEqual([
    [0, 3000, "failed"],
    [1000, 2000, "completed"],
  ]);
  let definitive = reduceData(empty(), {
    type: "bashStart",
    taskId: "x1",
    label: "shell",
    endsWithOwner: false,
    at: 0,
  });
  definitive = reduceData(definitive, {
    type: "bashEnd",
    taskId: "x1",
    status: "completed",
    durationMs: 60000,
    at: 60000,
  });
  definitive = reduceData(definitive, {
    type: "bashEnd",
    taskId: "x1",
    status: "failed",
    at: 90000,
  });
  expect([
    definitive.cards[0]?.end,
    definitive.cards[0]?.status,
    definitive.cards[0]?.endApprox,
  ]).toEqual([60000, "completed", undefined]);
  definitive = reduceData(definitive, {
    type: "bashEnd",
    taskId: "y9",
    status: "completed",
    at: 90000,
  });
  expect(definitive.cards.length).toBe(1);
});

test("notification overwrites approximate end and duration gives exact end", () => {
  let d = reduceData(empty(), {
    type: "bashStart",
    taskId: "x1",
    label: "shell",
    endsWithOwner: false,
    at: 0,
  });
  d = reduceData(d, {
    type: "bashEnd",
    taskId: "x1",
    status: "unknown",
    at: 60000,
  });
  expect([d.cards[0]?.end, d.cards[0]?.endApprox]).toEqual([60000, true]);
  d = reduceData(d, {
    type: "bashEnd",
    taskId: "x1",
    status: "completed",
    durationMs: 5000,
    at: 90000,
  });
  expect([d.cards[0]?.end, d.cards[0]?.status, d.cards[0]?.endApprox]).toEqual([
    5000,
    "completed",
    undefined,
  ]);
});

test("missing start creates an agent and approximate card", () => {
  const d = reduceData(empty(), {
    type: "turnEnd",
    agentId: "y",
    turnId: "t8",
    reason: "answer",
    at: 5,
  });
  expect([
    d.agents[0]?.id,
    d.agents[0]?.label,
    d.cards[0]?.start,
    d.cards[0]?.end,
    d.cards[0]?.startApprox,
  ]).toEqual(["y", "", 5, 5, true]);
});

test("spawn alone creates a node and owner-independent shells stay running", () => {
  let d = reduceData(empty(), {
    type: "spawn",
    agentId: "a",
    kind: "agent",
    label: "A",
    background: false,
    at: 0,
  });
  expect(tree(d).map((r) => [r.id, r.depth])).toEqual([
    ["main", 0],
    ["a", 1],
  ]);
  d = reduceData(d, {
    type: "bashStart",
    taskId: "x1",
    parentAgentId: "a",
    label: "shell",
    endsWithOwner: false,
    at: 0,
  });
  d = reduceData(d, {
    type: "turnEnd",
    agentId: "a",
    turnId: "t1",
    reason: "answer",
    at: 50,
  });
  expect(d.cards[0]?.status).toBe("running");
});

test("eviction preserves the other completed card bounds", () => {
  let d = empty();
  for (let i = 0; i < 300; i++) {
    d = reduceData(d, {
      type: "turnStart",
      agentId: "a",
      turnId: String(i),
      at: i * 10,
    });
    d = reduceData(d, {
      type: "turnEnd",
      agentId: "a",
      turnId: String(i),
      reason: "answer",
      at: i * 10 + 5,
    });
  }
  const remaining = d.cards.slice(1).map((c) => [c.key, c.start, c.end]);
  d = reduceData(d, {
    type: "turnStart",
    agentId: "a",
    turnId: "new",
    at: 4000,
  });
  expect(d.cards.length).toBe(300);
  expect(d.dropped).toBe(1);
  expect(d.cards.slice(0, 299).map((c) => [c.key, c.start, c.end])).toEqual(
    remaining,
  );
});

test("a shell listed missing closes approximately", () => {
  let d = reduceData(empty(), {
    type: "bashStart",
    taskId: "x1",
    label: "shell",
    endsWithOwner: false,
    at: 0,
  });
  d = reduceData(d, { type: "bashListed", taskIds: [], at: 40 });
  expect([
    d.cards[0]?.start,
    d.cards[0]?.end,
    d.cards[0]?.status,
    d.cards[0]?.endApprox,
  ]).toEqual([0, 40, "unknown", true]);
});

test("unknown notification id zz9 never creates a card", () => {
  const parsed = reduceData(empty(), {
    type: "bashEnd",
    taskId: "zz9",
    status: "unknown",
    at: 0,
  });
  expect(parsed.cards).toEqual([]);
});

test("late spawn merges metadata without approximating the start", () => {
  let d = reduceData(empty(), {
    type: "turnStart",
    agentId: "a",
    turnId: "t1",
    at: 0,
  });
  d = reduceData(d, {
    type: "spawn",
    agentId: "a",
    kind: "agent",
    label: "調査",
    background: false,
    at: 3,
  });
  expect(d.agents.length).toBe(1);
  expect([
    d.agents[0]?.label,
    d.agents[0]?.parentAgentId,
    d.cards[0]?.start,
    d.cards[0]?.startApprox,
  ]).toEqual(["調査", undefined, 0, undefined]);
  expect(tree(d).map((r) => [r.id, r.depth])).toEqual([
    ["main", 0],
    ["a", 1],
  ]);
});

test("a shell duration establishes its exact finish", () => {
  let d = reduceData(empty(), {
    type: "bashStart",
    taskId: "x1",
    label: "shell",
    endsWithOwner: false,
    at: 0,
  });
  d = reduceData(d, {
    type: "bashEnd",
    taskId: "x1",
    status: "completed",
    durationMs: 5000,
    at: 60000,
  });
  expect([d.cards[0]?.start, d.cards[0]?.end, d.cards[0]?.endApprox]).toEqual([
    0,
    5000,
    undefined,
  ]);
});

test("spawn followed by end without start uses approximate zero-length interval", () => {
  let d = reduceData(empty(), {
    type: "spawn",
    agentId: "x",
    kind: "agent",
    label: "X",
    background: false,
    at: 0,
  });
  d = reduceData(d, {
    type: "turnEnd",
    agentId: "x",
    turnId: "t9",
    reason: "answer",
    at: 5,
  });
  expect([d.cards[0]?.start, d.cards[0]?.end, d.cards[0]?.startApprox]).toEqual(
    [5, 5, true],
  );
});

test("eviction prefers completed cards and agents over older running ones", () => {
  let cards = reduceData(empty(), {
    type: "turnStart",
    agentId: "a",
    turnId: "running",
    at: 0,
  });
  for (let i = 0; i < 300; i++) {
    cards = reduceData(cards, {
      type: "turnStart",
      agentId: "a",
      turnId: String(i),
      at: i + 1,
    });
    if (i < 299)
      cards = reduceData(cards, {
        type: "turnEnd",
        agentId: "a",
        turnId: String(i),
        reason: "answer",
        at: i + 1,
      });
  }
  expect(cards.cards.some((c) => c.key === "agent:running")).toBe(true);
  expect(cards.cards.some((c) => c.key === "agent:0")).toBe(false);
  let agents = reduceData(empty(), {
    type: "turnStart",
    agentId: "running",
    turnId: "running",
    at: 0,
  });
  for (let i = 0; i < 300; i++) {
    agents = reduceData(agents, {
      type: "turnStart",
      agentId: String(i),
      turnId: String(i),
      at: i + 1,
    });
    if (i < 299)
      agents = reduceData(agents, {
        type: "turnEnd",
        agentId: String(i),
        turnId: String(i),
        reason: "answer",
        at: i + 1,
      });
  }
  expect(agents.agents.some((a) => a.id === "running")).toBe(true);
  expect(agents.agents.some((a) => a.id === "0")).toBe(false);
});
