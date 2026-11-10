import {
  getExtra,
  normalizeUpdated,
  PROVENANCE_KEYS,
  setExtra,
  type LearningEntry,
  type LearningsFile,
} from "./learnings-file.ts";
import { readLearnings, writeLearnings } from "./store.ts";
import {
  appendLedgerRecord,
  appendLedgerRecords,
  readLedger,
  revisionOf,
  type EntrySnapshot,
  type LedgerRecord,
} from "./votes.ts";
import {
  blockedHeadings,
  evaluateAcceptance,
  reachedThresholds,
  pendingApplies,
  ledgerStatus,
} from "./voting.ts";
import {
  normalizeHeading,
  preprocessText,
  validateBody,
  validateTitle,
} from "./entry-text.ts";
import { MAX_ENTRIES } from "./ops.ts";

type VotingText =
  | {
      operation: "vote";
      target: `L-${string}` | `P-${string}`;
      session: string;
      fact: string;
      title?: undefined;
      body?: undefined;
    }
  | {
      operation: "propose";
      target: `L-${string}`;
      session: string;
      fact: string;
      title: string;
      body: string;
    };

export function prepareVotingInput(
  input: {
    operation: "vote" | "propose";
    target: string;
    session: string | null | undefined;
    fact: string;
    title?: string | undefined;
    body?: string | undefined;
  },
  extraRedact: readonly RegExp[],
): { ok: true; value: VotingText } | { ok: false; reason: string } {
  const { session, operation, target } = input;
  if (
    !session ||
    !/^[A-Za-z0-9_.:-]{1,200}$/.test(session) ||
    session === "." ||
    session === ".."
  )
    return { ok: false, reason: "no-session" };
  if (
    !(operation === "vote" ? /^[LP]-[0-9a-f]{12}$/ : /^L-[0-9a-f]{12}$/).test(
      target,
    )
  )
    return { ok: false, reason: "invalid target" };
  const fact = preprocessText(input.fact, extraRedact);
  if (fact.length > 200) return { ok: false, reason: "fact length" };
  const validFact = validateBody(fact, { allowUrl: false });
  if (!validFact.ok) return validFact;
  if (operation === "vote")
    return {
      ok: true,
      value: {
        operation,
        target: target as `L-${string}` | `P-${string}`,
        session,
        fact,
      },
    };
  const title = preprocessText(input.title ?? "", extraRedact);
  const body = preprocessText(input.body ?? "", extraRedact);
  const validTitle = validateTitle(title, { allowUrl: false });
  if (!validTitle.ok) return validTitle;
  const validBody = validateBody(body, { allowUrl: false });
  if (!validBody.ok) return validBody;
  return {
    ok: true,
    value: {
      operation,
      target: target as `L-${string}`,
      session,
      fact,
      title,
      body,
    },
  };
}

export type ApplyAction = "retire" | "replace" | "restore";
export type ApplyReason =
  | "ledger-inconsistent"
  | "ledger-full"
  | "not-common"
  | "target-missing"
  | "proposal-not-open"
  | "stale-rev"
  | "heading-conflict"
  | "nothing-to-undo"
  | "common-full"
  | "read-failed"
  | "write-failed";

export type AppliedChange = {
  id: `A-${string}`;
  target: `L-${string}`;
  action: ApplyAction;
  by: "votes" | "human";
  evidence: Array<{ session: string; fact: string }>;
  message?: string;
};

export type ApplyResult =
  | { ok: true; value: AppliedChange }
  | { ok: false; reason: ApplyReason };

export type SubmitResult =
  | { ok: true }
  | { ok: false; reason: ApplyReason | string };

export type ReconcileResult =
  | {
      ok: true;
      applied: AppliedChange[];
      skippedCount: number;
      abandonedCount: number;
      ledgerInconsistent: false;
    }
  | {
      ok: false;
      reason: "ledger-inconsistent" | "read-failed" | "write-failed";
      applied: AppliedChange[];
      skippedCount: number;
      abandonedCount: number;
      ledgerInconsistent: boolean;
    };

type State = {
  ledger: LedgerRecord[];
  common: LearningsFile;
  retired: LearningsFile;
};

