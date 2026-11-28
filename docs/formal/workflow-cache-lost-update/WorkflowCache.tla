---------------------------- MODULE WorkflowCache ----------------------------
\* TLA+ model of the per-document review cache.
\*
\* Implementation:
\*   home/dot_claude/hooks/lib/workflow-review-core.ts
\*     writeDocCache()  lines 835-845
\*     readDocCache()   lines 822-828
\*     readCacheFile()  lines 795-814
\*   home/dot_claude/hooks/implementations/plan-review-automation.ts
\*     readDocCache at line 85, writeDocCache at line 148
\*   home/dot_claude/hooks/implementations/workflow-bash-sync.ts
\*     readDocCache at line 218, writeDocCache at line 255
\*
\* Shared object: <workflowDir>/plan-review.cache.json
\*   name: home/dot_claude/hooks/lib/workflow-paths.ts:9 ("plan-review.cache.json")
\*   path: home/dot_claude/hooks/lib/workflow-paths.ts:151
\*   content: one JSON object { [docName]: CacheState } shared by every
\*   workflow document in that directory (spec K1).
\*
\* Two concurrent hook processes, one per document (plan-1.md, plan-2.md), in
\* the same workflow dir. Each does read-modify-write of the whole JSON object.
\* There is no lock anywhere on this path: grep for withStoreLock/flock in
\* hooks/lib/workflow-review-core.ts finds none, and writeDocCache writes the
\* file directly.
\*
\* Modelling choices:
\*  - cache is the set of docNames present in the JSON object; the CacheState
\*    payload is abstracted away because the property is about entry presence.
\*  - fs.writeFileSync (core:844) is modelled as ONE atomic replace of the
\*    file. In fact it is truncate+write, so a concurrent reader can also see a
\*    truncated file (different, additional hazard); that window is not
\*    modelled here and can only add violations.
\*  - mkdirSync (core:841) is a state-free syscall but is kept as its own pc
\*    step so it can interleave like the real one.
\*  - The canSkip early return (plan-review-automation.ts:86-111) is modelled
\*    as "own entry already present -> no write". The summary-reminder branch
\*    (plan-review-automation.ts:95) is a second call of the SAME
\*    read-modify-write and is therefore not modelled separately.
EXTENDS Naturals

CONSTANT N

Procs == 1..N
Docs == {"plan-1.md", "plan-2.md"}
DocName(p) == IF p = 1 THEN "plan-1.md" ELSE "plan-2.md"

VARIABLES pc, outer, snapshot, cache, committed

vars == <<pc, outer, snapshot, cache, committed>>

Init ==
    /\ pc = [p \in Procs |-> "start"]
    /\ outer = [p \in Procs |-> "unread"]
    /\ snapshot = [p \in Procs |-> {}]
    /\ cache = {}
    /\ committed = [p \in Procs |-> FALSE]

\* plan-review-automation.ts:85 -- const cache = readDocCache(planDir, docName)
\* (readDocCache -> readCacheFile -> readFileSync, core:795-814/822-828)
ReadOuter(p) ==
    /\ pc[p] = "start"
    /\ outer' = [outer EXCEPT ![p] = IF DocName(p) \in cache THEN "hit" ELSE "miss"]
    /\ pc' = [pc EXCEPT ![p] = "afterOuter"]
    /\ UNCHANGED <<snapshot, cache, committed>>

\* plan-review-automation.ts:86-111 -- if (canSkip(cache, planHash, marker)) return
\* No write happens when this process's own entry is already there.
SkipCached(p) ==
    /\ pc[p] = "afterOuter"
    /\ outer[p] = "hit"
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<outer, snapshot, cache, committed>>

\* workflow-review-core.ts:841 -- mkdirSync(dirname(path), {recursive: true})
MkdirCacheDir(p) ==
    /\ pc[p] = "afterOuter"
    /\ outer[p] = "miss"
    /\ pc' = [pc EXCEPT ![p] = "dirReady"]
    /\ UNCHANGED <<outer, snapshot, cache, committed>>

\* workflow-review-core.ts:842 -- const map = readCacheFile(path)
\* (readCacheFile -> readFileSync at core:800: the file's whole map is copied)
ReadMap(p) ==
    /\ pc[p] = "dirReady"
    /\ snapshot' = [snapshot EXCEPT ![p] = cache]
    /\ pc' = [pc EXCEPT ![p] = "ready"]
    /\ UNCHANGED <<outer, cache, committed>>

\* Between ReadMap and WriteCache the real code builds the recommendation
\* string (plan-review-automation.ts:132-142), which is a long, syscall-free
\* window; in the model that window is just "other processes may take steps
\* now".
\*
\* workflow-review-core.ts:843-844
\*   map[docName] = state;
\*   writeFileSync(path, JSON.stringify(map, null, 2), "utf-8");
\* The stale snapshot replaces the whole file: everything another process
\* wrote after the snapshot is dropped.
WriteCache(p) ==
    /\ pc[p] = "ready"
    /\ cache' = snapshot[p] \cup {DocName(p)}
    /\ committed' = [committed EXCEPT ![p] = TRUE]
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<outer, snapshot>>

Done ==
    /\ \A p \in Procs : pc[p] = "done"
    /\ UNCHANGED vars

Next ==
    \/ \E p \in Procs : ReadOuter(p)
    \/ \E p \in Procs : SkipCached(p)
    \/ \E p \in Procs : MkdirCacheDir(p)
    \/ \E p \in Procs : ReadMap(p)
    \/ \E p \in Procs : WriteCache(p)
    \/ Done

\* Contract: an entry this process has already committed must still be in the
\* shared map afterwards. A document's own rewrite keeps its own entry, so any
\* state that breaks this was caused by another document's write.
SiblingPreserved ==
    \A p \in Procs : committed[p] => DocName(p) \in cache

=============================================================================
