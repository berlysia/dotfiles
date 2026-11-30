------------------------- MODULE OrphanJournalSwept -------------------------
\* Fix model for the agent-learnings journal / body / commit sequence.
\* Same abstraction and claim as OrphanJournal.tla, with one new action:
\* before a writer computes routes (ScanWorkJournals -> WriteJournal) it
\* moves every uncommitted journal whose body does not match.  The sweep
\* keeps entries whose payload version equals the work-tree body and moves
\* the rest out of collection-journal/ (the implementation renames them to
\* `.state/orphan-journals/`; the model only removes them from `journal`).
\* Committed journals (headJournal) are never moved.
\*
\* Implementation cited (paths relative to the dotfiles repo root):
\*   home/dot_claude/hooks/lib/agent-learnings/core/store.ts
\*     sweepOrphanJournals (called before route allocation in
\*       captureRepoLearningsChange, before `git add` in commitStore, and
\*       from writeProposalLocked / applyMigration)
\*   home/dot_claude/hooks/lib/agent-collection/journal.ts
\*     scanJournal 628-670, readCommittedJournalTransactions 946-976,
\*     captureJournalChanges 1009-1119, writeJournalEntry 683-710
\*   home/dot_claude/hooks/lib/agent-learnings/core/store.ts
\*     commitStore 149-168 (`git add -A` then commit), writeLearnings 314-336
\*   home/dot_claude/hooks/lib/agent-collection/collect-local.ts
\*     readPayload 737-753, hold("payload-missing") 598-602,
\*     hold("payload-hash-mismatch") 603-609, barrier 516-527
\*
\* Everything else is the abstraction of OrphanJournal.tla: one repo file,
\* one destination, one machine, two writers w1/w2, puts only.  A crash
\* between the journal rename and the body rename leaves exactly the
\* uncommitted journal that the next writer's sweep removes.
EXTENDS Naturals, Sequences

CONSTANTS N

Procs == 1..N

Entries == {"E1", "E2"}

TargetOf == [p \in Procs |-> IF p = 1 THEN "E1" ELSE "E2"]
VersionOf == [p \in Procs |-> 1]

VARIABLES
    body,        \* [Entries -> 0..1]: work-tree repos/<repo>.md payload versions
    journal,     \* journals present in the work-tree collection-journal/
    headJournal, \* journals reachable from HEAD (already committed)
    pc,          \* [p \in Procs |-> stage]
    lock,        \* 0 = free, or the process holding the store lock
    bad          \* a commit staged a journal whose payload is absent/changed

vars == <<body, journal, headJournal, pc, lock, bad>>

Init ==
    /\ body = [e \in Entries |-> 0]
    /\ journal = {}
    /\ headJournal = {}
    /\ pc = [p \in Procs |-> "start"]
    /\ lock = 0
    /\ bad = FALSE

\* The sweep only considers journals not already in HEAD.
Uncommitted == journal \ headJournal

\* A journal must remain exactly when the work tree currently holds its ver.
KeptBySweep == { j \in Uncommitted : body[j.id] = j.ver }

------------------------------------------------------------------------------
\* lock.ts: only one writer holds the store lock.
------------------------------------------------------------------------------
Acquire(p) ==
    /\ pc[p] = "start"
    /\ lock = 0
    /\ lock' = p
    /\ pc' = [pc EXCEPT ![p] = "locked"]
    /\ UNCHANGED <<body, journal, headJournal, bad>>

------------------------------------------------------------------------------
\* store.ts readLearnings / readLearningsAt: one snapshot under the lock.
------------------------------------------------------------------------------
ReadBody(p) ==
    /\ pc[p] = "locked"
    /\ pc' = [pc EXCEPT ![p] = "read"]
    /\ UNCHANGED <<body, journal, headJournal, lock, bad>>

------------------------------------------------------------------------------
\* journal.ts readCommittedJournalTransactions: `git ls-tree ... HEAD`.
------------------------------------------------------------------------------
ReadHeadJournals(p) ==
    /\ pc[p] = "read"
    /\ pc' = [pc EXCEPT ![p] = "checked"]
    /\ UNCHANGED <<body, journal, headJournal, lock, bad>>