type Snapshot = {
  id: `L-${string}`;
  action: ApplyAction;
  by: "votes" | "human";
  before: EntrySnapshot | null;
  after: EntrySnapshot | null;
  from: "common" | "retired";
  to: "common" | "retired";
  evidence: Array<{ session: string; fact: string }>;
  proposal?: `P-${string}`;
  undoes?: `A-${string}`;
};

export type ApplySnapshot = Snapshot;

export type PreviewChangeResult =
  | { ok: true; snapshot: ApplySnapshot; message?: string }
  | { ok: false; reason: ApplyReason };

const cloneEntry = (entry: LearningEntry): LearningEntry => ({
  ...entry,
  repos: [...entry.repos],
  extra: entry.extra.map(([key, value]) => [key, value]),
});

const sameText = (a: LearningEntry, b: LearningEntry): boolean =>
  a.title === b.title && a.body === b.body;

function loadState(store: string): State | null {
  const ledger = readLedger(store);
  const common = readLearnings(store, "common");
  const retired = readLearnings(store, "retired");
  if (!ledger.ok || !common.ok || !retired.ok) return null;
  return {
    ledger: ledger.records,
    common: common.value,
    retired: retired.value,
  };
}

// 根拠と見直しの印（src・why・checked・doubt・dup）を from のものにそろえる。null なら全部外す
function copyProvenance(
  target: LearningEntry,
  from: LearningEntry | null,
): LearningEntry {
  for (const key of PROVENANCE_KEYS)
    setExtra(target, key, from === null ? null : (getExtra(from, key) ?? null));
  return target;
}

function addRetiredMeta(
  entry: LearningEntry,
  today: string,
  by: "votes" | "human",
): LearningEntry {
  return {
    ...cloneEntry(entry),
    extra: [
      ...entry.extra.filter(([key]) => key !== "retired" && key !== "by"),
      ["retired", today.slice(0, 10)],
      ["by", by],
    ],
  };
}

function fileWith(
  file: LearningsFile,
  entries: LearningEntry[],
): LearningsFile {
  return { ...file, entries };
}

function append(store: string, record: LedgerRecord): ApplyReason | null {
  const result = appendLedgerRecord(store, record);
  if (result.ok) return null;
  return result.reason === "ledger-full" ? "ledger-full" : "write-failed";
}

function persist(
  store: string,
  common: LearningsFile,
  retired: LearningsFile,
  order: readonly ("common" | "retired")[],
  write: typeof writeLearnings,
): ApplyReason | null {
  for (const key of order) {
    const result = write(store, key === "common" ? common : retired);
    if (!result.ok) return "write-failed";
  }
  return null;
}

function doneRecord(id: `A-${string}`, at: string): LedgerRecord {
  return { v: 1, kind: "done", apply: id, at };
}

function isHeadingConflict(
  title: string,
  target: string,
  common: readonly LearningEntry[],
  retired: readonly LearningEntry[],
): boolean {
  const normalized = normalizeHeading(title);
  return [...common, ...retired].some(
    (entry) =>
      entry.id !== target && normalizeHeading(entry.title) === normalized,
  );
}

function openProposal(
  records: readonly LedgerRecord[],
  target: LearningEntry,
  proposalId: `P-${string}`,
  now: string,
): Extract<LedgerRecord, { kind: "propose" }> | null {
  const proposal = records.find(
    (record): record is Extract<LedgerRecord, { kind: "propose" }> =>
      record.kind === "propose" && record.id === proposalId,
  );
  if (!proposal) return null;
  const proposalIndex = records.indexOf(proposal);
  const abandoned = new Set(
    records
      .filter((record) => record.kind === "abandon")
      .map((record) => record.apply),
  );
  const hasClosedApply = records.some(
    (record, index) =>
      index > proposalIndex &&
      record.kind === "apply" &&
      record.target === proposal.target &&
      !abandoned.has(record.id),
  );
  const reached = reachedThresholds({ records, common: [target], now }).some(
    (item) => item.proposal === proposalId,
  );
  const age = Date.parse(now) - Date.parse(proposal.at);
  if (
    proposal.target !== target.id ||
    proposal.rev !== revisionOf(target) ||
    hasClosedApply ||
    (age > 14 * 24 * 60 * 60 * 1000 && !reached)
  )
    return null;
  return proposal;
}

