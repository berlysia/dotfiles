------------------------------ MODULE LearningsLockReclaim ------------------------------
\* Model of the stale-lock RECLAIM path of the agent-learnings store lock.
\* Implementation: home/dot_claude/hooks/lib/agent-learnings/core/lock.ts --
\* stealIfStale (:46-77) and the acquisition loop withStoreLock (:100-148).
\* Callers that run this loop concurrently from several sessions:
\*   home/dot_claude/scripts/learnings-worker.ts:468-471, 920-923
\*   home/dot_claude/hooks/lib/agent-learnings/core/inbox.ts:564-568
\*   home/dot_claude/hooks/implementations/session.ts:571-584
\*   home/dot_claude/hooks/cli/learnings.ts:1338-1355
\*
\* Hazard question (different from the mtime hazard modelled in
\* LearningsLock.tla): the INITIAL state is a lock left by a dead holder.
\* Its pid is gone, so isStale is genuinely true through the pid branch
\* (:37-42).  N = 3 LIVE contenders then run the acquisition loop.
\* stealIfStale renames whatever sits at the lock path (:54) WITHOUT
\* re-checking that it is still the content it observed.  If a contender
\* re-created a LIVE lock between the observation (:136-138) and the
\* rename, the stealer moves that live lock aside, reads back mismatched
\* content (:65) and tries to restore it with linkSync (:71).  A third
\* contender can acquire the now-absent lock path before the restore; the
\* link then fails EEXIST, the error is swallowed (:73) and the side file
\* -- the live holder's only inode -- is unlinked unconditionally (:75).
\* The live holder keeps running fn() while the third contender owns a
\* fresh lock: two owners.
\*
\* Checked property: AtMostOneOwner -- at most one process has returned
\* from withStoreLock with {ok:true} and has not released yet, i.e.
\* pc[p] = "body" (fn() is running).  A dispossessed holder stays in
\* "body": nothing in the lock module re-checks ownership before the
\* release CAS at :129, so it is counted as an owner (same semantics as
\* LearningsLock.tla).
\*
\* State encoding (0 = absent everywhere, integers only):
\*   lock = 0        no file at the lock path
\*   lock = 1        the dead holder's content `<deadpid> <ms>`; the only
\*                   content whose pid is dead, hence the only stale
\*                   content: Stale(g) == g = 1
\*   lock = 2..3     a live contender's content, written by the g-th
\*                   acquisition; its pid is alive (:39), so it is never
\*                   stale, and its CAS release (:129) can remove it
\*   side[p]         content at p's private `lock.stale.<rand>` path; the
\*                   random name (:52) is known only to p, so side files
\*                   never collide and only p touches side[p]
\*   observed[p]     content read at :136
\*   myGen[p]        content p wrote when it acquired (:108, :113)
\*
\* Abstractions (see ledger.md, the section for this check):
\*  - openSync(lock,"wx") + writeSync + closeSync (:111-116) is one atomic
\*    Acquire, and the EEXIST branch (:122) is the separate action
\*    AcquireBusy.  The open-to-write window would expose an empty lock;
\*    an empty lock is never stale (the regex at :35 fails), never an
\*    owner, and the witness below needs no such state, so folding it
\*    cannot hide the reported violation.  Same fold as LearningsLock.tla.
\*  - No time passes, so the mtime branch of isStale (:34) never fires;
\*    staleness comes only from the pid branch (:37-42).  The mtime hazard
\*    is the separate check LearningsLock.tla.
\*  - readFileSync (:136), the statSync/kill verdict (:138) and the steal
\*    are separate steps; a statSync ENOENT (lock vanished since :136)
\*    maps to the same catch at :142-143 as a readFileSync ENOENT.
\*  - The release readFileSync + unlinkSync (:129) is one atomic CAS.  In
\*    that gap no acquire fits while the contents match, and if a rename
\*    intervenes the unlink ENOENTs and is swallowed (:130-132), so the
\*    fold adds no behaviour.
\*  - Contenders never crash and never leave the loop early; GiveUp
\*    models the deadline return of :146 once the model's acquisition
\*    budget (MaxGen) is spent.  The dead holder is only a content value,
\*    not a process.

EXTENDS Naturals, FiniteSets

CONSTANT N   \* number of live contenders, 3 in LearningsLockReclaim.cfg

Procs == 1..N
\* gen 1 is the dead holder's content; a two-owner state needs two
\* acquisitions (gen 2 and gen 3), so three generations bound every
\* two-owner run.
MaxGen == 3

