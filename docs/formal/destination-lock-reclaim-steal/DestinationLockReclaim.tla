--------------------------- MODULE DestinationLockReclaim ---------------------------
\* Model of the destination outbox lock (mkdir directory + owner.json) as
\* implemented at the time of writing (2026-11-29) in
\*   home/dot_claude/hooks/lib/agent-collection/outbox.ts
\*     recoverDestinationLock  553-579
\*     acquireDestinationLock  581-619
\*     releaseDestinationLock  621-634
\*     readOwner / pidAlive    516-545
\*   home/dot_claude/hooks/cli/learnings-share.ts:1258-1275  withDestinationLock
\*   home/dot_claude/hooks/lib/agent-collection/journal.ts:186-224  writeFileDurable
\*
\* Two `learnings-share` runs for the same destination (outboxPaths keyed by
\* destination id, outbox.ts:52-58) execute concurrently.  Initial states are
\* reachable states of the filesystem:
\*   (a) an earlier holder crashed while holding the lock: the directory and its
\*       owner.json (outbox.ts:598-604) record a pid that no longer exists;
\*   (b) no lock directory: the destination is free.
\*
\* The invariant checked by the .cfg is MutualExclusion: at most one live
\* process is between the mkdir that acquires the lock (outbox.ts:598) and the
\* rmSync of release (outbox.ts:629).
\*
\* Modelling decisions (chosen so the model never invents a violation):
\*   - Identity domain is strings only ("p1","p2","dead","none"): pids are never
\*     used in arithmetic, so there is no int/string comparison.
\*   - checkPathContainment (outbox.ts:557, journal.ts:192-205) always succeeds:
\*     the modelled paths are canonical and inside home.
\*   - writeFileDurable (journal.ts:206-224) is tmp-open/fsync/rename with a tmp
\*     name unique per pid; only the final rename is observable to the other
\*     process, so it is one atomic replace.  An existing regular file at the
\*     target IS replaced (journal.ts:195-205, 218).  The write-failure branch
\*     (outbox.ts:605-607 and its rmSync) is not modelled: a failed acquirer
\*     never becomes a holder, so it cannot produce two holders here.
\*   - rmSync(..., { recursive: true, force: true }) (outbox.ts:577, 606, 629)
\*     ignores ENOENT, so it is modelled as always succeeding.
\*   - ensureDir(paths.root) (outbox.ts:594) is an uncontended mkdir -p of the
\*     parent, folded into the mkdir attempt.
\*   - `fn` (learnings-share.ts:1271) is one control state: the holder sits in
\*     it while other processes run, which is what makes interleaving visible.
\*   - pidAlive (outbox.ts:538-545) is derived from pc: a modelled process' pid
\*     is alive unless it has crashed or exited; DeadOwner's pid is always gone.
\*   - `saw` is the owner identity read at outbox.ts:566, kept in the local
\*     variable `owner` of recoverDestinationLock: the hostname check (569) and
\*     pidAlive (570) use that local value, not a re-read.
\*   - Crash (killed between two syscalls) is a nondeterministic action; the
\*     crashed process' later steps never run and its lock stays on disk.
EXTENDS Naturals

CONSTANT Procs              \* {"p1", "p2"}, assigned in the .cfg

DeadOwner == "dead"         \* owner.json left by the crashed earlier holder
NoOwner  == "none"          \* no readable owner.json (outbox.ts:533-535 -> null)

PcValues ==
    {"start", "rLstat", "rRead", "rAlive", "rRename", "rRm",
     "acqMkdir1", "r2Lstat", "r2Read", "r2Alive", "r2Rename", "r2Rm",
     "acqMkdir2", "acqWrite", "fn", "relRead", "relRm",
     "done", "failed", "crashed"}

Terminal == {"done", "failed", "crashed"}

