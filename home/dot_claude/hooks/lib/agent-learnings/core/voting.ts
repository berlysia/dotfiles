import { normalizeHeading } from "./entry-text.ts";
import type { LearningEntry } from "./learnings-file.ts";
import { revisionOf, type LedgerRecord } from "./votes.ts";

export const VOTE_THRESHOLD = 2;
export const PROPOSAL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_OPEN_PROPOSALS = 3;

export type RejectionReason =
  | "human-uses-retire"
  | "no-session"
  | "not-common"
  | "retired"
  | "closed-proposal"
  | "expired"
  | "stale-rev"
  | "duplicate-session"
  | "one-proposal-per-session"
  | "proposal-cap";

export type VoteRequest = {
  operation: "propose" | "vote";
  target: `L-${string}` | `P-${string}`;
  rev: string;
  session: string;
};

export type Acceptance =
  | { accepted: true }
  | { accepted: false; reason: RejectionReason };

export type ReachedTarget = {
  target: `L-${string}`;
  action: "retire" | "replace";
  proposal?: `P-${string}`;
  rev: string;
  row: number;
  evidence: Array<{ session: string; fact: string }>;
};

type ProposalState = {
  record: Extract<LedgerRecord, { kind: "propose" }>;
  row: number;
  currentRev: string;
  sessions: Map<string, { row: number; fact: string }>;
  reachedAt: number | null;
  expired: boolean;
};

type Analysis = {
  starts: Map<string, number>;
  applies: Array<{
    record: Extract<LedgerRecord, { kind: "apply" }>;
    row: number;
  }>;
  proposals: Map<string, ProposalState>;
  retiredVotes: Map<
    string,
    Map<string, { row: number; fact: string; rev: string }>
  >;
};

const isProposalId = (id: string): id is `P-${string}` => id.startsWith("P-");

function analyze(input: {
  records: readonly LedgerRecord[];
  common: readonly LearningEntry[];
  now: string;
}): Analysis {
  const common = new Map(input.common.map((entry) => [entry.id, entry]));
  const abandoned = new Set(
    input.records
      .filter((row) => row.kind === "abandon")
      .map((row) => row.apply),
  );
  const starts = new Map<string, number>();
  const applies: Analysis["applies"] = [];
  const applyTargets = new Map<string, string>();
  for (let row = 0; row < input.records.length; row += 1) {
    const record = input.records[row];
    if (record?.kind === "apply") {
      applies.push({ record, row });
      applyTargets.set(record.id, record.target);
      if (!abandoned.has(record.id)) starts.set(record.target, row);
    } else if (record?.kind === "abandon" && record.reason === "manual") {
      const target = applyTargets.get(record.apply);
      if (target) starts.set(target, row);
    }
  }

  const proposals = new Map<string, ProposalState>();
  for (let row = 0; row < input.records.length; row += 1) {
    const record = input.records[row];
    if (record?.kind !== "propose") continue;
    const target = common.get(record.target);
    const start = starts.get(record.target) ?? -1;
    if (row <= start) continue;
    const currentRev = target ? revisionOf(target) : record.rev;
    const sessions = new Map<string, { row: number; fact: string }>();
    if (record.rev === currentRev)
      sessions.set(record.session, { row, fact: record.fact });
    proposals.set(record.id, {
      record,
      row,
      currentRev,
      sessions,
      reachedAt: null,
      expired: false,
    });
  }

  const retiredVotes: Analysis["retiredVotes"] = new Map();
  for (let row = 0; row < input.records.length; row += 1) {
    const record = input.records[row];
    if (record?.kind !== "vote") continue;
    if (isProposalId(record.target)) {
      const proposal = proposals.get(record.target);
      if (
        proposal &&
        row > proposal.row &&
        record.rev === proposal.currentRev &&
        record.rev === proposal.record.rev &&
        !proposal.sessions.has(record.session)
      ) {
        proposal.sessions.set(record.session, { row, fact: record.fact });
        if (
          proposal.sessions.size >= VOTE_THRESHOLD &&
          proposal.reachedAt === null
        )
          proposal.reachedAt = row;
      }
      continue;
    }
    const target = common.get(record.target);
    const start = starts.get(record.target) ?? -1;
    if (row <= start || (target && record.rev !== revisionOf(target))) continue;
    let sessions = retiredVotes.get(record.target);
    if (!sessions) {
      sessions = new Map();
      retiredVotes.set(record.target, sessions);
    }
    if (!sessions.has(record.session))
      sessions.set(record.session, { row, fact: record.fact, rev: record.rev });
  }

  const now = Date.parse(input.now);
  for (const proposal of proposals.values()) {
    const age = now - Date.parse(proposal.record.at);
    proposal.expired = proposal.reachedAt === null && age > PROPOSAL_TTL_MS;
  }

  return { starts, applies, proposals, retiredVotes };
}

