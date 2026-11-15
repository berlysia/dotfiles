import type {
  TimelineStatus,
  TimelineCard,
  TimelineAgent,
  TimelineData,
} from "../types";
export type Status = TimelineStatus;
export type Card = TimelineCard;
export type Agent = TimelineAgent;
export type Data = TimelineData;
export type Event =
  | {
      type: "spawn";
      agentId: string;
      parentAgentId?: string;
      kind: "agent" | "workflow";
      label: string;
      background: boolean;
      at: number;
    }
  | { type: "turnStart"; agentId: string; turnId: string; at: number }
  | {
      type: "step";
      agentId: string;
      turnId: string;
      index: number;
      text: string;
      at: number;
    }
  | {
      type: "turnEnd";
      agentId: string;
      turnId: string;
      reason: "answer" | "error" | "refusal" | "aborted";
      text?: string;
      at: number;
    }
  | {
      type: "bashStart";
      taskId: string;
      parentAgentId?: string;
      label: string;
      endsWithOwner: boolean;
      at: number;
    }
  | {
      type: "bashEnd";
      taskId: string;
      status: Exclude<Status, "running">;
      durationMs?: number;
      at: number;
    }
  | { type: "bashListed"; taskIds: string[]; at: number }
  | {
      type: "listSnapshot";
      agents: { id: string; status: string }[];
      at: number;
    }
  | { type: "sessionEnd"; at: number };