function buildSnapshot(
  state: State,
  request: {
    target: `L-${string}`;
    action: ApplyAction;
    by: "votes" | "human";
    today: string;
    now: string;
    evidence?: Array<{ session: string; fact: string }>;
    proposal?: `P-${string}`;
  },
): { snapshot: Snapshot; message?: string } | ApplyReason {
  const commonIndex = state.common.entries.findIndex(
    (entry) => entry.id === request.target,
  );
  const retiredIndex = state.retired.entries.findIndex(
    (entry) => entry.id === request.target,
  );
  const commonEntry = state.common.entries[commonIndex];
  const retiredEntry = state.retired.entries[retiredIndex];

  if (request.action === "retire") {
    if (!commonEntry) return "not-common";
    const after = addRetiredMeta(commonEntry, request.today, request.by);
    return {
      snapshot: {
        id: request.target,
        action: "retire",
        by: request.by,
        before: cloneEntry(commonEntry),
        after,
        from: "common",
        to: "retired",
        evidence: request.evidence ?? [],
      },
    };
  }

  if (request.action === "replace") {
    if (!commonEntry) return "not-common";
    if (!request.proposal) return "proposal-not-open";
    const proposal = openProposal(
      state.ledger,
      commonEntry,
      request.proposal,
      request.now,
    );
    if (!proposal) return "proposal-not-open";
    if (proposal.rev !== revisionOf(commonEntry)) return "stale-rev";
    if (
      isHeadingConflict(
        proposal.title,
        request.target,
        state.common.entries,
        state.retired.entries,
      )
    )
      return "heading-conflict";
    const reached = reachedThresholds({
      records: state.ledger,
      common: state.common.entries,
      now: request.now,
    }).find(
      (item) =>
        item.target === request.target && item.proposal === request.proposal,
    );
    if (request.by === "votes" && !reached) return "proposal-not-open";
    // 本文が変わるので、古い本文への根拠と見直しの印は残さない（取り消しは before から戻す）
    const after: LearningEntry = copyProvenance(
      {
        ...cloneEntry(commonEntry),
        title: proposal.title,
        body: proposal.body,
        updated: request.today,
      },
      null,
    );
    return {
      snapshot: {
        id: request.target,
        action: "replace",
        by: request.by,
        before: cloneEntry(commonEntry),
        after,
        from: "common",
        to: "common",
        proposal: request.proposal,
        evidence: reached?.evidence ?? [
          { session: proposal.session, fact: proposal.fact },
        ],
      },
    };
  }

  const applied = state.ledger.filter(
    (record): record is Extract<LedgerRecord, { kind: "apply" }> =>
      record.kind === "apply" && record.target === request.target,
  );
  const abandoned = new Set(
    state.ledger
      .filter((record) => record.kind === "abandon")
      .map((record) => record.apply),
  );
  const previous = [...applied]
    .reverse()
    .find((record) => !abandoned.has(record.id));
  if (!previous || previous.action === "restore") return "nothing-to-undo";

  if (previous.action === "retire") {
    if (!retiredEntry || !previous.before) return "target-missing";
    if (!commonEntry && state.common.entries.length >= MAX_ENTRIES)
      return "common-full";
    const restored = cloneEntry(previous.before);
    if (
      isHeadingConflict(
        restored.title,
        request.target,
        state.common.entries,
        [],
      )
    )
      return "heading-conflict";
    return {
      snapshot: {
        id: request.target,
        action: "restore",
        by: request.by,
        before: cloneEntry(retiredEntry),
        after: restored,
        from: "retired",
        to: "common",
        undoes: previous.id,
        evidence: [],
      },
    };
  }

  if (!commonEntry || !previous.before) return "target-missing";
  const restored: LearningEntry = copyProvenance(
    {
      ...cloneEntry(commonEntry),
      title: previous.before.title,
      body: previous.before.body,
      updated: request.today,
    },
    previous.before,
  );
  if (
    isHeadingConflict(restored.title, request.target, state.common.entries, [])
  )
    return "heading-conflict";
  const hadHumanEdit =
    previous.after !== null && !sameText(commonEntry, previous.after);
  return {
    snapshot: {
      id: request.target,
      action: "restore",
      by: request.by,
      before: cloneEntry(commonEntry),
      after: restored,
      from: "common",
      to: "common",
      undoes: previous.id,
      evidence: [],
    },
    ...(hadHumanEdit ? { message: "人の編集を上書きした" } : {}),
  };
}

