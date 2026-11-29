---- MODULE DestinationLockOwnerless ----
\* Model of the CURRENT destination-lock implementation:
\*
\*   home/dot_claude/hooks/lib/agent-collection/outbox.ts
\*     490-493   design note: mkdir + owner pid/hostname/nonce; never steal on
\*               time alone; an unknown owner is kept ("保留")
\*     516-536   readOwner: owner.json missing / unparsable / invalid -> null
\*     538-545   pidAlive: process.kill(pid, 0), EPERM counts as alive
\*     553-579   recoverDestinationLock: missing -> "free"; lstat present but
\*               no readable owner -> "unknown"; same host + dead pid ->
\*               rename lock to <lock>.stale.<nonce> then rm it
\*     581-619   acquireDestinationLock: mkdirSync(<lock>) FIRST (598), then
\*               writeFileDurable(owner.json) (599-604); on EEXIST recover and
\*               retry; "unknown" -> unknown-owner (615), anything else that
\*               is not "recovered" -> held (616)
\*     621-634   releaseDestinationLock: readOwner, nonce match, rm -rf <lock>
\*   home/dot_claude/hooks/lib/agent-collection/journal.ts
\*     181-241   writeFileDurable: open <path>.tmp.<pid>.<rand> (206-209),
\*               write + fsync + close (210-217), rename tmp -> owner.json
\*               (218), fsync the directory (219-224)
\*   home/dot_claude/hooks/cli/learnings-share.ts
\*     1258-1275 withDestinationLock: pre-check recoverDestinationLock (1265),
\*               "unknown" -> exit 2 (1266-1267), else acquire (1268-1269),
\*               finally release (1272-1274)
\*     886-890   receive/collect (not --dry-run)/send/process go through
\*               withDestinationLock
\*     1233      merge/publish also goes through withDestinationLock
\*               (propose/withdraw/restore and migrate use a store lock
\*               instead, learnings-share.ts:1112-1126, 1913-1931, and never
\*               touch <lock>)
\*
\* The hazard: mkdir(2) (outbox.ts:598) publishes the lock directory before
\* the owner record exists.  writeFileDurable only makes owner.json visible at
\* its final rename (journal.ts:218), so the process can die after mkdir and
\* before that rename.  The surviving directory has no readable owner; every
\* later recoverDestinationLock returns "unknown" (outbox.ts:566-567) and
\* acquireDestinationLock returns "unknown-owner" (outbox.ts:614-616).  No
\* action in the model removes an ownerless directory, and the code has no
\* age-based takeover (outbox.ts:490-493) nor a repair CLI.
\*
\* Abstraction choices (kept small; they over-approximate interleavings and do
\* not remove any crash window):
\*   - N = 2 CLI processes, one shared destination, all on the same host
\*     (owner.hostname == osHostname()), so PID liveness is decidable.  The
\*     cross-host branch (outbox.ts:569 "held") only refuses and can never
\*     leave an ownerless directory, so it is omitted.
\*   - lockState: 0 = <lock> absent; 1 = <lock> exists but readOwner returns
\*     null (missing owner.json, only a truncated owner.json.tmp.*, or
\*     unparsable JSON - all three are "null" to readOwner); 2 = <lock> has a
\*     valid owner record.  ownerPid = 0 means no owner; otherwise the Procs
\*     member whose pid is in owner.json.  lockState = 0 always comes with
\*     ownerPid = 0.
\*   - crashed[p] is TRUE only after the nondeterministic Crash(p) action; a
\*     crashed process never executes another step.  pidAlive(ownerPid) is
\*     therefore ~crashed[ownerPid].
\*   - writeFileDurable (journal.ts:206-224) is modelled as: the lock goes
\*     1 -> 2 in one step (WriteOwner).  Its temp file never satisfies
\*     readOwner, so a crash at any point before the rename leaves lockState 1;
\*     the directory fsync after the rename cannot make an owner record
\*     disappear.  WriteOwner therefore atomically stands for the rename only.
\*   - recoverDestinationLock's rename (573) + rm (577) are folded into the
\*     state change 2 -> 0.  A crash between them leaves only
\*     <lock>.stale.<nonce> garbage, which no code path reads, so it cannot
\*     create a stuck "lock/" directory.
\*   - acquireDestinationLock's 2-attempt loop and the extra pre-check in
\*     withDestinationLock are both represented: Pre* is the pre-check
\*     (learnings-share.ts:1265) and Recover* is the EEXIST branch
\*     (outbox.ts:614).  Both map an ownerless directory to "done" without
\*     touching it.
\*   - The critical section (the fn argument, learnings-share.ts:1271) only
\*     touches outbox/pending, git and the network, never <lock>; it is
\*     abstracted as pc = "held".
\*   - ensureDir(paths.root) before the loop (outbox.ts:594-595) creates only
\*     the parent of <lock>, so it cannot create an ownerless <lock>; it is
\*     omitted together with its failure branch (lock-failed).
\*
\* pc: "idle" -> "mkdir" (pre-check saw a free/absent lock) -> "write"
\*     (mkdir succeeded, owner not yet visible) -> "held" -> "done".
\*     "recover" is the EEXIST branch.  "done" is also where Crash puts a
\*     process.
\*
\* Each source branch is a separate action (no action-level IF) so that the
\* conjunction structure of an action cannot absorb a following conjunct.