export const empty = (): Data => ({
  cards: [],
  agents: [],
  dropped: 0,
  droppedKeys: [],
});
export function reduceData(input: Data, event: Event): Data {
  const d: Data = {
    cards: input.cards.map((c) => ({ ...c })),
    agents: input.agents.map((a) => ({ ...a })),
    dropped: input.dropped,
    droppedKeys: [...input.droppedKeys],
  };
  const discard = (key: string) => {
    d.dropped++;
    d.droppedKeys.push(key);
    d.droppedKeys = d.droppedKeys.slice(-300);
  };
  const isDropped = (key: string) => d.droppedKeys.includes(key);
  const ensureAgent = (id: string, at: number) => {
    let a = d.agents.find((x) => x.id === id);
    if (!a) {
      a = {
        id,
        label: "",
        kind: "agent",
        background: false,
        start: at,
        status: "unknown",
      };
      d.agents.push(a);
    }
    return a;
  };
  const close = (c: Card, status: Status, at: number, approx: boolean) => {
    if (c.end !== undefined && !c.endApprox) return;
    c.end = Math.max(c.start, at);
    c.status = status;
    if (approx) c.endApprox = true;
    else delete c.endApprox;
  };
  if ("agentId" in event && isDropped(`agent-id:${event.agentId}`)) return d;
  if (event.type === "spawn" && event.kind === "workflow") {
    d.agents = d.agents.filter((agent) => agent.id !== event.agentId);
    d.cards = d.cards.filter((card) => card.agentId !== event.agentId);
    d.droppedKeys = [...d.droppedKeys, `agent-id:${event.agentId}`].slice(-300);
    return d;
  }
  if (event.type === "spawn") {
    const a = ensureAgent(event.agentId, event.at);
    a.parentAgentId = event.parentAgentId;
    a.label = event.label;
    a.kind = event.kind;
    a.background = event.background;
  }
  if (
    event.type === "turnStart" ||
    event.type === "step" ||
    event.type === "turnEnd"
  ) {
    const key = `agent:${event.turnId}`;
    if (isDropped(key)) return d;
    const a = ensureAgent(event.agentId, event.at);
    let c = d.cards.find((x) => x.key === key);
    if (!c) {
      c = {
        key,
        kind: "agent",
        agentId: event.agentId,
        label: "",
        start: event.at,
        status: "running",
        text: "",
        index: -1,
        ...(event.type !== "turnStart" ? { startApprox: true } : {}),
      };
      d.cards.push(c);
    } else if (event.type === "turnStart" && c.startApprox) {
      c.start = Math.min(c.start, event.at);
      delete c.startApprox;
    }
    if (event.type === "step" && c.end === undefined && event.index > c.index) {
      c.index = event.index;
      c.text = event.text;
    }
    if (event.type === "turnEnd") {
      const wasClosed = c.end !== undefined && !c.endApprox;
      close(
        c,
        event.reason === "answer"
          ? "completed"
          : event.reason === "aborted"
            ? "killed"
            : "failed",
        event.at,
        false,
      );
      if (!wasClosed && event.text) c.text = event.text;
      for (const b of d.cards)
        if (
          b.kind === "bash" &&
          b.parentAgentId === event.agentId &&
          b.endsWithOwner &&
          b.end === undefined
        )
          close(b, "unknown", event.at, true);
    }
    if (a.latestStart === undefined || c.start >= a.latestStart) {
      a.latestStart = c.start;
      a.status = c.status;
    }
  }
  if (event.type === "bashStart") {
    const key = `bash:${event.taskId}`;
    if (!isDropped(key) && !d.cards.some((c) => c.key === key))
      d.cards.push({
        key,
        kind: "bash",
        parentAgentId: event.parentAgentId,
        label: event.label,
        start: event.at,
        status: "running",
        text: "",
        index: -1,
        endsWithOwner: event.endsWithOwner,
      });
  }
  if (event.type === "bashEnd") {
    const c = d.cards.find((x) => x.key === `bash:${event.taskId}`);
    if (c)
      close(
        c,
        event.status,
        event.durationMs === undefined ? event.at : c.start + event.durationMs,
        event.durationMs === undefined,
      );
  }
  if (event.type === "bashListed")
    for (const c of d.cards)
      if (
        c.kind === "bash" &&
        c.end === undefined &&
        !event.taskIds.includes(c.key.slice(5))
      )
        close(c, "unknown", event.at, true);
  if (event.type === "listSnapshot")
    for (const a of event.agents)
      if (
        a.status === "completed" ||
        a.status === "failed" ||
        a.status === "killed"
      )
        for (const c of d.cards)
          if (c.agentId === a.id && c.end === undefined) {
            close(c, a.status, event.at, true);
            const agent = d.agents.find((x) => x.id === a.id);
            if (agent && agent.latestStart === c.start) agent.status = c.status;
          }
  if (event.type === "sessionEnd") {
    for (const c of d.cards)
      if (c.end === undefined) close(c, "unknown", event.at, true);
    for (const a of d.agents) if (a.status === "running") a.status = "unknown";
  }
  while (d.cards.length > 300) {
    const ordered = [...d.cards].sort(
      (a, b) =>
        Number(a.end === undefined) - Number(b.end === undefined) ||
        a.start - b.start,
    );
    for (const victim of ordered.slice(0, 1)) {
      d.cards = d.cards.filter((c) => c !== victim);
      discard(victim.key);
    }
  }
  while (d.agents.length > 300) {
    const ordered = [...d.agents].sort(
      (a, b) =>
        Number(a.status === "running") - Number(b.status === "running") ||
        a.start - b.start,
    );
    for (const victim of ordered.slice(0, 1)) {
      d.agents = d.agents.filter((a) => a !== victim);
      discard(`agent-id:${victim.id}`);
    }
  }
  return d;
}
export type TreeRow = {
  id: string;
  label: string;
  status: Status;
  depth: number;
};
export function tree(data: Data): TreeRow[] {
  const rows: TreeRow[] = [
    { id: "main", label: "main", status: "running", depth: 0 },
  ];
  const seen = new Set(["main"]);
  const nodes = [
    ...data.agents.map((a) => ({
      id: a.id,
      parent: a.parentAgentId,
      label: a.label || a.id,
      status: a.status,
    })),
    ...data.cards
      .filter((c) => c.kind === "bash")
      .map((c) => ({
        id: c.key,
        parent: c.parentAgentId,
        label: c.label,
        status: c.status,
      })),
  ];
  const visit = (parent: string, depth: number) => {
    for (const n of nodes)
      if (
        !seen.has(n.id) &&
        (n.parent === parent ||
          (parent === "main" &&
            (!n.parent || !nodes.some((x) => x.id === n.parent))))
      ) {
        seen.add(n.id);
        rows.push({ id: n.id, label: n.label, status: n.status, depth });
        visit(n.id, depth + 1);
      }
  };
  visit("main", 1);
  for (const n of nodes)
    if (!seen.has(n.id)) {
      seen.add(n.id);
      rows.push({ id: n.id, label: n.label, status: n.status, depth: 1 });
      visit(n.id, 2);
    }
  return rows;
}