function writeSnapshot(
  store: string,
  state: State,
  apply: Extract<LedgerRecord, { kind: "apply" }>,
  write: typeof writeLearnings,
): ApplyReason | null {
  const { target, action, after } = apply;
  const common = [...state.common.entries];
  const retired = [...state.retired.entries];
  const commonIndex = common.findIndex((entry) => entry.id === target);
  const retiredIndex = retired.findIndex((entry) => entry.id === target);
  if (action === "retire") {
    if (commonIndex < 0 || !after) return "target-missing";
    const retiredWithoutTarget = retired.filter((entry) => entry.id !== target);
    retiredWithoutTarget.push(cloneEntry(after));
    retired.splice(0, retired.length, ...retiredWithoutTarget);
    common.splice(commonIndex, 1);
    return persist(
      store,
      fileWith(state.common, common),
      fileWith(state.retired, retired),
      ["retired", "common"],
      write,
    );
  }
  if (action === "replace") {
    if (commonIndex < 0 || !after) return "target-missing";
    common[commonIndex] = cloneEntry(after);
    return persist(
      store,
      fileWith(state.common, common),
      state.retired,
      ["common"],
      write,
    );
  }
  if (!after) return "target-missing";
  if (apply.from === "retired") {
    if (commonIndex < 0) {
      if (common.length >= MAX_ENTRIES) return "common-full";
      common.push(cloneEntry(after));
    }
    if (retiredIndex >= 0) retired.splice(retiredIndex, 1);
    return persist(
      store,
      fileWith(state.common, common),
      fileWith(state.retired, retired),
      ["common", "retired"],
      write,
    );
  }
  if (commonIndex < 0) return "target-missing";
  const current = common[commonIndex];
  const before = apply.before;
  if (
    !current ||
    !before ||
    (!sameText(current, before) && !sameText(current, after))
  )
    return "target-missing";
  common[commonIndex] = copyProvenance(
    {
      ...cloneEntry(current),
      title: after.title,
      body: after.body,
      updated: normalizeUpdated(after.updated) ?? after.updated,
    },
    after,
  );
  return persist(
    store,
    fileWith(state.common, common),
    state.retired,
    ["common"],
    write,
  );
}

function applyRecord(id: string, snapshot: Snapshot, at: string): LedgerRecord {
  return {
    v: 1,
    kind: "apply",
    id: id as `A-${string}`,
    target: snapshot.id,
    action: snapshot.action,
    ...(snapshot.undoes ? { undoes: snapshot.undoes } : {}),
    ...(snapshot.proposal ? { proposal: snapshot.proposal } : {}),
    by: snapshot.by,
    before: snapshot.before,
    after: snapshot.after,
    from: snapshot.from,
    to: snapshot.to,
    evidence: snapshot.evidence,
    at,
  };
}

function finishApply(
  store: string,
  state: State,
  apply: Extract<LedgerRecord, { kind: "apply" }>,
  now: string,
  write: typeof writeLearnings,
): ApplyReason | null {
  const written = writeSnapshot(store, state, apply, write);
  if (written !== null) return written;
  return append(store, doneRecord(apply.id, now));
}

function summaryFromApply(
  apply: Extract<LedgerRecord, { kind: "apply" }>,
  message?: string,
): AppliedChange {
  return {
    id: apply.id,
    target: apply.target,
    action: apply.action,
    by: apply.by,
    evidence: apply.evidence,
    ...(message ? { message } : {}),
  };
}

export function applyChange(input: {
  store: string;
  id: `A-${string}`;
  target: `L-${string}`;
  action: ApplyAction;
  by: "votes" | "human";
  today: string;
  now: string;
  evidence?: Array<{ session: string; fact: string }>;
  proposal?: `P-${string}`;
  writeLearnings?: typeof writeLearnings;
}): ApplyResult {
  const state = loadState(input.store);
  if (!state) return { ok: false, reason: "read-failed" };
  if (pendingApplies(state.ledger).length > 0)
    return { ok: false, reason: "ledger-inconsistent" };
  const built = buildSnapshot(state, input);
  if (typeof built === "string") return { ok: false, reason: built };
  const record = applyRecord(input.id, built.snapshot, input.now);
  const appended = append(input.store, record);
  if (appended) return { ok: false, reason: appended };
  const afterState = loadState(input.store);
  if (!afterState) return { ok: false, reason: "read-failed" };
  const apply = afterState.ledger.find(
    (item): item is Extract<LedgerRecord, { kind: "apply" }> =>
      item.kind === "apply" && item.id === input.id,
  );
  if (!apply) return { ok: false, reason: "read-failed" };
  const finished = finishApply(
    input.store,
    afterState,
    apply,
    input.now,
    input.writeLearnings ?? writeLearnings,
  );
  if (finished) return { ok: false, reason: finished };
  return { ok: true, value: summaryFromApply(apply, built.message) };
}

