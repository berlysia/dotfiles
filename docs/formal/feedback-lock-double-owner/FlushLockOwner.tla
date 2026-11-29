--------------------------- MODULE FlushLockOwner ---------------------------
\* Model of the dotfiles-feedback flush lock (state/flush.lock) as implemented
\* at the time of writing (2026-11-29):
\*   home/dot_claude/hooks/lib/dotfiles-feedback/lock.ts:102-172  acquireLock
\*   home/dot_claude/hooks/lib/dotfiles-feedback/flush.ts:150-155,264
\*   home/dot_claude/hooks/lib/dotfiles-feedback/refresh.ts:96-117
\*   home/dot_claude/hooks/lib/dotfiles-feedback/spool.ts:747-758,916-948
\*   home/dot_claude/hooks/lib/dotfiles-feedback/retry.ts:46-72
\*
\* One acquireLock call is modelled per process (the multi-round reacquire
\* loop of flush.ts:149-312 folds into "one call").  N processes race to
\* acquire a lock whose file still holds the content of a dead owner:
\* the owner was killed (kill -9 / power loss) so its release (flush.ts:305,
\* lock.ts:129-139) never ran, and the pid-liveness branch of classifyLock
\* (lock.ts:72-77) makes every later contender see "stale".  That dead owner
\* is the crash precondition, so it is the initial state; no in-flight crash
\* action is modelled (judgement call, see the ledger).
\*
\* N must be 3.  With 2 processes a reclaimer that renames a fresh lock
\* always restores it successfully (nothing else can occupy the path between
\* lock.ts:153 and lock.ts:162), so both properties hold.  The violation
\* needs (1) a reclaimer that observed the stale bytes, (2) an owner whose
\* fresh lock is moved by that reclaimer's rename, and (3) a third acquirer
\* inside the reclaimer's restore gap.
\*
\* Encoding.  Every syscall of lock.ts:102-172 is its own action; the pure
\* reads (classify at lock.ts:40-83, the aside re-read at lock.ts:160) are
\* one atomic action each because a read-only step cannot lose an
\* interleaving that matters.  The lock file content is modelled as an
\* integer: NoFile (path absent), Stale (the dead owner's bytes), or p (the
\* token of a live process p -- lock.ts:108-113 writes
\* {v,pid,startTime,acquiredAt}, unique per process).  aside[p] is the
\* content of p's private aside file, whose name embeds pid+random
\* (lock.ts:151), so asides never collide.  The byte comparison at
\* lock.ts:160 becomes aside[p] = Stale: the reclaim path is only reachable
\* when classify read the stale bytes (lock.ts:148-149), so "original" is
\* always Stale there.
EXTENDS Naturals

CONSTANT N
ASSUME N \in Nat /\ N >= 3

Procs == 1..N
NoFile == 0
Stale == N + 1

VARIABLES
  pc,         \* pc[p]: the next syscall of process p
  lock,       \* content of state/flush.lock: NoFile / Stale / token p
  aside,      \* aside[p]: content of p's aside file (NoFile = absent)
  sent,       \* set of processes with a line in sent.jsonl (<= 1 line each)
  snap,       \* snap[p]: snapshot taken by p's truncateSent read
  claimGone   \* claimGone[p]: p's sending/<id>.<nonce>.json is unlinked

vars == <<pc, lock, aside, sent, snap, claimGone>>

Terminal == {"done", "notowner"}

\* Stutter once every process has stopped, so a deadlock check (if the runner
\* enables it) sees no spurious deadlock.
Done ==
    /\ \A p \in Procs : pc[p] \in Terminal
    /\ UNCHANGED vars

InCritical(p) == pc[p] \in {"tread", "twrite", "mappend", "munlink"}

------------------------------------------------------------------------------
\* acquireLock, first create attempt: lock.ts:114-128,146
------------------------------------------------------------------------------
\* lock.ts:116-123 open(O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW), lock.ts:125
\* writeFile, lock.ts:127 close.  open+write+close is one action: the
\* transient empty file classifies as "held" (invalid record falls back to
\* fresh mtime age, lock.ts:80), so the collapse adds no owner transition.
\* Success means the process owns the lock; EEXIST (lock.ts:141) moves on to
\* classify (lock.ts:148).
FirstCreate(p) ==
    /\ pc[p] = "start"
    /\ lock' = IF lock = NoFile THEN p ELSE lock
    /\ pc' = [pc EXCEPT ![p] = IF lock = NoFile THEN "cs" ELSE "classify"]
    /\ UNCHANGED <<aside, sent, snap, claimGone>>

