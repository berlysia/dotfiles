---------------------------- MODULE DelegationPendingLock ----------------------------
\* Model of the delegation ledger's per-id mkdir lock and the ledger append
\* performed by `delegation record`, as implemented in
\*   home/dot_local/share/delegation/cli.ts
\*   home/dot_local/share/delegation/store.ts
\*   home/dot_local/share/delegation/constants.ts
\* at the time of writing (2026-11-29).
\*
\* Every action names the implementation step it stands for.  One pending id is
\* modelled.  Two processes run `delegation record <id>` concurrently.  The
\* initial states are reachable states of the store:
\*   (a) a lapse row exists and the pending file is gone  (delegation lapse <id>)
\*   (b) a pending file is open and no row exists yet      (delegation open)
\*
\* The invariant checked by the .cfg is NoDoubleRecord: one id must never get
\* two delegation ("record") rows.  MutualExclusion is defined too (see the
\* ledger); it is the "a live holder cannot be stolen from" invariant.
EXTENDS Naturals

CONSTANT N
ASSUME N \in Nat /\ N >= 2

Procs == 1..N

VARIABLES
  pc,         \* per process control point
  lock,       \* 0 = no <id>.lock directory, p = directory exists (last mkdir)
  lockOld,    \* the lock directory's mtime is older than LOCK_STALE_MS
  sawRow,     \* per process: the pre-lock ledger fold already had a row
  sawLapse,   \* per process: the pre-lock ledger fold had a lapse row
  pstate,     \* pending file's lifecycle field: none/open/bound/closed
  rows,       \* number of delegation rows appended for this id (0..2)
  lapseRow    \* a lapse row exists for this id

vars == <<pc, lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

Terminal == {"done", "doneSeen", "doneFail", "busy", "crashed"}

\* Stutter once every process has stopped, so a deadlock check (if the runner
\* enables it) sees no spurious deadlock.
Done ==
    /\ (\A p \in Procs : pc[p] \in Terminal)
    /\ UNCHANGED vars

\* A process is between the lock-protected read and the release.  Two of these
\* at once is the failure of the "live holder is never stolen from" property.
InFn(p) == pc[p] \in {"crit", "appendP", "unlink"}

------------------------------------------------------------------------------
\* INITIAL STATES
------------------------------------------------------------------------------
\* These are reachable: (a) after `delegation lapse <id>` (cli.ts:790,
\* store.ts:476-483) and (b) after `delegation open` (cli.ts:369).  See the
\* ledger for why the model starts here rather than from an empty store.
\* The third is the crash window of store.ts:480-481: the lapse row is written,
\* the pending is not removed, and the stale lock has since been broken.
InitialPending ==
    \/ (pstate = "none" /\ lapseRow = TRUE)
    \/ (pstate = "open" /\ lapseRow = FALSE)
    \/ (pstate = "open" /\ lapseRow = TRUE)

Init ==
    /\ pc = [p \in Procs |-> "start"]
    /\ lock = 0
    /\ lockOld = FALSE
    /\ sawRow = [p \in Procs |-> FALSE]
    /\ sawLapse = [p \in Procs |-> FALSE]
    /\ rows = 0
    /\ InitialPending

------------------------------------------------------------------------------
\* cmdRecord, before the lock: cli.ts:619-627
------------------------------------------------------------------------------
\* cli.ts:619  const folded = foldLedger(readLedger(store).rows);
\* cli.ts:621  const recorded = folded.delegations.find(...); if found -> 624-626
ReadPre(p) ==
    /\ pc[p] = "start"
    /\ sawRow' = [sawRow EXCEPT ![p] = (rows >= 1)]
    /\ sawLapse' = [sawLapse EXCEPT ![p] = lapseRow]
    /\ pc' = [pc EXCEPT ![p] = "pre"]
    /\ UNCHANGED <<lock, lockOld, pstate, rows, lapseRow>>

\* cli.ts:621-627: an already-recorded id takes the lock only to clear a
\* leftover pending (624).  That unlink is not modelled: sawRow is monotone and
\* it cannot write a row, so it cannot affect NoDoubleRecord.
Decide(p) ==
    /\ pc[p] = "pre"
    /\ pc' = [pc EXCEPT ![p] = (IF sawRow[p] THEN "doneSeen" ELSE "mkdir")]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

