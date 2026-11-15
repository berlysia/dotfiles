declare module "claude-code" {
  interface PluginState {
    timeline: {
      tab: "report" | "tree";
      scaleIndex: number;
      data: Shaped<TimelineData>;
    };
  }
}
export type TimelineStatus =
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "unknown";
export type TimelineCard = {
  key: string;
  kind: "agent" | "bash";
  agentId?: string;
  parentAgentId?: string;
  label: string;
  start: number;
  end?: number;
  startApprox?: boolean;
  endApprox?: boolean;
  status: TimelineStatus;
  text: string;
  index: number;
  endsWithOwner?: boolean;
};
export type TimelineAgent = {
  id: string;
  parentAgentId?: string;
  label: string;
  kind: "agent" | "workflow";
  background: boolean;
  start: number;
  status: TimelineStatus;
  latestStart?: number;
};
export type TimelineData = {
  cards: TimelineCard[];
  agents: TimelineAgent[];
  dropped: number;
  droppedKeys: string[];
};