EXTENDS Naturals

CONSTANT N

Procs == 1..N

VARIABLES
    lockState,  \* 0 absent, 1 present without readable owner, 2 present + owner
    ownerPid,   \* 0 = none, else the Procs member recorded in owner.json
    crashed,    \* [p \in Procs |-> BOOLEAN]
    pc          \* [p \in Procs |-> stage]

vars == <<lockState, ownerPid, crashed, pc>>

\* pidAlive(owner.pid) for the single modelled host (outbox.ts:538-545).
OwnerAlive == IF ownerPid = 0 THEN FALSE ELSE ~crashed[ownerPid]
OwnerDead == IF ownerPid = 0 THEN FALSE ELSE crashed[ownerPid]

Init ==
    /\ lockState = 0
    /\ ownerPid = 0
    /\ crashed = [p \in Procs |-> FALSE]
    /\ pc = [p \in Procs |-> "idle"]

\* learnings-share.ts:1265 + outbox.ts:557-558 -- the pre-check finds no lock,
\* so withDestinationLock proceeds to acquire.
PreFree(p) ==
    /\ pc[p] = "idle"
    /\ lockState = 0
    /\ pc' = [pc EXCEPT ![p] = "mkdir"]
    /\ UNCHANGED <<lockState, ownerPid, crashed>>

\* learnings-share.ts:1265 + outbox.ts:571-578 -- the pre-check reclaims a
\* same-host lock whose pid is dead (rename to <lock>.stale.<nonce>, rm), then
\* proceeds to acquire.
PreStale(p) ==
    /\ pc[p] = "idle"
    /\ lockState = 2
    /\ OwnerDead
    /\ lockState' = 0
    /\ ownerPid' = 0
    /\ pc' = [pc EXCEPT ![p] = "mkdir"]
    /\ UNCHANGED crashed

\* learnings-share.ts:1266-1267 -- "unknown" (owner null, outbox.ts:566-567) or
\* "held" (live owner, outbox.ts:569-570): exit 2, lock untouched.
PreRefuse(p) ==
    /\ pc[p] = "idle"
    /\ (lockState = 1 \/ (lockState = 2 /\ OwnerAlive))
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lockState, ownerPid, crashed>>

\* outbox.ts:598 -- mkdirSync(paths.lock, { mode: 0o700 }).  Atomic: succeeds
\* only while <lock> is absent.  Success publishes an ownerless directory
\* before any owner write.
MkdirOk(p) ==
    /\ pc[p] = "mkdir"
    /\ lockState = 0
    /\ lockState' = 1
    /\ pc' = [pc EXCEPT ![p] = "write"]
    /\ UNCHANGED <<ownerPid, crashed>>

\* outbox.ts:610-613 -- mkdir threw EEXIST; the catch sends the process to the
\* recovery branch of the acquire loop.
MkdirBusy(p) ==
    /\ pc[p] = "mkdir"
    /\ lockState # 0
    /\ pc' = [pc EXCEPT ![p] = "recover"]
    /\ UNCHANGED <<lockState, ownerPid, crashed>>