VARIABLES
  pc,        \* per process control point (PcValues)
  lockDir,   \* a directory exists at paths.lock (outbox.ts:561)
  owner,     \* identity in owner.json at paths.lock: NoOwner | DeadOwner | p
             \* (outbox.ts:516-536 readOwner; owner # NoOwner => lockDir)
  saw,       \* per process: the owner identity read at outbox.ts:566 (local
             \* `owner` of recoverDestinationLock)
  staged     \* per process: a directory is parked at its
             \* paths.lock.stale.<nonce> staging name (outbox.ts:571-573)

vars == <<pc, lockDir, owner, saw, staged>>

\* outbox.ts:538-545 pidAlive: a modelled process' pid is alive unless it has
\* crashed or exited (Terminal); DeadOwner's pid is always gone.
OwnerAlive(o) == IF o = DeadOwner THEN FALSE ELSE pc[o] \notin Terminal

\* Stutter once every process has stopped, so a deadlock check (if the runner
\* enables it) sees no spurious deadlock.
Done ==
    /\ \A p \in Procs : pc[p] \in Terminal
    /\ UNCHANGED vars

\* A process is holding the destination lock: it has mkdir'd the directory
\* (outbox.ts:598) and not yet finished the rmSync of release (outbox.ts:629).
Holding(p) == pc[p] \in {"acqWrite", "fn", "relRead", "relRm"}

------------------------------------------------------------------------------
\* INITIAL STATES
------------------------------------------------------------------------------
\* (a) after a crash of the earlier holder: the dir and its owner.json are on
\*     disk and its pid is dead (outbox.ts:598-604, learnings-share.ts:1270-1274
\*     never ran its finally).  (b) destination free.
Init ==
    /\ pc = [p \in Procs |-> "start"]
    /\ saw = [p \in Procs |-> NoOwner]
    /\ staged = [p \in Procs |-> FALSE]
    /\ \/ /\ lockDir = TRUE
          /\ owner = DeadOwner
       \/ /\ lockDir = FALSE
          /\ owner = NoOwner

------------------------------------------------------------------------------
\* withDestinationLock, first recover: learnings-share.ts:1265
------------------------------------------------------------------------------
\* learnings-share.ts:1263-1265  outboxPaths + recoverDestinationLock
Start(p) ==
    /\ pc[p] = "start"
    /\ pc' = [pc EXCEPT ![p] = "rLstat"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:561  lstatSync(paths.lock).isDirectory(); 562-563 ENOENT -> "free"
\* "free" is not "unknown", so withDestinationLock proceeds to acquire
\* (learnings-share.ts:1266-1268).
RLstat(p) ==
    /\ pc[p] = "rLstat"
    /\ pc' = [pc EXCEPT ![p] = IF lockDir THEN "rRead" ELSE "acqMkdir1"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:566  readOwner(paths); 533-535 unreadable/absent -> null ->
\* "unknown" (567) -> learnings-share.ts:1266-1267 fail.  A dir present since
\* 561 but vanished before 566, or a mkdir'd dir whose owner.json is not
\* written yet (598 before 599-604), both read as NoOwner here.  The value read
\* is kept in the local `owner` of recoverDestinationLock (modelled as saw).
RRead(p) ==
    /\ pc[p] = "rRead"
    /\ IF owner # NoOwner
         THEN /\ saw' = [saw EXCEPT ![p] = owner]
              /\ pc' = [pc EXCEPT ![p] = "rAlive"]
              /\ UNCHANGED <<lockDir, owner, staged>>
         ELSE /\ pc' = [pc EXCEPT ![p] = "failed"]
              /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:568-570  hostname equal (same host in this model) then
\* pidAlive(owner.pid) on the locally read owner (saw): dead -> try to reclaim,
\* alive -> "held" and withDestinationLock still proceeds to acquire
\* (learnings-share.ts:1268).
RAlive(p) ==
    /\ pc[p] = "rAlive"
    /\ pc' = [pc EXCEPT ![p] = IF ~OwnerAlive(saw[p]) THEN "rRename" ELSE "acqMkdir1"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:571-573  renameSync(paths.lock, staging).  This moves WHATEVER
\* directory is at paths.lock at this moment.  The owner read at 566 is never
\* re-verified after the rename (contrast dotfiles-feedback/lock.ts:153-167,
\* which re-reads the moved file and compares it with the original).  The moved
\* directory takes its owner.json with it, so paths.lock reads as NoOwner.
\* 574-576: paths.lock already gone -> ENOENT -> "unknown" -> fail (1267).
RRename(p) ==
    /\ pc[p] = "rRename"
    /\ IF lockDir
         THEN /\ lockDir' = FALSE
              /\ owner' = NoOwner
              /\ saw' = saw
              /\ staged' = [staged EXCEPT ![p] = TRUE]
              /\ pc' = [pc EXCEPT ![p] = "rRm"]
         ELSE /\ pc' = [pc EXCEPT ![p] = "failed"]
              /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:577  rmSync(staging, { recursive: true, force: true }) ->
\* "recovered" -> acquire (learnings-share.ts:1268)
RRm(p) ==
    /\ pc[p] = "rRm"
    /\ staged[p]
    /\ staged' = [staged EXCEPT ![p] = FALSE]
    /\ pc' = [pc EXCEPT ![p] = "acqMkdir1"]
    /\ UNCHANGED <<lockDir, owner, saw>>

------------------------------------------------------------------------------
\* acquireDestinationLock: outbox.ts:581-619 (attempt loop 596-617)
------------------------------------------------------------------------------
\* outbox.ts:594 + 598  ensureDir(root), then mkdirSync(paths.lock, 0o700)
AcqMkdir1(p) ==
    /\ pc[p] = "acqMkdir1"
    /\ IF ~lockDir
         THEN /\ lockDir' = TRUE
              /\ owner' = NoOwner      \* owner.json written only at 599-604
              /\ saw' = saw
              /\ pc' = [pc EXCEPT ![p] = "acqWrite"]
              /\ staged' = staged
         ELSE /\ pc' = [pc EXCEPT ![p] = "r2Lstat"]  \* EEXIST 611 -> recover 614
              /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:617-618  second mkdir EEXIST -> attempts exhausted -> "held" ->
\* learnings-share.ts:1269 fail.  (mkdir success = 598 again.)
AcqMkdir2(p) ==
    /\ pc[p] = "acqMkdir2"
    /\ IF ~lockDir
         THEN /\ lockDir' = TRUE
              /\ owner' = NoOwner
              /\ saw' = saw
              /\ pc' = [pc EXCEPT ![p] = "acqWrite"]
              /\ staged' = staged
         ELSE /\ pc' = [pc EXCEPT ![p] = "failed"]
              /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:599-609  writeFileDurable(owner.json) is one atomic tmp+rename
\* replace (journal.ts:206-224; an existing regular file IS replaced,
\* journal.ts:195-205) -> return ok -> fn (learnings-share.ts:1271).
\* Note it overwrites whatever owner.json is in the directory at paths.lock,
\* without verifying that the directory mkdir'd at 598 is still there.
AcqWrite(p) ==
    /\ pc[p] = "acqWrite"
    /\ lockDir
    /\ owner' = p
    /\ pc' = [pc EXCEPT ![p] = "fn"]
    /\ UNCHANGED <<lockDir, saw, staged>>

------------------------------------------------------------------------------
\* the protected work and the release
------------------------------------------------------------------------------
\* learnings-share.ts:1271  fn(paths): writeOutboxEvent (outbox.ts:132-160) etc.
FnDone(p) ==
    /\ pc[p] = "fn"
    /\ pc' = [pc EXCEPT ![p] = "relRead"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:625-627  readOwner + nonce check; owner.json unreadable (dir
\* already gone) or a foreign nonce -> "not-owner" -> no rm -> done
\* (learnings-share.ts:1272-1274 finally ignores the result).
RelRead(p) ==
    /\ pc[p] = "relRead"
    /\ pc' = [pc EXCEPT ![p] = IF owner = p THEN "relRm" ELSE "done"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:628-630  rmSync(paths.lock, { recursive: true, force: true })