------------------------------------------------------------------------------
\* withPendingLock acquisition: store.ts:213-237
------------------------------------------------------------------------------
\* store.ts:219  mkdirSync(lock, { mode: 0o700 })
MkdirOk(p) ==
    /\ pc[p] = "mkdir"
    /\ lock = 0
    /\ lock' = p
    /\ lockOld' = FALSE
    /\ pc' = [pc EXCEPT ![p] = "crit"]
    /\ UNCHANGED <<sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:222-223  EEXIST
MkdirExists(p) ==
    /\ pc[p] = "mkdir"
    /\ lock # 0
    /\ pc' = [pc EXCEPT ![p] = "stat"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:225  statSync(lock).mtimeMs
StatLock(p) ==
    /\ pc[p] = "stat"
    /\ lock # 0
    /\ pc' = [pc EXCEPT ![p] = "age"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:229-231  the lock vanished between mkdir and stat: retry at once
StatGone(p) ==
    /\ pc[p] = "stat"
    /\ lock = 0
    /\ pc' = [pc EXCEPT ![p] = "mkdir"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:225  Date.now() - mtimeMs > LOCK_STALE_MS (constants.ts:63)
\* This model lets time pass while a live holder is inside fn: there is no
\* heartbeat and the mtime does not change during fn.
AgeStale(p) ==
    /\ pc[p] = "age"
    /\ lockOld
    /\ pc' = [pc EXCEPT ![p] = "break"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:233  fresh lock: sleepSync(retryDelayMs) then the next attempt
AgeFresh(p) ==
    /\ pc[p] = "age"
    /\ ~lockOld
    /\ pc' = [pc EXCEPT ![p] = "wait"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:226-227  rmdirSync(lock); continue
\* No owner check: this removes a lock even when its holder is alive.
BreakLock(p) ==
    /\ pc[p] = "break"
    /\ lock # 0
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "mkdir"]
    /\ UNCHANGED <<lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:229-231  rmdir lost the race (ENOENT): continue
BreakGone(p) ==
    /\ pc[p] = "break"
    /\ lock = 0
    /\ pc' = [pc EXCEPT ![p] = "mkdir"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:233 then the loop's next attempt
WaitRetry(p) ==
    /\ pc[p] = "wait"
    /\ pc' = [pc EXCEPT ![p] = "mkdir"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:236-237  maxAttempts exhausted -> StoreError("busy")
WaitGiveUp(p) ==
    /\ pc[p] = "wait"
    /\ pc' = [pc EXCEPT ![p] = "busy"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

------------------------------------------------------------------------------
\* fn(): store.ts:269-276 and cmdRecord's fallback cli.ts:628-639
------------------------------------------------------------------------------
\* store.ts:270  const current = readPending(store, id)
\* same action in cmdRecord (cli.ts:629) and lapsePending (store.ts:478)
CritPending(p) ==
    /\ pc[p] = "crit"
    /\ pstate # "none"
    /\ pc' = [pc EXCEPT ![p] = "appendP"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* store.ts:271  current === null -> no pending to write
CritNone(p) ==
    /\ pc[p] = "crit"
    /\ pstate = "none"
    /\ pc' = [pc EXCEPT ![p] = "relNone"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* cli.ts:631  appendLedger(store, rowFromPending(p, j))
AppendFromPending(p) ==
    /\ pc[p] = "appendP"
    /\ rows < 2
    /\ rows' = rows + 1
    /\ pc' = [pc EXCEPT ![p] = "unlink"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, lapseRow>>

\* cli.ts:632  removePendingFile(store, id) / store.ts:280-286
UnlinkPending(p) ==
    /\ pc[p] = "unlink"
    /\ pstate' = "none"
    /\ pc' = [pc EXCEPT ![p] = "relOk"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, rows, lapseRow>>

\* store.ts:240-244  finally { rmdirSync(lock) } catch { }
\* rmdir removes whatever directory is there, including another process's lock.
ReleaseAfterWrite(p) ==
    /\ pc[p] = "relOk"
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* cli.ts:628-634  withPendingLock returns false; the release has already run
ReleaseAfterNone(p) ==
    /\ pc[p] = "relNone"
    /\ lock' = 0
    /\ pc' = [pc EXCEPT ![p] = "checkLapse"]
    /\ UNCHANGED <<lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* cli.ts:636-637  const lapse = folded.lapses.find(...)
\* NOTE: `folded` is the ledger read at cli.ts:619, before the lock; it is not
\* re-read here and the append below is outside withPendingLock.
CheckLapse(p) ==
    /\ pc[p] = "checkLapse"
    /\ sawLapse[p]
    /\ pc' = [pc EXCEPT ![p] = "appendL"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