VARIABLES
    lock,      \* content at the lock path; 0 = absent
    nextGen,   \* next content value to write; starts at 2
    pc,        \* per-process stage
    observed,  \* content read at lock.ts:136
    side,      \* content at the .stale.<rand> path; 0 = none
    myGen      \* content this process wrote when it acquired

vars == <<lock, nextGen, pc, observed, side, myGen>>

\* Only the dead holder's content (gen 1) is stale: its pid is gone, so
\* process.kill(pid, 0) fails with ESRCH (lock.ts:41).  Contents written
\* by live contenders have a live pid (lock.ts:39).
Stale(g) == g = 1

Init ==
    /\ lock = 1
    /\ nextGen = 2
    /\ pc = [p \in Procs |-> "idle"]
    /\ observed = [p \in Procs |-> 0]
    /\ side = [p \in Procs |-> 0]
    /\ myGen = [p \in Procs |-> 0]

\* lock.ts:111-117, 124-126 - the open("wx") attempt is its own branch
\* point: Acquire is the success branch, where writeSync writes
\* `<pid> <Date.now()>` and closeSync follows (folded, see header), and
\* fn() starts.
Acquire(p) ==
    /\ pc[p] \in {"idle", "retry"}
    /\ lock = 0
    /\ nextGen <= MaxGen
    /\ lock' = nextGen
    /\ myGen' = [myGen EXCEPT ![p] = nextGen]
    /\ nextGen' = nextGen + 1
    /\ pc' = [pc EXCEPT ![p] = "body"]
    /\ UNCHANGED <<observed, side>>

\* lock.ts:110-123 - the same attempt failing with EEXIST (:122); the loop
\* falls through to the read at :136.  A failed open touches no state.
AcquireBusy(p) ==
    /\ pc[p] \in {"idle", "retry"}
    /\ lock # 0
    /\ pc' = [pc EXCEPT ![p] = "readLock"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:136 - readFileSync(lock).  Separate step so other processes can
\* act between the read and the steal decision made from it.
ReadLock(p) ==
    /\ pc[p] = "readLock"
    /\ lock # 0
    /\ observed' = [observed EXCEPT ![p] = lock]
    /\ pc' = [pc EXCEPT ![p] = "staleCheck"]
    /\ UNCHANGED <<lock, nextGen, side, myGen>>

\* lock.ts:142-143 - readFileSync ENOENT: the lock vanished between the
\* failed open and the read.  The catch continues the loop, which skips
\* the sleep and retries the open at once (:143 `continue`).
ReadGone(p) ==
    /\ pc[p] = "readLock"
    /\ lock = 0
    /\ pc' = [pc EXCEPT ![p] = "retry"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:138, 34-42 - isStale on the content observed at :136.  Only the
\* pid branch is in scope (see header); the not-stale case falls through
\* :138-147 to the sleep and the next iteration.
StaleCheck(p) ==
    /\ pc[p] = "staleCheck"
    /\ lock # 0
    /\ pc' = [pc EXCEPT ![p] = IF Stale(observed[p]) THEN "steal" ELSE "retry"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:138, 142-143 - statSync ENOENT (the lock vanished between the
\* read at :136 and the stat at :138): the catch continues the loop, which
\* skips the sleep and retries the open at once.
StaleCheckGone(p) ==
    /\ pc[p] = "staleCheck"
    /\ lock = 0
    /\ pc' = [pc EXCEPT ![p] = "retry"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:54 - renameSync(lock, `lock.stale.<rand>`).  Moves WHATEVER is
\* at the lock path -- not necessarily the content observed at :136.  This
\* is the step that dispossesses a live holder.
RenameAside(p) ==
    /\ pc[p] = "steal"
    /\ lock # 0
    /\ side' = [side EXCEPT ![p] = lock]
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "readSide"]
    /\ UNCHANGED <<nextGen, observed, myGen>>

\* lock.ts:55-57 - renameSync ENOENT: another process moved the lock
\* first.  stealIfStale returns false and the loop falls through :146-147
\* to the sleep.
RenameGone(p) ==
    /\ pc[p] = "steal"
    /\ lock = 0
    /\ pc' = [pc EXCEPT ![p] = "retry"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:59-64 - readFileSync(stale).  The side name is private to p
