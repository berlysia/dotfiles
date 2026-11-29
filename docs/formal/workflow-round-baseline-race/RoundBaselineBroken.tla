--------------------------- MODULE RoundBaselineBroken ---------------------------
\* Broken variant of RoundBaseline.tla.
\*
\* Difference, and the only difference: the baseline row is timestamped with
\* the *append* time (`clock + 1`) instead of `deps.now` sampled at CLI entry
\* (workflow.ts:2177).  That is what
\*     appendRoundBaseline(wfDir, nextRound, docName, new Date())
\* would do, and it is the premise the current code's safety rests on: with a
\* timestamp taken at append time, a second `round` invocation that read the
\* same old document can land its baseline row after the first round's reviewer
\* run, and `readRoundBaselineTime`'s "latest" (workflow.ts:1009) then starts
\* the evidence window after that run, so `stamp` (workflow.ts:1242) no longer
\* counts it.
\*
\* Everything else (document read, guards, doc write, O_APPEND baseline row,
\* reviewer hook row, invariant) is identical to RoundBaseline.tla, which
\* documents the abstraction and the path:line of every action.
\*
\* pc values: "start" -> "read" -> "decided" -> "wrote" -> "done"; a refused
\* invocation goes "read" -> "done" (workflow.ts:872-876).

EXTENDS Naturals, Sequences

\* Fixed shape, identical to RoundBaseline.tla.
Procs == {"A", "B"}
MaxClock == 14
Rounds == {1, 2, 3}

Times == 0..MaxClock

Stamped == {1}

VARIABLES
    docRound,
    clock,
    startTime,
    pc,
    snap,
    nextRound,
    launched,
    baseline,
    ledger,
    recPc

vars == <<docRound, clock, startTime, pc, snap, nextRound, launched, baseline,
          ledger, recPc>>

Init ==
    /\ docRound = 1
    /\ clock = 0
    /\ startTime = [p \in Procs |-> 0]
    /\ pc = [p \in Procs |-> "start"]
    /\ snap = [p \in Procs |-> 0]
    /\ nextRound = [p \in Procs |-> 0]
    /\ launched = {}
    /\ baseline = <<>>
    /\ ledger = <<>>
    /\ recPc = "wait"

\* workflow.ts:2177 - still sampled here, but the baseline row below no longer
\* uses it; kept so the difference is exactly the row's timestamp.
StartInvocation(p) ==
    /\ pc[p] = "start"
    /\ clock < MaxClock
    /\ startTime' = [startTime EXCEPT ![p] = clock + 1]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, pc, snap, nextRound, launched, baseline, ledger, recPc>>

\* workflow.ts:863-870 - read the document and count its round headings.
ReadDoc(p) ==
    /\ pc[p] = "start"
    /\ startTime[p] > 0        \* deps.now (2177) is sampled before the read (868)
    /\ clock < MaxClock
    /\ snap' = [snap EXCEPT ![p] = docRound]
    /\ nextRound' = [nextRound EXCEPT ![p] = docRound + 1]
    /\ pc' = [pc EXCEPT ![p] = "read"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, launched, baseline, ledger, recPc>>

\* workflow.ts:872-892 - stamped-round / --extend guards.
DecideRound(p) ==
    /\ pc[p] = "read"
    /\ clock < MaxClock
    /\ pc' = [pc EXCEPT ![p] = IF snap[p] \in Stamped THEN "decided" ELSE "done"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, snap, nextRound, launched, baseline,
                   ledger, recPc>>

\* workflow.ts:943 - writeFileSync(docPath, newContent) from the 868 snapshot.
WriteDoc(p) ==
    /\ pc[p] = "decided"
    /\ clock < MaxClock
    /\ docRound' = nextRound[p]
    /\ launched' = launched \cup {nextRound[p]}
    /\ pc' = [pc EXCEPT ![p] = "wrote"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<startTime, snap, nextRound, baseline, ledger, recPc>>

\* workflow.ts:790-814 (called at 944) - O_APPEND row, BROKEN: append-time stamp.
AppendBaselineRow(p) ==
    /\ pc[p] = "wrote"
    /\ clock < MaxClock
    /\ baseline' = Append(baseline, <<nextRound[p], clock + 1>>)
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, snap, nextRound, launched, ledger, recPc>>

\* reviewer-run-recorder.ts:112-115, 142-165 - PostToolUse(Agent) row.
RecordReviewerRun ==
    /\ recPc = "wait"
    /\ clock < MaxClock
    /\ \E r \in launched : ledger' = Append(ledger, <<r, clock + 1>>)
    /\ recPc' = "done"
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, pc, snap, nextRound, launched, baseline>>

Terminal ==
    /\ ((\A p \in Procs : pc[p] = "done") \/ clock = MaxClock)
    /\ UNCHANGED vars

Next ==
    \/ \E p \in Procs : StartInvocation(p)
    \/ \E p \in Procs : ReadDoc(p)
    \/ \E p \in Procs : DecideRound(p)
    \/ \E p \in Procs : WriteDoc(p)
    \/ \E p \in Procs : AppendBaselineRow(p)
    \/ RecordReviewerRun
    \/ Terminal

\* Same property as RoundBaseline.tla: the window [Latest(r), inf) that
\* readRoundBaselineTime (workflow.ts:1009) yields for round r must still hold
\* every reviewer row recorded for r at or after r's first creation.
BaselineTimesFor(r) ==
    { t \in Times :
        \E i \in 1..Len(baseline) : baseline[i][1] = r /\ baseline[i][2] = t }

MinOf(S) == IF S = {} THEN 0 ELSE CHOOSE m \in S : \A x \in S : m <= x
MaxOf(S) == IF S = {} THEN 0 ELSE CHOOSE m \in S : \A x \in S : m >= x

WindowCoversRuns(r) ==
    LET S == BaselineTimesFor(r) IN
    IF S = {} THEN TRUE
    ELSE \A i \in 1..Len(ledger) :
            (ledger[i][1] = r /\ ledger[i][2] >= MinOf(S))
                => (ledger[i][2] >= MaxOf(S))

RoundWindowCoversRuns == \A r \in Rounds : WindowCoversRuns(r)

=============================================================================