------------------------------------------------------------------------------
\* journal.ts scanJournal: every journal in collection-journal/, committed
\* and uncommitted.
------------------------------------------------------------------------------
ScanWorkJournals(p) ==
    /\ pc[p] = "checked"
    /\ pc' = [pc EXCEPT ![p] = "scanned"]
    /\ UNCHANGED <<body, journal, headJournal, lock, bad>>

------------------------------------------------------------------------------
\* store.ts sweepOrphanJournals: the new action.  Body is already a snapshot
\* (ReadBody); committed journals are preserved, and only journals whose
\* payload version differs from the body are moved out.  This is the same
\* predicate collect later uses (collect-local.ts:603-609).
------------------------------------------------------------------------------
Sweep(p) ==
    /\ pc[p] = "scanned"
    /\ journal' = (journal \cap headJournal) \cup KeptBySweep
    /\ pc' = [pc EXCEPT ![p] = "swept"]
    /\ UNCHANGED <<body, headJournal, lock, bad>>

------------------------------------------------------------------------------
\* journal.ts writeJournalEntry: journal durable before the body.
------------------------------------------------------------------------------
WriteJournal(p) ==
    /\ pc[p] = "swept"
    /\ journal' = journal \cup {[id |-> TargetOf[p], ver |-> VersionOf[p]]}
    /\ pc' = [pc EXCEPT ![p] = "journal"]
    /\ UNCHANGED <<body, headJournal, lock, bad>>

------------------------------------------------------------------------------
\* store.ts writeLearnings: atomic body replace.
------------------------------------------------------------------------------
WriteBody(p) ==
    /\ pc[p] = "journal"
    /\ body' = [body EXCEPT ![TargetOf[p]] = VersionOf[p]]
    /\ pc' = [pc EXCEPT ![p] = "body"]
    /\ UNCHANGED <<journal, headJournal, lock, bad>>

------------------------------------------------------------------------------
\* store.ts commitStore: after the sweep no uncommitted journal is staged
\* with a body that lacks its payload, so `bad` stays FALSE.
------------------------------------------------------------------------------
Commit(p) ==
    LET newJournals == journal \ headJournal IN
    /\ pc[p] = "body"
    /\ bad' = (bad \/ (\E j \in newJournals : body[j.id] # j.ver))
    /\ headJournal' = headJournal \cup newJournals
    /\ pc' = [pc EXCEPT ![p] = "committed"]
    /\ UNCHANGED <<body, journal, lock>>

------------------------------------------------------------------------------
\* lock.ts finally: unlink the lock file.
------------------------------------------------------------------------------
Release(p) ==
    /\ pc[p] = "committed"
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<body, journal, headJournal, bad>>

------------------------------------------------------------------------------
\* Non-deterministic crash (SIGKILL / OOM / power loss).  A dead PID makes
\* the lock stale, so the next writer can acquire it.
------------------------------------------------------------------------------
Crash(p) ==
    /\ pc[p] \in {"locked", "read", "checked", "scanned", "swept", "journal",
                  "body", "committed"}
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "crashed"]
    /\ UNCHANGED <<body, journal, headJournal, bad>>

------------------------------------------------------------------------------
\* Terminal stutter when both writers are done or dead.
------------------------------------------------------------------------------
Done ==
    /\ \A p \in Procs : pc[p] \in {"done", "crashed"}
    /\ UNCHANGED vars

Next ==
    \/ \E p \in Procs : Acquire(p)
    \/ \E p \in Procs : ReadBody(p)
    \/ \E p \in Procs : ReadHeadJournals(p)
    \/ \E p \in Procs : ScanWorkJournals(p)
    \/ \E p \in Procs : Sweep(p)
    \/ \E p \in Procs : WriteJournal(p)
    \/ \E p \in Procs : WriteBody(p)
    \/ \E p \in Procs : Commit(p)
    \/ \E p \in Procs : Release(p)
    \/ \E p \in Procs : Crash(p)
    \/ Done

------------------------------------------------------------------------------
\* Same claim.  A reachable bad = TRUE means a commit staged a journal whose
\* payload the same commit's body does not hold, which collect-local.ts holds
\* with a barrier (598-609, 516-527).
------------------------------------------------------------------------------
CommittedJournalMatchesBody == bad = FALSE

=============================================================================