\* removes whatever directory is at paths.lock at this moment.
RelRm(p) ==
    /\ pc[p] = "relRm"
    /\ lockDir' = FALSE
    /\ owner' = NoOwner
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<saw, staged>>

------------------------------------------------------------------------------
\* second recover, from acquire's EEXIST retry: outbox.ts:614
\* Same body as the first recover, but here only "recovered" continues
\* (615-616): "free"/"held"/"unknown" all fail.
------------------------------------------------------------------------------
\* outbox.ts:561-563  absent -> "free" -> 616 fail
R2Lstat(p) ==
    /\ pc[p] = "r2Lstat"
    /\ pc' = [pc EXCEPT ![p] = IF lockDir THEN "r2Read" ELSE "failed"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:566-567  no readable owner -> "unknown" -> 615 fail
R2Read(p) ==
    /\ pc[p] = "r2Read"
    /\ IF owner # NoOwner
         THEN /\ saw' = [saw EXCEPT ![p] = owner]
              /\ pc' = [pc EXCEPT ![p] = "r2Alive"]
              /\ UNCHANGED <<lockDir, owner, staged>>
         ELSE /\ pc' = [pc EXCEPT ![p] = "failed"]
              /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:568-570  alive -> "held" -> 616 fail
R2Alive(p) ==
    /\ pc[p] = "r2Alive"
    /\ pc' = [pc EXCEPT ![p] = IF ~OwnerAlive(saw[p]) THEN "r2Rename" ELSE "failed"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:571-576  rename; ENOENT -> "unknown" -> 615 fail