export function previewChange(input: {
  store: string;
  target: `L-${string}`;
  action: ApplyAction;
  by: "votes" | "human";
  today: string;
  now: string;
  evidence?: Array<{ session: string; fact: string }>;
  proposal?: `P-${string}`;
}): PreviewChangeResult {
  const state = loadState(input.store);
  if (!state) return { ok: false, reason: "read-failed" };
  if (pendingApplies(state.ledger).length > 0)
    return { ok: false, reason: "ledger-inconsistent" };
  const built = buildSnapshot(state, input);
  if (typeof built === "string") return { ok: false, reason: built };
  return {
    ok: true,
    snapshot: built.snapshot,
    ...(built.message ? { message: built.message } : {}),
  };
}

export function submitVote(input: {
  store: string;
  record: Extract<LedgerRecord, { kind: "vote" | "propose" }>;
  now: string;
}): SubmitResult {
  const state = loadState(input.store);
  if (!state) return { ok: false, reason: "read-failed" };
  if (ledgerStatus(state.ledger).inconsistent)
    return { ok: false, reason: "ledger-inconsistent" };
  const targetId = input.record.target;
  const learningsId = targetId.startsWith("P-")
    ? state.ledger.find(
        (row): row is Extract<LedgerRecord, { kind: "propose" }> =>
          row.kind === "propose" && row.id === targetId,
      )?.target
    : targetId;
  if (!learningsId) return { ok: false, reason: "closed-proposal" };
  const target = state.common.entries.find((entry) => entry.id === learningsId);
  const acceptance = evaluateAcceptance({
    records: state.ledger,
    common: state.common.entries,
    retired: state.retired.entries,
    now: input.now,
    request: {
      operation: input.record.kind,
      target: input.record.kind === "propose" ? input.record.target : targetId,
      session: input.record.session,
      rev: input.record.rev,
    },
  });
  if (!acceptance.accepted) return { ok: false, reason: acceptance.reason };
  const appended = appendLedgerRecord(
    input.store,
    input.record,
    target?.repos ?? [],
  );
  return appended.ok ? { ok: true } : { ok: false, reason: appended.reason };
}

function writeAbandon(
  store: string,
  apply: Extract<LedgerRecord, { kind: "apply" }>,
  reason: string,
  now: string,
): ApplyReason | null {
  return append(store, {
    v: 1,
    kind: "abandon",
    apply: apply.id,
    reason,
    at: now,
  });
}

export type AbandonPendingResult =
  | {
      ok: true;
      applies: Array<Extract<LedgerRecord, { kind: "apply" }>>;
    }
  | {
      ok: false;
      reason: "read-failed" | "not-inconsistent" | "changed" | string;
    };

export function abandonPendingApplies(input: {
  store: string;
  now: string;
  expectedIds: readonly `A-${string}`[];
}): AbandonPendingResult {
  const state = loadState(input.store);
  if (!state) return { ok: false, reason: "read-failed" };
  const status = ledgerStatus(state.ledger);
  if (!status.inconsistent) return { ok: false, reason: "not-inconsistent" };
  const ids = status.pending.map((apply) => apply.id);
  if (
    ids.length !== input.expectedIds.length ||
    ids.some((id, index) => id !== input.expectedIds[index])
  )
    return { ok: false, reason: "changed" };
  const appended = appendLedgerRecords(
    input.store,
    status.pending.map((apply) => ({
      v: 1 as const,
      kind: "abandon" as const,
      apply: apply.id,
      reason: "manual",
      at: input.now,
    })),
  );
  return appended.ok
    ? { ok: true, applies: status.pending }
    : { ok: false, reason: appended.reason };
}