\* outbox.ts:599-604 with journal.ts:218 -- only the final rename of
\* owner.json makes the owner readable, so this is the step that closes the
\* crash window opened by MkdirOk.
WriteOwner(p) ==
    /\ pc[p] = "write"
    /\ lockState = 1
    /\ lockState' = 2
    /\ ownerPid' = p
    /\ pc' = [pc EXCEPT ![p] = "held"]
    /\ UNCHANGED crashed

\* outbox.ts:566-567, 614-616 -- owner null -> "unknown" -> unknown-owner.
RecoverUnknown(p) ==
    /\ pc[p] = "recover"
    /\ lockState = 1
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lockState, ownerPid, crashed>>

\* outbox.ts:557-558, 614-616 -- the lock vanished between EEXIST and the
\* recovery call: "free" is not "recovered", so acquire returns held.
RecoverFree(p) ==
    /\ pc[p] = "recover"
    /\ lockState = 0
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lockState, ownerPid, crashed>>

\* outbox.ts:569-570, 616 -- live same-host owner: held.
RecoverHeld(p) ==
    /\ pc[p] = "recover"
    /\ lockState = 2
    /\ OwnerAlive
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lockState, ownerPid, crashed>>

\* outbox.ts:571-578 -- "recovered": rename to <lock>.stale.<nonce> and rm it,
\* then the acquire loop retries mkdir.
RecoverStale(p) ==
    /\ pc[p] = "recover"
    /\ lockState = 2
    /\ OwnerDead
    /\ lockState' = 0
    /\ ownerPid' = 0
    /\ pc' = [pc EXCEPT ![p] = "mkdir"]
    /\ UNCHANGED crashed

\* outbox.ts:621-634 -- readOwner, nonce match (the holder's own nonce), then
\* rm -rf <lock>.  Two syscalls, but an alive holder's record cannot change
\* between them (recovery only acts on a dead pid), so the pair is one step.
Release(p) ==
    /\ pc[p] = "held"
    /\ lockState = 2
    /\ ownerPid = p
    /\ lockState' = 0
    /\ ownerPid' = 0
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED crashed

\* Crash point.  The process dies between two steps: SIGKILL, Ctrl-C, a
\* supervisor timeout, or power loss.  It runs no later step.  Crash at
\* pc = "write" is exactly "died after mkdir (outbox.ts:598) and before the
\* owner rename (journal.ts:218)".
Crash(p) ==
    /\ pc[p] \in {"idle", "mkdir", "write", "recover", "held"}
    /\ ~crashed[p]
    /\ crashed' = [crashed EXCEPT ![p] = TRUE]
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<lockState, ownerPid>>

\* Terminal stutter; not an implementation step.  Keeps TLC from reporting a
\* deadlock when every process has finished.
Done ==
    /\ \A p \in Procs : pc[p] = "done"
    /\ UNCHANGED vars

Next ==
    \/ \E p \in Procs : PreFree(p)
    \/ \E p \in Procs : PreStale(p)
    \/ \E p \in Procs : PreRefuse(p)
    \/ \E p \in Procs : MkdirOk(p)
    \/ \E p \in Procs : MkdirBusy(p)
    \/ \E p \in Procs : WriteOwner(p)
    \/ \E p \in Procs : RecoverUnknown(p)
    \/ \E p \in Procs : RecoverFree(p)
    \/ \E p \in Procs : RecoverHeld(p)
    \/ \E p \in Procs : RecoverStale(p)
    \/ \E p \in Procs : Release(p)
    \/ \E p \in Procs : Crash(p)
    \/ Done

\* Contract: an ownerless <lock>/ directory (readOwner = null, i.e. the state
\* that acquireDestinationLock reports as "unknown-owner" and never removes)
\* may exist only while the process that created it is still alive and is
\* about to publish owner.json.  "write" is the only stage whose owner is the
\* creator of the current ownerless directory: MkdirOk sets lockState = 1 and
\* pc = "write" together, and nothing turns lockState back into 1.
NoOrphanLock ==
    (lockState = 1) =>
        (\E p \in Procs : pc[p] = "write" /\ ~crashed[p])

============================================================================