\* (:52), so the file is always readable here and the catch at :62-64 is
\* unreachable.
ReadSide(p) ==
    /\ pc[p] = "readSide"
    /\ side[p] # 0
    /\ pc' = [pc EXCEPT ![p] = "compare"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:65 - compare the side content with the content observed at
\* :136.  The comparison itself is not a syscall; the two outcomes lead to
\* the two unlink/link syscalls below.
CompareSide(p) ==
    /\ pc[p] = "compare"
    /\ pc' = [pc EXCEPT ![p] = IF side[p] = observed[p] THEN "unlinkStolen" ELSE "restore"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:66 - contents match: the stealer really moved the stale lock it
\* observed.  unlinkSync(stale) and return true; :141 continues to the
\* next open attempt (pc "retry").
UnlinkStolen(p) ==
    /\ pc[p] = "unlinkStolen"
    /\ side' = [side EXCEPT ![p] = 0]
    /\ pc' = [pc EXCEPT ![p] = "retry"]
    /\ UNCHANGED <<lock, nextGen, observed, myGen>>

\* lock.ts:70-74 - contents differ: the file moved aside was created by
\* someone else after the observation.  linkSync(stale, lock) puts it back
\* when the lock path is still free; EEXIST (another contender acquired
\* meanwhile) is swallowed at :73.
RestoreLink(p) ==
    /\ pc[p] = "restore"
    /\ side[p] # 0
    /\ IF lock = 0 THEN lock' = side[p] ELSE lock' = lock
    /\ pc' = [pc EXCEPT ![p] = "unlinkSide"]
    /\ UNCHANGED <<nextGen, observed, side, myGen>>

\* lock.ts:75 - unlinkSync(stale), UNCONDITIONALLY, even after the EEXIST
\* above.  When the side file is a live holder's moved lock, this
\* destroys its only inode.  stealIfStale returns false; :146-147 sleep.
UnlinkSide(p) ==
    /\ pc[p] = "unlinkSide"
    /\ side' = [side EXCEPT ![p] = 0]
    /\ pc' = [pc EXCEPT ![p] = "retry"]
    /\ UNCHANGED <<lock, nextGen, observed, myGen>>

\* lock.ts:146 - the deadline passed: return {ok:false}.  In the model
\* this fires once the acquisition budget MaxGen is spent, which keeps the
\* state graph finite; a timeout is not an ownership event.
GiveUp(p) ==
    /\ pc[p] = "retry"
    /\ nextGen > MaxGen
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lock, nextGen, observed, side, myGen>>

\* lock.ts:124-133 - fn() returned; the finally block unlinks the lock
\* only if its content still equals what this process wrote (:129).  A
\* stolen holder reads the new content and leaves the lock alone; a
\* vanished lock ENOENTs into the catch at :130-132.
Release(p) ==
    /\ pc[p] = "body"
    /\ IF lock = myGen[p] THEN lock' = 0 ELSE lock' = lock
    /\ myGen' = [myGen EXCEPT ![p] = 0]
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<nextGen, observed, side>>

\* Terminal stutter so a finished run has no deadlock report.  Every
\* non-terminal pc has an enabled action, so this is the only quiescent
\* state.
Terminal ==
    /\ \A p \in Procs : pc[p] = "done"
    /\ UNCHANGED vars

Next ==
    \/ (\E p \in Procs : Acquire(p))
    \/ (\E p \in Procs : AcquireBusy(p))
    \/ (\E p \in Procs : ReadLock(p))
    \/ (\E p \in Procs : ReadGone(p))
    \/ (\E p \in Procs : StaleCheck(p))
    \/ (\E p \in Procs : StaleCheckGone(p))
    \/ (\E p \in Procs : RenameAside(p))
    \/ (\E p \in Procs : RenameGone(p))
    \/ (\E p \in Procs : ReadSide(p))
    \/ (\E p \in Procs : CompareSide(p))
    \/ (\E p \in Procs : UnlinkStolen(p))
    \/ (\E p \in Procs : RestoreLink(p))
    \/ (\E p \in Procs : UnlinkSide(p))
    \/ (\E p \in Procs : GiveUp(p))
    \/ (\E p \in Procs : Release(p))
    \/ Terminal

\* Processes that returned {ok:true} and have not released.  A
\* dispossessed holder is still in "body" and still writing, so it counts.
OwnerSet == {p \in Procs : pc[p] = "body"}
AtMostOneOwner == Cardinality(OwnerSet) <= 1

========================================================================================
