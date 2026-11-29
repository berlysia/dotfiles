------------------------- MODULE OrphanJournal -------------------------
\* Model of the CURRENT implementation of the agent-learnings journal /
\* body / commit sequence.  The claim checked: every journal that a commit
\* introduces names a payload (localId -> version) that the same commit's
\* repos/<repo>.md actually holds.  collect-local.ts builds its event from
\* exactly that pair (collect-local.ts:737-753), so a mismatch becomes
\* `hold("payload-missing")` (598-602) or `hold("payload-hash-mismatch")`
\* (603-609), and the per destination+machine+repo barrier (516-527) then
\* blocks every later event of that repo.  The cursor only advances after a
\* delivered event (724), and the bad commit stays in `git log
\* -- collection-journal` (146-163), so the hold repeats on every run.
\*
\* Implementation cited (paths relative to the dotfiles repo root):
\*   home/dot_claude/hooks/lib/agent-collection/journal.ts
\*     writeJournalEntry 683-710, durable rename at 707
\*     writeFileDurable 186-241 (temp + fsync + rename, 206-224)
\*     captureJournalChanges 1009-1119, journals written at 1109-1117
\*     scanJournal 628-670 (reads work-tree journals; committed or not)
\*     readCommittedJournalTransactions 946-976 (git ls-tree HEAD only)
\*     discardJournalEntry 713-728 (only called on a caught body error)
\*   home/dot_claude/hooks/lib/agent-learnings/core/store.ts
\*     writeLearnings 314-336, writeFileSyncAtomic 121-129
\*     writeLearningsWithArchive 401-410 (archive first, then body)
\*     captureRepoLearningsChange 544-585 (journal before body)
\*     commitStore 149-168 (`git add -A -- .` at 156, commit at 161-163)
\*   home/dot_claude/scripts/learnings-worker.ts:637-664
\*     (capture, writeLearnings, then commit at 490-506)
\*   home/dot_claude/hooks/cli/learnings.ts:1532-1559 (add),
\*     2123-2154 (remove); lock at 1338-1341
\*   home/dot_claude/hooks/lib/agent-learnings/core/inbox.ts:513-552
\*   home/dot_claude/hooks/lib/agent-learnings/core/lock.ts
\*     isStale 28-43 (dead pid -> ESRCH -> stale), withStoreLock 100-149
\*
\* Abstraction / scope:
\*  - One repo file, one destination, one machine.  Two store writers
\*    w1/w2 (N = 2 in the .cfg); w1 adds E1, w2 adds E2.
\*  - A journal is a record [id |-> localId, ver |-> target payload version]
\*    of a put (add/update).  ver = 0 would be a remove (the same shape);
\*    this model exercises only adds, because the add crash is the topic's
\*    primary break.  update is `body[j.id] # j.ver` with ver > 0, and
\*    remove is `ver = 0`; both are the same invariant (see ledger.md).
\*  - `writeFileSyncAtomic` (store.ts:121-129) and `writeFileDurable`
\*    (journal.ts:206-224) are temp+rename, so `WriteJournal` and
\*    `WriteBody` are single atomic replaces.  A crash inside them is
\*    represented by crashing before them (the previous stage); the
\*    pre-rename temp file is out of scope (see ledger.md).
\*  - `git add -A` + `git commit` are one `Commit` action: a crash between
\*    them leaves a staged orphan, and the next `git add -A` re-stages the
\*    same work tree, so the separation cannot change the outcome.
\*  - The store lock is a PID lock file.  After SIGKILL the dead PID makes
\*    it stale (lock.ts:28-43), so the next writer can acquire it
\*    immediately; `Crash` therefore releases the lock.  The stale-steal
\*    window itself is not modelled.
\*  - collect is a read-only consumer of committed history.  Its reads
\*    cannot change the set of commits, so the invariant is evaluated at
\*    the commit that collect later reads.
\*
\* The violation needs a crash between the durable journal rename and the
\* body rename.  With no crash the lock serialises the read-modify-write
\* and every commit carries matching body and journal.
EXTENDS Naturals, Sequences

CONSTANTS N

Procs == 1..N

Entries == {"E1", "E2"}

\* w1 adds E1, w2 adds E2.  With N = 2 the targets are distinct, so the
\* retry/reuse path in captureJournalChanges (1056-1067) cannot match the
\* other process's journal.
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

-------------------------------------------------------------------------------
\* lock.ts:105-117 - withStoreLock's `openSync(lock, "wx")`.  Only one
\* writer can hold the store lock, exactly as the CLI (learnings.ts:1338),
\* the worker (learnings-worker.ts:468-470) and the inbox drain
\* (inbox.ts:564-568) do.
-------------------------------------------------------------------------------
Acquire(p) ==
    /\ pc[p] = "start"
    /\ lock = 0
    /\ lock' = p
    /\ pc' = [pc EXCEPT ![p] = "locked"]
    /\ UNCHANGED <<body, journal, headJournal, bad>>

-------------------------------------------------------------------------------
\* store.ts:274-312 - readLearnings / readLearningsAt of repos/<repo>.md.
\* One snapshot of the body under the lock; nothing else can write it until
\* this process releases the lock or dies.
-------------------------------------------------------------------------------
ReadBody(p) ==
    /\ pc[p] = "locked"
    /\ pc' = [pc EXCEPT ![p] = "read"]
    /\ UNCHANGED <<body, journal, headJournal, lock, bad>>