------------------------------------------------------------------------------
\* classifyLock: lock.ts:40-83, called from lock.ts:148-149
------------------------------------------------------------------------------
\* Pure read: "free" (lock.ts:50) and "held" (lock.ts:82) give up, only the
\* stale verdict (dead pid, lock.ts:72-77) continues to the reclaim.
Classify(p) ==
    /\ pc[p] = "classify"
    /\ pc' = [pc EXCEPT ![p] = IF lock = Stale THEN "rename" ELSE "notowner"]
    /\ UNCHANGED <<lock, aside, sent, snap, claimGone>>

------------------------------------------------------------------------------
\* stale reclaim: move the path aside, lock.ts:151-158
------------------------------------------------------------------------------
\* lock.ts:153 rename(path, aside): this moves whatever the path holds at
\* rename time, not the bytes classify read.
RenameGone(p) ==
    /\ pc[p] = "rename"
    /\ lock = NoFile
    /\ pc' = [pc EXCEPT ![p] = "notowner"]
    /\ UNCHANGED <<lock, aside, sent, snap, claimGone>>

RenameAside(p) ==
    /\ pc[p] = "rename"
    /\ lock # NoFile
    /\ aside' = [aside EXCEPT ![p] = lock]
    /\ lock' = NoFile
    /\ pc' = [pc EXCEPT ![p] = "readaside"]
    /\ UNCHANGED <<sent, snap, claimGone>>

------------------------------------------------------------------------------
\* re-read the aside and compare bytes: lock.ts:159-167
------------------------------------------------------------------------------
\* lock.ts:160 readFile(aside) != original: we moved a different (possibly
\* live) lock.  Only the stale bytes continue to lock.ts:171.
ReadAside(p) ==
    /\ pc[p] = "readaside"
    /\ aside[p] # NoFile
    /\ pc' = [pc EXCEPT ![p] = IF aside[p] = Stale THEN "unlinkReclaim"
                                ELSE "restore"]
    /\ UNCHANGED <<lock, aside, sent, snap, claimGone>>

\* lock.ts:162-165 link(aside, path): restore.  EEXIST is swallowed, so the
\* stolen lock survives only when the path is still free.
RestoreLink(p) ==
    /\ pc[p] = "restore"
    /\ lock' = IF lock = NoFile THEN aside[p] ELSE lock
    /\ pc' = [pc EXCEPT ![p] = "unlinkGiveup"]
    /\ UNCHANGED <<aside, sent, snap, claimGone>>

------------------------------------------------------------------------------
\* finally: unlink the aside, lock.ts:168-170
------------------------------------------------------------------------------
\* Runs on BOTH branches.  On the give-up branch it destroys the stolen
\* fresh owner's lock: this is the action that leaves two owners.
AsideUnlinkReclaim(p) ==
    /\ pc[p] = "unlinkReclaim"
    /\ aside' = [aside EXCEPT ![p] = NoFile]
    /\ pc' = [pc EXCEPT ![p] = "reclaimCreate"]
    /\ UNCHANGED <<lock, sent, snap, claimGone>>

AsideUnlinkGiveup(p) ==
    /\ pc[p] = "unlinkGiveup"
    /\ aside' = [aside EXCEPT ![p] = NoFile]
    /\ pc' = [pc EXCEPT ![p] = "notowner"]
    /\ UNCHANGED <<lock, sent, snap, claimGone>>

------------------------------------------------------------------------------
\* reclaim create: lock.ts:171 -> lock.ts:114-141
------------------------------------------------------------------------------
ReclaimCreate(p) ==
    /\ pc[p] = "reclaimCreate"
    /\ lock' = IF lock = NoFile THEN p ELSE lock
    /\ pc' = [pc EXCEPT ![p] = IF lock = NoFile THEN "cs" ELSE "notowner"]
    /\ UNCHANGED <<aside, sent, snap, claimGone>>

------------------------------------------------------------------------------
\* critical section under flush.lock
------------------------------------------------------------------------------
\* flush.ts:158-163: under the lock a flush claims items and sends them
\* (flush.ts:264 markSent); the refresh cleanup truncates sent.jsonl
\* (refresh.ts:105).  The claim rename (spool.ts:890-891) happens under the
\* same lock and is folded into the choice.  One op per acquisition is
\* modelled.  The "nothing due" exit (flush.ts:161-163, release without an
\* irreversible write) is dropped: the model makes every owner write, an
\* over-approximation that is conservative for a safety finding.
ChooseOp(p) ==
    /\ pc[p] = "cs"
    /\ \E op \in {"tread", "mappend"} :
           pc' = [pc EXCEPT ![p] = op]
    /\ UNCHANGED <<lock, aside, sent, snap, claimGone>>