function recoverPending(
  store: string,
  state: State,
  apply: Extract<LedgerRecord, { kind: "apply" }>,
  now: string,
  write: typeof writeLearnings,
): { reason: ApplyReason | null; abandoned: boolean } {
  const commonEntry = state.common.entries.find(
    (entry) => entry.id === apply.target,
  );
  const retiredEntry = state.retired.entries.find(
    (entry) => entry.id === apply.target,
  );
  let impossible: string | null = null;
  if (apply.action === "retire") {
    if (!commonEntry && !retiredEntry)
      impossible = "target missing from common and retired";
    else if (!commonEntry && retiredEntry) {
      const reason = append(store, doneRecord(apply.id, now));
      return { reason, abandoned: false };
    } else if (commonEntry) {
      const after = addRetiredMeta(
        commonEntry,
        apply.at.slice(0, 10),
        apply.by,
      );
      const updated: State = {
        ...state,
        common: fileWith(
          state.common,
          state.common.entries.filter((entry) => entry.id !== apply.target),
        ),
        retired: fileWith(
          state.retired,
          retiredEntry
            ? state.retired.entries
            : [...state.retired.entries, after],
        ),
      };
      if (retiredEntry)
        updated.common = fileWith(
          state.common,
          state.common.entries.filter((entry) => entry.id !== apply.target),
        );
      const written = persist(
        store,
        updated.common,
        updated.retired,
        ["retired", "common"],
        write,
      );
      if (written) return { reason: written, abandoned: false };
      return {
        reason: append(store, doneRecord(apply.id, now)),
        abandoned: false,
      };
    }
  } else if (apply.action === "replace") {
    if (!commonEntry || !apply.before || !apply.after)
      impossible = "replacement target missing";
    else if (sameText(commonEntry, apply.after)) {
      const reason = append(store, doneRecord(apply.id, now));
      return { reason, abandoned: false };
    } else if (sameText(commonEntry, apply.before)) {
      const updated = copyProvenance(
        {
          ...cloneEntry(commonEntry),
          title: apply.after.title,
          body: apply.after.body,
          updated: normalizeUpdated(apply.after.updated) ?? apply.after.updated,
        },
        apply.after,
      );
      const entries = state.common.entries.map((entry) =>
        entry.id === apply.target ? updated : entry,
      );
      const written = persist(
        store,
        fileWith(state.common, entries),
        state.retired,
        ["common"],
        write,
      );
      if (written) return { reason: written, abandoned: false };
      return {
        reason: append(store, doneRecord(apply.id, now)),
        abandoned: false,
      };
    } else impossible = "replacement changed while apply was pending";
  } else if (apply.from === "retired") {
    if (!apply.after) impossible = "restore snapshot missing";
    else if (!retiredEntry && commonEntry) {
      const reason = append(store, doneRecord(apply.id, now));
      return { reason, abandoned: false };
    } else if (!retiredEntry && !commonEntry)
      impossible = "restore target missing";
    else if (retiredEntry && commonEntry) {
      const written = persist(
        store,
        state.common,
        fileWith(
          state.retired,
          state.retired.entries.filter((entry) => entry.id !== apply.target),
        ),
        ["retired"],
        write,
      );
      if (written) return { reason: written, abandoned: false };
      return {
        reason: append(store, doneRecord(apply.id, now)),
        abandoned: false,
      };
    } else if (retiredEntry && !commonEntry) {
      if (state.common.entries.length >= MAX_ENTRIES)
        impossible = "common is full";
      else {
        const written = persist(
          store,
          fileWith(state.common, [
            ...state.common.entries,
            cloneEntry(apply.after),
          ]),
          state.retired,
          ["common"],
          write,
        );
        if (written) return { reason: written, abandoned: false };
        const refreshed = loadState(store);
        if (!refreshed) return { reason: "read-failed", abandoned: false };
        const finish = persist(
          store,
          refreshed.common,
          fileWith(
            refreshed.retired,
            refreshed.retired.entries.filter(
              (entry) => entry.id !== apply.target,
            ),
          ),
          ["retired"],
          write,
        );
        if (finish) return { reason: finish, abandoned: false };
        return {
          reason: append(store, doneRecord(apply.id, now)),
          abandoned: false,
        };
      }
    }
  } else {
    const current = commonEntry;
    if (!current || !apply.before || !apply.after)
      impossible = "restore target missing";
    else if (sameText(current, apply.after)) {
      const reason = append(store, doneRecord(apply.id, now));
      return { reason, abandoned: false };
    } else if (sameText(current, apply.before)) {
      const updated = copyProvenance(
        {
          ...cloneEntry(current),
          title: apply.after.title,
          body: apply.after.body,
          updated: normalizeUpdated(apply.after.updated) ?? apply.after.updated,
        },
        apply.after,
      );
      const written = persist(
        store,
        fileWith(
          state.common,
          state.common.entries.map((entry) =>
            entry.id === apply.target ? updated : entry,
          ),
        ),
        state.retired,
        ["common"],
        write,
      );
      if (written) return { reason: written, abandoned: false };
      return {
        reason: append(store, doneRecord(apply.id, now)),
        abandoned: false,
      };
    } else impossible = "restore target changed while apply was pending";
  }
  if (!impossible) return { reason: null, abandoned: false };
  return {
    reason: writeAbandon(store, apply, impossible, now),
    abandoned: true,
  };
}

