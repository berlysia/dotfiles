------------------------------ MODULE RoundBaseline ------------------------------
\* Model of the ".round-baseline" / reviewer-ledger evidence window used by
\* `workflow-cli round` and `workflow-cli stamp`.
\*
\* Implementations modelled (all paths are inside the dotfiles repo):
\*   home/dot_claude/hooks/cli/workflow.ts                  (cmdRound, cmdStamp,
\*                                                          appendRoundBaseline,
\*                                                          readRoundBaselineTime)
\*   home/dot_claude/hooks/implementations/reviewer-run-recorder.ts
\*                                                         (PostToolUse(Agent)
\*                                                          ledger append)
\*
\* The claim checked: for a round r that exists in the document, the window
\* `stamp` derives from .round-baseline ("latest time recorded for round r",
\* workflow.ts:1009) still contains every reviewer run that was recorded for r
\* after r was first created, i.e. no run that belongs to r is silently dropped
\* by choosing the latest baseline row instead of the earliest one.
\*
\* The model's decisive fact is the *time source*: the baseline timestamp is
\* `deps.now`, sampled once at CLI entry (workflow.ts:2177) before the document
\* is read (workflow.ts:868).  The reviewer row's timestamp is taken after the
\* Agent call returns (reviewer-run-recorder.ts:114).  The model therefore
\* samples `startTime[p]` in its own action and never lets a process use a
\* later clock reading as its baseline row.
\*
\* Abstractions / scope (also listed in ledger.md):
\*  - ONE document, ONE workflow dir.  The same doc name must be reached from
\*    both invocations (same session dir, or a shared dir via DOCUMENT_WORKFLOW_DIR
\*    / --wf-dir, workflow.ts:474-509).
\*  - `fs.writeFileSync(docPath, newContent)` (workflow.ts:943) is one atomic
\*    replace.  It is really truncate+write; a reader observing the truncated
\*    file is a different hazard and is out of scope here.
\*  - Both invocations run with `--extend --reason` (workflow.ts:888-892) and
\*    the previous pass stamp no longer matches the edited doc (workflow.ts:878-882),
\*    so both pass the pre-write refusals.  Refusal at workflow.ts:872 is modelled
\*    (only round 1 is stamped at Init).
\*  - `stamp` never writes the document in this model; only its two reads
\*    (workflow.ts:1238 baseline, 1242 ledger) are represented, by checking the
\*    invariant at every state, i.e. at every point stamp could read.
\*  - Round 1's history (its own baseline row, stamp, triage) is not modelled:
\*    the model starts at "the document has one Reviewer Outputs section and
\*    both invocations are the second round".
\*
\* State is deliberately tiny: 2 round invocations, 1 reviewer recorder, 1 doc,
\* times 0..MaxClock as an abstract stand-in for ISO-8601 strings (the code
\* compares them with <, > and >=, and fixed-width ISO strings order like
\* integers).
\*
\* pc values: "start" (process entered) -> "read" (doc read) ->
\*            "decided" (guards passed) -> "wrote" (doc replaced) -> "done"
\*            (baseline appended).  A refused invocation goes "read" -> "done"
\*            without writing, mirroring workflow.ts:872-876.

EXTENDS Naturals, Sequences

\* Fixed shape, small on purpose, defined here so the .cfg needs no constant
\* assignment: Procs = the two concurrent round invocations, Rounds = the rounds
\* the property ranges over, MaxClock = the clock bound.
Procs == {"A", "B"}
MaxClock == 14
Rounds == {1, 2, 3}

Times == 0..MaxClock

\* hasRoundStamp(content, r) (workflow.ts:584-589) for the modelled document:
\* round 1 carries its pass stamp at Init, round 2 does not yet.
Stamped == {1}

VARIABLES
    docRound,   \* countReviewerOutputsRounds(doc) (document-hash.ts:160, workflow.ts:870)
    clock,      \* abstract monotonic clock; every action is one event
    startTime,  \* [p |-> deps.now, sampled at workflow.ts:2177]
    pc,         \* [p |-> stage]
    snap,       \* [p |-> docRound read at workflow.ts:868-870]
    nextRound,  \* [p |-> snap[p] + 1, workflow.ts:871]
    launched,   \* rounds whose `round` wrote the doc (so printed reviewer metadata)
    baseline,   \* .round-baseline rows <<round, time>> (workflow.ts:807)
    ledger,     \* reviewer-runs.log rows <<round, time>> (reviewer-run-recorder.ts:159)
    recPc       \* "wait" | "done" for the single reviewer hook run

vars == <<docRound, clock, startTime, pc, snap, nextRound, launched, baseline,
          ledger, recPc>>

-------------------------------------------------------------------------------
\* Initial state: one document with the round 1 section, its pass stamp, and no
\* round-2 baseline row yet.  Nothing has been read or written.
-------------------------------------------------------------------------------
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

