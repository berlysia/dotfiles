---- MODULE FeedbackPendingCap ----
\* Model of the CURRENT implementation of writePending's per-origin quota.
\*
\* Implementation under test:
\*   home/dot_claude/hooks/lib/dotfiles-feedback/spool.ts
\*     spool.ts:760-783  writePending(item, options)
\*     spool.ts:771-774  fs.readdir(pending) -> count files whose id matches origin
\*     spool.ts:775      if (count >= MAX_PENDING_PER_ORIGIN) throw PendingFullError
\*     spool.ts:776-777 origin cross-check
\*     spool.ts:778-782 atomicWrite(itemPath("pending", item.id), ...)
\*   home/dot_claude/hooks/lib/dotfiles-feedback/constants.ts:54
\*     MAX_PENDING_PER_ORIGIN = 50
\*   home/dot_claude/hooks/lib/dotfiles-feedback/retry.ts:46-72
\*     atomicWrite = open unique .tmp + write + close + rename + unlink tmp
\*
\* There is no lock around the readdir->guard->rename sequence: `send`
\* (home/dot_claude/hooks/cli/dotfiles-feedback.ts:459-466), `approve`
\* (cli/dotfiles-feedback.ts:926), ingest-vm (ingest-vm.ts:537-542, 700-705)
\* and the destination migration (spool.ts:1092-1095) all call writePending
\* without holding a pending-area lock. ingest-vm holds state/ingest.lock
\* (ingest-vm.ts:183-188) but that is private to ingest-vm and does not cover
\* `send`. flush.lock (flush.ts:150-154) covers only flush.
\*
\* Abstraction choices (kept deliberately small):
\*   - N = 2 processes and MaxPending = 1. The 49/50 failure is the same
\*     shape as 0/1; using 1 keeps the state space tiny.
\*   - pending is a set of process identities. Process p writes an item whose
\*     id is unique to p. Local ids are timestamp + 12 random hex bytes
\*     (item.ts:177-186; constants.ts:41), so two concurrent sends produce
\*     two distinct file names.
\*   - `fs.readdir` (spool.ts:771) is one atomic action (Read) that snapshots
\*     the count into readCount[p].
\*   - `atomicWrite` (retry.ts:46-72) is modeled as one atomic publish
\*     (Write): its temp path is unique per process (`${path}.${pid}.${rand}.tmp`,
\*     retry.ts:53, constants.ts:93) and only the final rename (retry.ts:68)
\*     changes the visible pending/ directory. The open/write/close/unlink tmp
\*     steps cannot affect another process's count, so folding them into the
\*     rename is a conservative abstraction for this property.
\*   - Removals (flush claim: spool.ts:884-896; sortPending: spool.ts:856-880)
\*     only lower the count and cannot rescue an overflow that was already
\*     committed by two renames, so they are omitted. This over-approximates
\*     the set of reachable overflow states, never under-approximates it.

EXTENDS Naturals, FiniteSets

CONSTANT N, MaxPending

Procs == 1..N

VARIABLES pending, readCount, pc

vars == <<pending, readCount, pc>>

Init ==
    /\ pending = {}
    /\ readCount = [p \in Procs |-> 0]
    /\ pc = [p \in Procs |-> "start"]

\* spool.ts:771-774 -- fs.readdir(pending) and count matching ids.
Read(p) ==
    /\ pc[p] = "start"
    /\ readCount' = [readCount EXCEPT ![p] = Cardinality(pending)]
    /\ pc' = [pc EXCEPT ![p] = "read"]
    /\ UNCHANGED pending

\* spool.ts:775 -- count is below the cap, so the write is allowed.
\* The check uses the stale snapshot readCount[p]: nothing re-reads the
\* directory between this point and the rename.
Guard(p) ==
    /\ pc[p] = "read"
    /\ readCount[p] < MaxPending
    /\ pc' = [pc EXCEPT ![p] = "write"]
    /\ UNCHANGED <<pending, readCount>>

\* spool.ts:775 -- count is at/over the cap; PendingFullError is thrown and
\* no file is written.
Full(p) ==
    /\ pc[p] = "read"
    /\ readCount[p] >= MaxPending
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<pending, readCount>>

\* spool.ts:778-782 together with retry.ts:68 -- the rename publishes
\* pending/<id>.json. Modeled as one atomic add.
Write(p) ==
    /\ pc[p] = "write"
    /\ pending' = pending \union {p}
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED readCount

\* Terminal stutter; not an implementation step. Keeps TLC from reporting a
\* deadlock in the all-done state.
Done ==
    /\ \A p \in Procs : pc[p] = "done"
    /\ UNCHANGED vars

Next ==
    \/ (\E p \in Procs : Read(p))
    \/ (\E p \in Procs : Guard(p))
    \/ (\E p \in Procs : Full(p))
    \/ (\E p \in Procs : Write(p))
    \/ Done

\* The intended contract: per-origin pending/ never exceeds MAX_PENDING_PER_ORIGIN.
PendingCap == Cardinality(pending) <= MaxPending

====