-------------------------------------------------------------------------------
\* journal.ts:946-976 - readCommittedJournalTransactions: `git ls-tree -r
\* --name-only HEAD -- collection-journal`.  Reads HEAD only, so an
\* uncommitted work-tree journal is not in the set.
-------------------------------------------------------------------------------
ReadHeadJournals(p) ==
    /\ pc[p] = "read"
    /\ pc' = [pc EXCEPT ![p] = "checked"]
    /\ UNCHANGED <<body, journal, headJournal, lock, bad>>

-------------------------------------------------------------------------------
\* journal.ts:628-670 - scanJournal: lstat/readdir/read of every file in
\* collection-journal/.  Committed and uncommitted journals are both
\* returned; only exact-identity reuse (1154-1189) removes one, and a
\* different localId never matches.
-------------------------------------------------------------------------------
ScanWorkJournals(p) ==
    /\ pc[p] = "checked"
    /\ pc' = [pc EXCEPT ![p] = "scanned"]
    /\ UNCHANGED <<body, journal, headJournal, lock, bad>>

-------------------------------------------------------------------------------
\* journal.ts:1109-1117 -> writeJournalEntry 683-710 -> writeFileDurable
\* 186-241.  The journal becomes visible only at the rename (707); the body
\* is still the old one.  This is the start of the crash window.
-------------------------------------------------------------------------------
WriteJournal(p) ==
    /\ pc[p] = "scanned"
    /\ journal' = journal \cup {[id |-> TargetOf[p], ver |-> VersionOf[p]]}
    /\ pc' = [pc EXCEPT ![p] = "journal"]
    /\ UNCHANGED <<body, headJournal, lock, bad>>

-------------------------------------------------------------------------------
\* store.ts:401-410 (archive first) -> 314-336 / 121-129 (body replace).
\* The archive write is inside the same window but does not change the
\* journal's payload, so it is folded in.  The body is a temp+rename, i.e.
\* one atomic replace.
-------------------------------------------------------------------------------
WriteBody(p) ==
    /\ pc[p] = "journal"
    /\ body' = [body EXCEPT ![TargetOf[p]] = VersionOf[p]]
    /\ pc' = [pc EXCEPT ![p] = "body"]
    /\ UNCHANGED <<journal, headJournal, lock, bad>>

-------------------------------------------------------------------------------
\* store.ts:149-168 - commitStore.  `git add -A -- .` (156) stages every
\* work-tree file, so it also stages journals that no transaction in this
\* process wrote; `git commit` (161-163) records them with the *current*
\* body.  `bad` is exactly the predicate collect applies later
\* (collect-local.ts:737-753, 598-609): for each newly committed journal,
\* the same commit's body must carry its payload version.
-------------------------------------------------------------------------------
Commit(p) ==
    LET newJournals == journal \ headJournal IN
    /\ pc[p] = "body"
    /\ bad' = (bad \/ (\E j \in newJournals : body[j.id] # j.ver))
    /\ headJournal' = headJournal \cup newJournals
    /\ pc' = [pc EXCEPT ![p] = "committed"]
    /\ UNCHANGED <<body, journal, lock>>

-------------------------------------------------------------------------------
\* lock.ts:124-134 - the finally block unlinks the lock file.
-------------------------------------------------------------------------------
Release(p) ==
    /\ pc[p] = "committed"
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<body, journal, headJournal, bad>>

-------------------------------------------------------------------------------
\* Non-deterministic crash (SIGKILL / OOM / power loss / Ctrl-C) at any
\* stage after the lock is taken.  The process never runs its later steps:
\* no catch block executes, so journal.ts:712-728
\* (discardJournalEntry) and store.ts:592-603 (discardJournalTransactions)
\* are never reached.  The PID lock is left behind but its PID is dead, so
\* the next writer sees it as stale and steals it (lock.ts:28-43, 46-77);
\* the model represents that by freeing `lock`.
-------------------------------------------------------------------------------
Crash(p) ==
    /\ pc[p] \in {"locked", "read", "checked", "scanned", "journal", "body",
                  "committed"}
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "crashed"]
    /\ UNCHANGED <<body, journal, headJournal, bad>>

-------------------------------------------------------------------------------
\* Terminal stutter: both writers are done or dead.  An uncommitted orphan
\* may remain in the work tree; with no further commit it is harmless, so
\* this state is allowed without a deadlock report.
-------------------------------------------------------------------------------
Done ==
    /\ \A p \in Procs : pc[p] \in {"done", "crashed"}
    /\ UNCHANGED vars

Next ==
    \/ \E p \in Procs : Acquire(p)
    \/ \E p \in Procs : ReadBody(p)
    \/ \E p \in Procs : ReadHeadJournals(p)
    \/ \E p \in Procs : ScanWorkJournals(p)
    \/ \E p \in Procs : WriteJournal(p)
    \/ \E p \in Procs : WriteBody(p)
    \/ \E p \in Procs : Commit(p)
    \/ \E p \in Procs : Release(p)
    \/ \E p \in Procs : Crash(p)
    \/ Done

-------------------------------------------------------------------------------
\* The claim.  `bad` is set only by Commit, from the actual body and the
\* actual journals being staged, so a reachable state with bad = TRUE is a
\* commit that collect will hold and barrier (collect-local.ts:598-609,
\* 516-527, 724).
-------------------------------------------------------------------------------
CommittedJournalMatchesBody == bad = FALSE

=============================================================================