-------------------------------------------------------------------------------
\* workflow.ts:2177 - the CLI entry samples `new Date()` once, before any file
\* is touched.  This is the action that makes the safe ordering observable.
-------------------------------------------------------------------------------
StartInvocation(p) ==
    /\ pc[p] = "start"
    /\ clock < MaxClock
    /\ startTime' = [startTime EXCEPT ![p] = clock + 1]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, pc, snap, nextRound, launched, baseline, ledger, recPc>>

-------------------------------------------------------------------------------
\* workflow.ts:863-870 - existsSync, lstat, readFileSync(docPath) and
\* countReviewerOutputsRounds(oldContent), then nextRound = currentRound + 1
\* (workflow.ts:871).  One read syscall.
-------------------------------------------------------------------------------
ReadDoc(p) ==
    /\ pc[p] = "start"
    /\ startTime[p] > 0        \* deps.now (2177) is sampled before the read (868)
    /\ clock < MaxClock
    /\ snap' = [snap EXCEPT ![p] = docRound]
    /\ nextRound' = [nextRound EXCEPT ![p] = docRound + 1]
    /\ pc' = [pc EXCEPT ![p] = "read"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, launched, baseline, ledger, recPc>>

-------------------------------------------------------------------------------
\* workflow.ts:872-892 - the guards that run on the snapshot, no syscall:
\* `currentRound > 0 && !hasRoundStamp(oldContent, currentRound)` refuses, and
\* `currentRound > 0 && flags["extend"] !== "true"` is satisfied because both
\* invocations pass --extend.  A refused round exits without touching the doc.
-------------------------------------------------------------------------------
DecideRound(p) ==
    /\ pc[p] = "read"
    /\ clock < MaxClock
    /\ pc' = [pc EXCEPT ![p] = IF snap[p] \in Stamped THEN "decided" ELSE "done"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, snap, nextRound, launched, baseline,
                   ledger, recPc>>

-------------------------------------------------------------------------------
\* workflow.ts:943 - writeFileSync(docPath, newContent), where newContent was
\* built from the content read at 868.  The write replaces the whole file, so
\* the document keeps exactly the snapshot's rounds plus the new heading; any
\* heading or reviewer output added after the snapshot is lost.  Treated as one
\* atomic replace (see module header).
-------------------------------------------------------------------------------
WriteDoc(p) ==
    /\ pc[p] = "decided"
    /\ clock < MaxClock
    /\ docRound' = nextRound[p]
    /\ launched' = launched \cup {nextRound[p]}
    /\ pc' = [pc EXCEPT ![p] = "wrote"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<startTime, snap, nextRound, baseline, ledger, recPc>>

-------------------------------------------------------------------------------
\* workflow.ts:790-814 (called at 944) - appendRoundBaseline: one write on an
\* O_APPEND descriptor, `<round>\t<now.toISOString()>\t<doc>\n`.
\* The row carries deps.now, sampled at StartInvocation, NOT the append time.
-------------------------------------------------------------------------------
AppendBaselineRow(p) ==
    /\ pc[p] = "wrote"
    /\ clock < MaxClock
    /\ baseline' = Append(baseline, <<nextRound[p], startTime[p]>>)
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, snap, nextRound, launched, ledger, recPc>>

-------------------------------------------------------------------------------
\* reviewer-run-recorder.ts:112-115 and 142-165 - the PostToolUse(Agent) hook
\* appends one line per reviewer run, `<session>\t<slug>\t<ISO>\t<doc>\t<round>`.
\* It runs after the Agent call returned and can only name a round that some
\* `round` invocation printed (workflow.ts:969), so it needs `launched`.
-------------------------------------------------------------------------------
RecordReviewerRun ==
    /\ recPc = "wait"
    /\ clock < MaxClock
    /\ \E r \in launched : ledger' = Append(ledger, <<r, clock + 1>>)
    /\ recPc' = "done"
    /\ clock' = clock + 1
    /\ UNCHANGED <<docRound, startTime, pc, snap, nextRound, launched, baseline>>

-------------------------------------------------------------------------------
\* Terminal stutter, so a run that ends with the reviewer hook unused (a
\* refused round alone) creates no deadlock report.  The second disjunct also
\* freezes the model at the clock bound, where no progress action is enabled.
-------------------------------------------------------------------------------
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

-------------------------------------------------------------------------------
\* The property.
\*
\* readRoundBaselineTime(wfDir, r, doc) (workflow.ts:985-1014) keeps the LATEST
\* `at` for round r (`at > latest` at 1009); readLedgerSlugsAtOrAfter
\* (workflow.ts:1029-1059) counts only rows with `at >= baselineIso` for the
\* same doc and round.  So the window is [Latest(r), inf) and the claim is that
\* every row recorded for r at or after the round's first creation is still in
\* it: with more than one baseline row for r, Latest(r) must not pass any run.
\*
\* `MinOf`/`MaxOf` are total so the invariant is defined in every state.
-------------------------------------------------------------------------------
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