function proposalClosedByApply(
  proposal: ProposalState,
  analysis: Analysis,
  records: readonly LedgerRecord[],
): boolean {
  const abandoned = new Set(
    records.filter((row) => row.kind === "abandon").map((row) => row.apply),
  );
  return analysis.applies.some(
    ({ record, row }) =>
      row > proposal.row &&
      record.target === proposal.record.target &&
      !abandoned.has(record.id),
  );
}

export function evaluateAcceptance(input: {
  records: readonly LedgerRecord[];
  common: readonly LearningEntry[];
  retired: readonly LearningEntry[];
  now: string;
  request: VoteRequest;
}): Acceptance {
  const { request } = input;
  if (request.session === "human")
    return { accepted: false, reason: "human-uses-retire" };
  if (request.session.length === 0)
    return { accepted: false, reason: "no-session" };

  const common = new Map(input.common.map((entry) => [entry.id, entry]));
  const retired = new Map(input.retired.map((entry) => [entry.id, entry]));
  const targetId =
    request.operation === "propose"
      ? request.target
      : isProposalId(request.target)
        ? (input.records.find(
            (record): record is Extract<LedgerRecord, { kind: "propose" }> =>
              record.kind === "propose" && record.id === request.target,
          )?.target ?? request.target)
        : request.target;
  if (!common.has(targetId) && !retired.has(targetId))
    return { accepted: false, reason: "not-common" };
  if (retired.has(targetId)) return { accepted: false, reason: "retired" };

  const target = common.get(targetId);
  if (!target) return { accepted: false, reason: "not-common" };
  const currentRev = revisionOf(target);
  const analysis = analyze({
    records: input.records,
    common: input.common,
    now: input.now,
  });

  let proposal: ProposalState | undefined;
  if (request.operation === "vote" && isProposalId(request.target)) {
    proposal = analysis.proposals.get(request.target);
    if (!proposal) return { accepted: false, reason: "closed-proposal" };
    if (proposalClosedByApply(proposal, analysis, input.records))
      return { accepted: false, reason: "closed-proposal" };
    if (proposal.expired) return { accepted: false, reason: "expired" };
  }

  if (request.rev !== currentRev)
    return { accepted: false, reason: "stale-rev" };
  if (proposal && proposal.record.rev !== currentRev)
    return { accepted: false, reason: "stale-rev" };

  if (request.operation === "vote") {
    const targetVotes = proposal
      ? proposal.sessions
      : (analysis.retiredVotes.get(targetId) ?? new Map());
    if (targetVotes.has(request.session))
      return { accepted: false, reason: "duplicate-session" };
    return { accepted: true };
  }

  const active = [...analysis.proposals.values()].filter(
    (item) =>
      item.record.target === targetId &&
      item.record.rev === currentRev &&
      !item.expired &&
      !proposalClosedByApply(item, analysis, input.records),
  );
  if (active.some((item) => item.record.session === request.session))
    return { accepted: false, reason: "one-proposal-per-session" };
  if (active.length >= MAX_OPEN_PROPOSALS)
    return { accepted: false, reason: "proposal-cap" };
  return { accepted: true };
}

export function reachedThresholds(input: {
  records: readonly LedgerRecord[];
  common: readonly LearningEntry[];
  now: string;
}): ReachedTarget[] {
  const analysis = analyze(input);
  const reached: ReachedTarget[] = [];
  const common = new Map(input.common.map((entry) => [entry.id, entry]));
  for (const [target, sessions] of analysis.retiredVotes) {
    const entry = common.get(target);
    const currentRev = entry ? revisionOf(entry) : null;
    const byRevision = new Map<
      string,
      Array<[string, { row: number; fact: string; rev: string }]>
    >();
    for (const vote of sessions.entries()) {
      if (currentRev !== null && vote[1].rev !== currentRev) continue;
      const group = byRevision.get(vote[1].rev) ?? [];
      group.push(vote);
      byRevision.set(vote[1].rev, group);
    }
    const candidates = [...byRevision.entries()]
      .filter(([, votes]) => votes.length >= VOTE_THRESHOLD)
      .map(([rev, votes]) => ({
        rev,
        votes: votes.sort((a, b) => a[1].row - b[1].row),
        row: votes[VOTE_THRESHOLD - 1]?.[1].row ?? -1,
      }))
      .sort((a, b) => a.row - b.row);
    const candidate = candidates[0];
    if (!candidate) continue;
    reached.push({
      target: target as `L-${string}`,
      action: "retire",
      rev: candidate.rev,
      row: candidate.row,
      evidence: candidate.votes.map(([session, value]) => ({
        session,
        fact: value.fact,
      })),
    });
  }
  for (const proposal of analysis.proposals.values()) {
    if (proposal.reachedAt === null || proposal.expired) continue;
    const ordered = [...proposal.sessions.entries()].sort(
      (a, b) => a[1].row - b[1].row,
    );
    reached.push({
      target: proposal.record.target,
      action: "replace",
      proposal: proposal.record.id,
      rev: proposal.currentRev,
      row: proposal.reachedAt,
      evidence: ordered.map(([session, value]) => ({
        session,
        fact: value.fact,
      })),
    });
  }

  const earliestByTarget = new Map<string, ReachedTarget>();
  for (const candidate of reached) {
    const current = earliestByTarget.get(candidate.target);
    if (!current || candidate.row < current.row)
      earliestByTarget.set(candidate.target, candidate);
  }
  return [...earliestByTarget.values()].sort((a, b) => a.row - b.row);
}