export function reconcileLedger(input: {
  store: string;
  today: string;
  now: string;
  newApplyId: () => `A-${string}`;
  writeLearnings?: typeof writeLearnings;
}): ReconcileResult {
  const write = input.writeLearnings ?? writeLearnings;
  const applied: AppliedChange[] = [];
  let skippedCount = 0;
  let abandonedCount = 0;
  let state = loadState(input.store);
  if (!state)
    return {
      ok: false,
      reason: "read-failed",
      applied,
      skippedCount,
      abandonedCount,
      ledgerInconsistent: false,
    };
  const pending = pendingApplies(state.ledger);
  if (ledgerStatus(state.ledger).inconsistent) {
    return {
      ok: false,
      reason: "ledger-inconsistent",
      applied,
      skippedCount,
      abandonedCount,
      ledgerInconsistent: true,
    };
  }
  if (pending.length === 1) {
    const latestApply = [...state.ledger]
      .reverse()
      .find((record) => record.kind === "apply");
    const unfinished = pending[0];
    if (
      !unfinished ||
      latestApply?.kind !== "apply" ||
      latestApply.id !== unfinished.id
    ) {
      return {
        ok: false,
        reason: "ledger-inconsistent",
        applied,
        skippedCount,
        abandonedCount,
        ledgerInconsistent: true,
      };
    }
    const recovery = recoverPending(
      input.store,
      state,
      unfinished,
      input.now,
      write,
    );
    if (recovery.reason)
      return {
        ok: false,
        reason:
          recovery.reason === "ledger-inconsistent"
            ? "ledger-inconsistent"
            : "write-failed",
        applied,
        skippedCount,
        abandonedCount,
        ledgerInconsistent: recovery.reason === "ledger-inconsistent",
      };
    if (recovery.abandoned) abandonedCount += 1;
    else applied.push(summaryFromApply(unfinished));
    state = loadState(input.store);
    if (!state)
      return {
        ok: false,
        reason: "read-failed",
        applied,
        skippedCount,
        abandonedCount,
        ledgerInconsistent: false,
      };
  }

  const targets = reachedThresholds({
    records: state.ledger,
    common: state.common.entries,
    now: input.now,
  });
  for (const target of targets) {
    const result = applyChange({
      store: input.store,
      id: input.newApplyId(),
      target: target.target,
      action: target.action,
      by: "votes",
      today: input.today,
      now: input.now,
      evidence: target.evidence,
      writeLearnings: write,
      ...(target.proposal ? { proposal: target.proposal } : {}),
    });
    if (result.ok) applied.push(result.value);
    else if (result.reason === "ledger-inconsistent")
      return {
        ok: false,
        reason: "ledger-inconsistent",
        applied,
        skippedCount,
        abandonedCount,
        ledgerInconsistent: true,
      };
    else if (result.reason === "write-failed")
      return {
        ok: false,
        reason: "write-failed",
        applied,
        skippedCount,
        abandonedCount,
        ledgerInconsistent: false,
      };
    else skippedCount += 1;
  }
  return {
    ok: true,
    applied,
    skippedCount,
    abandonedCount,
    ledgerInconsistent: false,
  };
}

export function isBlockedHeading(
  records: readonly LedgerRecord[],
  retired: readonly LearningEntry[],
  title: string,
): boolean {
  return blockedHeadings({ records, retired }).has(normalizeHeading(title));
}