R2Rename(p) ==
    /\ pc[p] = "r2Rename"
    /\ IF lockDir
         THEN /\ lockDir' = FALSE
              /\ owner' = NoOwner
              /\ saw' = saw
              /\ staged' = [staged EXCEPT ![p] = TRUE]
              /\ pc' = [pc EXCEPT ![p] = "r2Rm"]
         ELSE /\ pc' = [pc EXCEPT ![p] = "failed"]
              /\ UNCHANGED <<lockDir, owner, saw, staged>>

\* outbox.ts:577-578  -> "recovered" -> retry mkdir (596-617, attempt 2)
R2Rm(p) ==
    /\ pc[p] = "r2Rm"
    /\ staged[p]
    /\ staged' = [staged EXCEPT ![p] = FALSE]
    /\ pc' = [pc EXCEPT ![p] = "acqMkdir2"]
    /\ UNCHANGED <<lockDir, owner, saw>>

------------------------------------------------------------------------------
\* process death
------------------------------------------------------------------------------
\* A CLI process killed between two syscalls (SIGKILL, terminal closed,
\* laptop killed): its lock dir, if held, stays on disk with its owner.json.
Crash(p) ==
    /\ pc[p] \notin Terminal
    /\ pc' = [pc EXCEPT ![p] = "crashed"]
    /\ UNCHANGED <<lockDir, owner, saw, staged>>

------------------------------------------------------------------------------
ProcStep(p) ==
    \/ Start(p)
    \/ RLstat(p)
    \/ RRead(p)
    \/ RAlive(p)
    \/ RRename(p)
    \/ RRm(p)
    \/ AcqMkdir1(p)
    \/ AcqMkdir2(p)
    \/ AcqWrite(p)
    \/ FnDone(p)
    \/ RelRead(p)
    \/ RelRm(p)
    \/ R2Lstat(p)
    \/ R2Read(p)
    \/ R2Alive(p)
    \/ R2Rename(p)
    \/ R2Rm(p)
    \/ Crash(p)

Next ==
    \/ \E p \in Procs : ProcStep(p)
    \/ Done

Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
\* PROPERTIES
------------------------------------------------------------------------------
\* At most one live process holds the destination lock at any time.  A crashed
\* process is no longer holding anything (its steps never run again); the lock
\* it leaves behind is dead weight that recovery is allowed to reclaim.
MutualExclusion == \A p, q \in Procs : p # q => ~(Holding(p) /\ Holding(q))

=============================================================================