\* spool.ts:749-751 readOrNull(sent.jsonl).  The MAX_SENT_LINES threshold
\* (spool.ts:752) is dropped: the model lets every truncate rewrite, an
\* over-approximation that only adds interleavings.
TruncRead(p) ==
    /\ pc[p] = "tread"
    /\ snap' = [snap EXCEPT ![p] = sent]
    /\ pc' = [pc EXCEPT ![p] = "twrite"]
    /\ UNCHANGED <<lock, aside, sent, claimGone>>

\* spool.ts:753-757 atomicWrite = temp + rename (retry.ts:53-68): one atomic
\* replace, modelled as one step.
TruncWrite(p) ==
    /\ pc[p] = "twrite"
    /\ sent' = snap[p]
    /\ pc' = [pc EXCEPT ![p] = "relReady"]
    /\ UNCHANGED <<lock, aside, snap, claimGone>>

\* spool.ts:925-945: one O_APPEND write of one line (atomic append).  The gh
\* call before it (flush.ts:248) and retry.reset after it (spool.ts:947,
\* retry.lock) are out of scope.
MarkAppend(p) ==
    /\ pc[p] = "mappend"
    /\ sent' = sent \cup {p}
    /\ pc' = [pc EXCEPT ![p] = "munlink"]
    /\ UNCHANGED <<lock, aside, snap, claimGone>>

\* spool.ts:946 unlinkIfPresent(claim): from here the only local record of
\* the issue is the sent.jsonl line.
MarkUnlink(p) ==
    /\ pc[p] = "munlink"
    /\ claimGone' = [claimGone EXCEPT ![p] = TRUE]
    /\ pc' = [pc EXCEPT ![p] = "relReady"]
    /\ UNCHANGED <<lock, aside, sent, snap>>

------------------------------------------------------------------------------
\* release: lock.ts:129-139
------------------------------------------------------------------------------
\* Read then unlink, modelled as one step: an occupied lock file's content
\* never changes in place (creates EEXIST at lock.ts:141; RestoreLink only
\* targets an absent path), so the read-then-unlink pair cannot unlink a
\* foreign token.  ENOENT is swallowed (lock.ts:134-137): the owner whose
\* lock was destroyed releases silently.
Release(p) ==
    /\ pc[p] = "relReady"
    /\ lock' = IF lock = p THEN NoFile ELSE lock
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<aside, sent, snap, claimGone>>

------------------------------------------------------------------------------
ProcStep(p) ==
    \/ FirstCreate(p)
    \/ Classify(p)
    \/ RenameGone(p)
    \/ RenameAside(p)
    \/ ReadAside(p)
    \/ RestoreLink(p)
    \/ AsideUnlinkReclaim(p)
    \/ AsideUnlinkGiveup(p)
    \/ ReclaimCreate(p)
    \/ ChooseOp(p)
    \/ TruncRead(p)
    \/ TruncWrite(p)
    \/ MarkAppend(p)
    \/ MarkUnlink(p)
    \/ Release(p)

Next ==
    \/ \E p \in Procs : ProcStep(p)
    \/ Done

------------------------------------------------------------------------------
\* Init: the crash precondition.  state/flush.lock still holds the dead
\* owner's bytes (Stale); no other starting state can produce the hazard.
------------------------------------------------------------------------------
Init ==
    /\ pc = [p \in Procs |-> "start"]
    /\ lock = Stale
    /\ aside = [p \in Procs |-> NoFile]
    /\ sent = {}
    /\ snap = [p \in Procs |-> {}]
    /\ claimGone = [p \in Procs |-> FALSE]

Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
\* Properties.
\*
\* (1) At most one process is inside the flush.lock critical section: a
\* truncateSent rewrite and a markSent append+claim-unlink must never run at
\* the same time (the contract flush.ts:150-155 / refresh.ts:96-117 rely on).
\* (2) A sent record whose claim file is already unlinked (spool.ts:946)
\* must still have its line in sent.jsonl: nothing may rewrite sent.jsonl
\* without it afterwards.
------------------------------------------------------------------------------
ExclusiveFlush ==
    \A p, q \in Procs : (p # q) => ~(InCritical(p) /\ InCritical(q))

NoSentRecordLoss == \A p \in Procs : claimGone[p] => p \in sent

=============================================================================