export function pendingApplies(records: readonly LedgerRecord[]) {
  const terminal = new Set(
    records
      .filter((r) => r.kind === "done" || r.kind === "abandon")
      .map((r) => r.apply),
  );
  return records.filter(
    (r): r is Extract<LedgerRecord, { kind: "apply" }> =>
      r.kind === "apply" && !terminal.has(r.id),
  );
}

export function ledgerStatus(records: readonly LedgerRecord[]) {
  const pending = pendingApplies(records);
  const latest = [...records].reverse().find((r) => r.kind === "apply");
  return {
    pending,
    inconsistent:
      pending.length > 1 ||
      (pending.length === 1 &&
        latest?.kind === "apply" &&
        latest.id !== pending[0]?.id),
  };
}

export function openVotes(input: {
  records: readonly LedgerRecord[];
  common: readonly LearningEntry[];
  now: string;
}) {
  const analysis = analyze(input);
  const proposals = [...analysis.proposals.values()].filter(
    (p) =>
      !p.expired &&
      p.record.rev === p.currentRev &&
      input.common.some((e) => e.id === p.record.target) &&
      !proposalClosedByApply(p, analysis, input.records),
  );
  return {
    proposals: proposals.map((p) => ({ ...p.record, votes: p.sessions.size })),
    counts: new Map(
      [...analysis.retiredVotes]
        .map(([id, sessions]): [string, number] => [id, sessions.size])
        .concat(
          proposals.map(
            (p) => [p.record.id, p.sessions.size] as [string, number],
          ),
        ),
    ),
  };
}

export function recentApplies(
  records: readonly LedgerRecord[],
  now: string,
  days: number,
) {
  const done = new Set(
    records.filter((r) => r.kind === "done").map((r) => r.apply),
  );
  const abandoned = new Set(
    records.filter((r) => r.kind === "abandon").map((r) => r.apply),
  );
  const restored = new Set(
    records
      .filter(
        (r) =>
          r.kind === "apply" &&
          r.action === "restore" &&
          done.has(r.id) &&
          !abandoned.has(r.id),
      )
      .map((r) => (r.kind === "apply" ? r.undoes : undefined)),
  );
  return records
    .filter(
      (r): r is Extract<LedgerRecord, { kind: "apply" }> =>
        r.kind === "apply" &&
        r.action !== "restore" &&
        Date.parse(r.at) >= Date.parse(now) - days * 86400000 &&
        Date.parse(r.at) <= Date.parse(now),
    )
    .map((r) => ({
      ...r,
      done: done.has(r.id),
      abandoned: abandoned.has(r.id),
      restored: restored.has(r.id),
    }));
}

export function skippedThresholdCount(input: {
  records: readonly LedgerRecord[];
  common: readonly LearningEntry[];
  now: string;
}) {
  const ids = new Set(input.common.map((e) => e.id));
  return reachedThresholds(input).filter((r) => !ids.has(r.target)).length;
}

export function blockedHeadings(input: {
  records: readonly LedgerRecord[];
  retired: readonly LearningEntry[];
}): ReadonlySet<string> {
  const abandoned = new Set(
    input.records
      .filter((row) => row.kind === "abandon")
      .map((row) => row.apply),
  );
  const done = new Set(
    input.records.filter((row) => row.kind === "done").map((row) => row.apply),
  );
  const restores = new Set(
    input.records
      .filter(
        (row) =>
          row.kind === "apply" &&
          row.action === "restore" &&
          !abandoned.has(row.id) &&
          done.has(row.id),
      )
      .map((row) => (row.kind === "apply" ? row.undoes : undefined))
      .filter((id): id is `A-${string}` => id !== undefined),
  );
  const headings = new Set(
    input.retired.map((entry) => normalizeHeading(entry.title)),
  );
  for (const record of input.records) {
    if (
      record.kind === "apply" &&
      record.action === "replace" &&
      record.before &&
      record.after &&
      record.before.title !== record.after.title &&
      !abandoned.has(record.id) &&
      !restores.has(record.id)
    )
      headings.add(normalizeHeading(record.before.title));
  }
  return headings;
}
