-------------------------- MODULE ReviewCheckpoint --------------------------
(**
 * Current implementation of `delegation review`.
 *
 * cmdReview captures `now` at process start (cli.ts:1094), lapses stale
 * pendings, reads the ledger (cli.ts:940), builds the review text from
 * `foldedAsOf(folded, now)` (review.ts:183) and prints it, and only then
 * appends the `review` row (cli.ts:949).  `reviewDue` treats every delegation
 * row positioned before the last `review` row as already reviewed
 * (store.ts:516-531).
 *
 * A delegation row that another session appends before A's review row but
 * after A captured `now` is therefore on the "reviewed" side without ever
 * being displayed, whether it was appended before A's read (dropped by the
 * `at <= now` cut in foldedAsOf) or after it (not in the read at all).
 *
 * Actor A = `delegation review` (cli.ts:931-951).
 * Actor B = one other session appending one delegation row through
 *           appendLedger (store.ts:288-307), called from cli.ts:591,631,638,
 *           723,738,754,765.
 *
 * Rows are records: delegation rows have kind="deleg", id and at; review rows
 * have kind="review" and at.  `clock` is a logical clock; each process reads
 * it once at its own start, exactly as nowFromEnv does at cli.ts:1094.
 *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANT MaxDelegations

A == "A"
B == "B"
Procs == {A, B}

DelegIds == 1..MaxDelegations

VARIABLES ledger, snapshot, nowA, nowB, nextId, clock, pc

vars == <<ledger, snapshot, nowA, nowB, nextId, clock, pc>>

MaxOf(S) == CHOOSE n \in S : \A m \in S : n >= m

LastReviewIndex ==
  LET R == { i \in DOMAIN ledger : ledger[i].kind = "review" }
  IN IF R = {} THEN 0 ELSE MaxOf(R)

(**
 * The ids the ledger shows as delegation rows in foldedAsOf(folded, now):
 * only rows whose `at` is not later than `now` survive the cut.
 *)
DisplayedIds(now) ==
  LET shown == { j \in DOMAIN ledger :
                   ledger[j].kind = "deleg" /\ ledger[j].at <= now }
  IN { ledger[i].id : i \in shown }

DelegBeforeReview ==
  LET r == LastReviewIndex IN
  IF r <= 1 THEN {} ELSE { j \in 1..(r - 1) : ledger[j].kind = "deleg" }

(**
 * Safety: a review row may not sit after a delegation row that this review
 * did not display.  Equivalently, every delegation row before the last review
 * row is in that review's displayed snapshot.
 *)
ReviewCheckpointSound ==
  \A j \in DelegBeforeReview : ledger[j].id \in snapshot

TypeOK ==
  /\ Len(ledger) <= MaxDelegations + 1
  /\ snapshot \in SUBSET DelegIds
  /\ nowA \in Nat
  /\ nowB \in Nat
  /\ nextId \in 2..(MaxDelegations + 1)
  /\ clock \in Nat
  /\ pc \in [Procs -> {"idle", "started", "read", "displayed", "done"}]

Init ==
  /\ ledger = <<[kind |-> "deleg", id |-> 1, at |-> 0]>>   \* already recorded
  /\ snapshot = {}
  /\ nowA = 0
  /\ nowB = 0
  /\ nextId = 2
  /\ clock = 0
  /\ pc = [p \in Procs |-> "idle"]

\* cli.ts:1094 nowFromEnv -- A's process start.
AStart ==
  /\ pc[A] = "idle"
  /\ nowA' = clock
  /\ clock' = clock + 1
  /\ pc' = [pc EXCEPT ![A] = "started"]
  /\ UNCHANGED <<ledger, snapshot, nowB, nextId>>

\* cli.ts:940 readLedger(store) + cli.ts:941-947 buildReview, which cuts the
\* read at `now` (review.ts:183 foldedAsOf).  Read + build are one step here
\* because neither writes; the two hazards are "B appends after A's read"
\* (then the row never enters the snapshot) and "B appends before A's read but
\* with at > nowA" (then foldedAsOf drops it).
ARead ==
  /\ pc[A] = "started"
  /\ snapshot' = DisplayedIds(nowA)
  /\ clock' = clock + 1
  /\ pc' = [pc EXCEPT ![A] = "read"]
  /\ UNCHANGED <<ledger, nowA, nowB, nextId>>

\* cli.ts:948 io.stdout.write -- the review text leaves the process.
ADisplay ==
  /\ pc[A] = "read"
  /\ clock' = clock + 1
  /\ pc' = [pc EXCEPT ![A] = "displayed"]
  /\ UNCHANGED <<ledger, snapshot, nowA, nowB, nextId>>

\* cli.ts:949 appendLedger(store, { v:1, type:"review", at: now })
\* (store.ts:288-307, one O_APPEND write).
AAppendReview ==
  /\ pc[A] = "displayed"
  /\ ledger' = Append(ledger, [kind |-> "review", at |-> clock])
  /\ clock' = clock + 1
  /\ pc' = [pc EXCEPT ![A] = "done"]
  /\ UNCHANGED <<snapshot, nowA, nowB, nextId>>

\* cli.ts:1094 nowFromEnv -- B's process start.
BStart ==
  /\ pc[B] = "idle"
  /\ nowB' = clock
  /\ clock' = clock + 1
  /\ pc' = [pc EXCEPT ![B] = "started"]
  /\ UNCHANGED <<ledger, snapshot, nowA, nextId>>

\* cli.ts:591 / 631 / 638 / 723 / 738 / 754 / 765 -> store.ts:288-307
\* appendLedger.  One O_APPEND write, atomic against other appends, but a
\* separate syscall from A's read and not under any ledger-wide lock.
BAppend ==
  /\ pc[B] = "started"
  /\ nextId <= MaxDelegations
  /\ ledger' = Append(ledger,
       [kind |-> "deleg", id |-> nextId, at |-> nowB])
  /\ nextId' = nextId + 1
  /\ clock' = clock + 1
  /\ pc' = [pc EXCEPT ![B] = "done"]
  /\ UNCHANGED <<snapshot, nowA, nowB>>

Done ==
  /\ (\A p \in Procs : pc[p] = "done")
  /\ UNCHANGED vars

Next == \/ AStart
        \/ ARead
        \/ ADisplay
        \/ AAppendReview
        \/ BStart
        \/ BAppend
        \/ Done

=============================================================================