NoLapse(p) ==
    /\ pc[p] = "checkLapse"
    /\ ~sawLapse[p]
    /\ pc' = [pc EXCEPT ![p] = "doneFail"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* cli.ts:638  appendLedger(store, rowFromLapse(lapse, j))   [outside the lock]
AppendFromLapse(p) ==
    /\ pc[p] = "appendL"
    /\ rows < 2
    /\ rows' = rows + 1
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, lapseRow>>

------------------------------------------------------------------------------
\* Process death and time
------------------------------------------------------------------------------
\* A CLI process killed between two syscalls.  Its lock, if held, stays on disk.
Crash(p) ==
    /\ pc[p] \notin Terminal
    /\ pc' = [pc EXCEPT ![p] = "crashed"]
    /\ UNCHANGED <<lock, lockOld, sawRow, sawLapse, pstate, rows, lapseRow>>

\* Wall clock advances past LOCK_STALE_MS while the lock is held.
TimePasses ==
    /\ lock # 0
    /\ ~lockOld
    /\ lockOld' = TRUE
    /\ UNCHANGED <<pc, lock, sawRow, sawLapse, pstate, rows, lapseRow>>

------------------------------------------------------------------------------
\* Other operations on the same id (environment), serialized by the same lock.
\* These are one atomic action only because each one is wholly inside
\* withPendingLock (store.ts:213-246) and cannot interleave with a holder:
\* the model needs them to show the reachable pstate values, not to find the
\* record race.  EnvOpen is not lock-guarded in the implementation
\* (store.ts:187-202, O_EXCL); it is limited to a fresh id here.
------------------------------------------------------------------------------
\* cli.ts:369 / store.ts:187-202  createPending (O_EXCL, never for a taken id)
EnvOpen ==
    /\ lock = 0
    /\ pstate = "none"
    /\ ~lapseRow
    /\ rows = 0
    /\ pstate' = "open"
    /\ UNCHANGED <<pc, lock, lockOld, sawRow, sawLapse, rows, lapseRow>>

\* cli.ts:429-431  updatePending(p => p.agentId === null ? {...p, agentId} : null)
EnvBind ==
    /\ lock = 0
    /\ pstate = "open"
    /\ pstate' = "bound"
    /\ UNCHANGED <<pc, lock, lockOld, sawRow, sawLapse, rows, lapseRow>>

\* cli.ts:461-465  updatePending(p => p.closedAt !== null ? null : {..., closedAt})
EnvClose ==
    /\ lock = 0
    /\ pstate \in {"open", "bound"}
    /\ pstate' = "closed"
    /\ UNCHANGED <<pc, lock, lockOld, sawRow, sawLapse, rows, lapseRow>>

\* cli.ts:790 / store.ts:476-483  lapsePending: append lapse row, unlink pending
EnvLapse ==
    /\ lock = 0
    /\ pstate \in {"open", "bound", "closed"}
    /\ pstate' = "none"
    /\ lapseRow' = TRUE
    /\ UNCHANGED <<pc, lock, lockOld, sawRow, sawLapse, rows>>

------------------------------------------------------------------------------
ProcStep(p) ==
    \/ ReadPre(p)
    \/ Decide(p)
    \/ MkdirOk(p)
    \/ MkdirExists(p)
    \/ StatLock(p)
    \/ StatGone(p)
    \/ AgeStale(p)
    \/ AgeFresh(p)
    \/ BreakLock(p)
    \/ BreakGone(p)
    \/ WaitRetry(p)
    \/ WaitGiveUp(p)
    \/ CritPending(p)
    \/ CritNone(p)
    \/ AppendFromPending(p)
    \/ UnlinkPending(p)
    \/ ReleaseAfterWrite(p)
    \/ ReleaseAfterNone(p)
    \/ CheckLapse(p)
    \/ NoLapse(p)
    \/ AppendFromLapse(p)
    \/ Crash(p)

Next ==
    \/ \E p \in Procs : ProcStep(p)
    \/ TimePasses
    \/ EnvOpen \/ EnvBind \/ EnvClose \/ EnvLapse
    \/ Done

Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
\* Properties
------------------------------------------------------------------------------
\* (1) One id must never get two `record` rows.
NoDoubleRecord == rows <= 1

\* (4) At most one process is inside the read-modify-write at a time.
\* A process that died is not inside it any more (pc = "crashed").
MutualExclusion == \A p, q \in Procs : p # q => ~(InFn(p) /\ InFn(q))

\* Both, for a contract that wants the full safety statement.
Safety == NoDoubleRecord /\ MutualExclusion

===============================================================================
