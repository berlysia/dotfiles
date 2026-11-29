---- MODULE TranslationeseSeen ----
\* The CURRENT implementation, no lock.
\*
\* Modelled code:
\*   home/dot_claude/hooks/lib/translationese-scan/seen.ts  (recordSeen)
\*   home/dot_local/share/japanese-check/state.ts           (atomicJson)
\*   home/dot_claude/hooks/implementations/translationese-scan.ts:383 (the call)
\*
\* Each process is one PostToolUse hook invocation for the SAME session id
\* (the state file path is sessions/<digest(session)>/translationese-seen.json,
\* seen.ts:63-69 and state.ts:175-177, so two different sessions never touch
\* the same file and are not modelled).  Each process has one newly found word
\* for one file key.  Two processes use different keys and different words, so
\* the only property at stake is that no already recorded word is lost.
\*
\* Every step that is a separate syscall is a separate action:
\*   ReadSeen  = open + read of the JSON file          seen.ts:115-151,189
\*   Decide    = pure computation of the next map      seen.ts:192-207
\*   WriteTemp = writeFileSync(<path>.<uuid>.tmp)      state.ts:161-162
\*   Rename    = renameSync(temp, path)                state.ts:164
\* The writeFileSync of the temporary file is a plain write (a new file is
\* created with O_EXCL, so nobody else reads it); the visibility change to the
\* shared path is the single rename, which is why only Rename touches `seen`.
\* The JSON text is abstracted to a function Key -> SUBSET Word.
EXTENDS Naturals

CONSTANT N
\* N = 2 in the .cfg.  keyOf/wordOf assume at most two processes.

Procs == 1..N
Key == {"kA", "kB"}
Word == {"wA", "wB"}

keyOf(p) == IF p = 1 THEN "kA" ELSE "kB"
wordOf(p) == IF p = 1 THEN "wA" ELSE "wB"

VARIABLES
  seen,          \* the parsed content of translationese-seen.json
  snap,          \* per process: what readSeen returned (seen.ts:189,192)
  tmp,           \* per process: the temporary file just written (state.ts:162)
  pc,            \* per process program counter
  everRecorded,  \* history: pairs that some Rename has made visible
  reported       \* per process: the words this hook told the model

vars == <<seen, snap, tmp, pc, everRecorded, reported>>

EmptyMap == [k \in Key |-> {}]

Init ==
  /\ seen = EmptyMap
  /\ snap = [p \in Procs |-> EmptyMap]
  /\ tmp = [p \in Procs |-> EmptyMap]
  /\ pc = [p \in Procs |-> "init"]
  /\ everRecorded = {}
  /\ reported = [p \in Procs |-> {}]

\* seen.ts:115-151 called from seen.ts:189.  One open+read: the whole map is
\* read at once, so this is one atomic read for the model.
ReadSeen(p) ==
  /\ pc[p] = "init"
  /\ snap' = [snap EXCEPT ![p] = seen]
  /\ pc' = [pc EXCEPT ![p] = "decide"]
  /\ UNCHANGED <<seen, tmp, everRecorded, reported>>

Known(p) == wordOf(p) \in snap[p][keyOf(p)]

\* seen.ts:192-208.  `previous` is the snapshot from ReadSeen, never re-read;
\* the words that are not known are the ones this hook reports.
Decide(p) ==
  /\ pc[p] = "decide"
  /\ pc' = [pc EXCEPT ![p] = IF Known(p) THEN "done" ELSE "temp"]
  /\ reported' = [reported EXCEPT
                    ![p] = IF Known(p) THEN {} ELSE {<<keyOf(p), wordOf(p)>>}]
  /\ UNCHANGED <<seen, snap, tmp, everRecorded>>

\* state.ts:160-162: mkdirSync + writeFileSync(temp, JSON.stringify(next)).
\* `next` is a copy of the stale `previous` plus this process's own word
\* (seen.ts:193,198-206), not a copy of the current file.
WriteTemp(p) ==
  /\ pc[p] = "temp"
  /\ tmp' = [tmp EXCEPT
               ![p] = [k \in Key |->
                         IF k = keyOf(p)
                         THEN snap[p][k] \cup {wordOf(p)}
                         ELSE snap[p][k]]]
  /\ pc' = [pc EXCEPT ![p] = "rename"]
  /\ UNCHANGED <<seen, snap, everRecorded, reported>>

\* state.ts:164: renameSync(temp, path).  This is the only step that changes
\* the shared file, and it replaces it wholesale with what was computed from
\* the snapshot read earlier.
Rename(p) ==
  /\ pc[p] = "rename"
  /\ seen' = tmp[p]
  /\ everRecorded' = everRecorded \cup {<<keyOf(p), wordOf(p)>>}
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<snap, tmp, reported>>

\* Terminal stutter so TLC does not report a deadlock at the end.
Done ==
  /\ \A p \in Procs : pc[p] = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Procs : ReadSeen(p)
  \/ \E p \in Procs : Decide(p)
  \/ \E p \in Procs : WriteTemp(p)
  \/ \E p \in Procs : Rename(p)
  \/ Done

\* A word that was ever made visible by a rename is still in the file.
\* This is the contract of seen.ts: "already reported" stays reported for the
\* session, so translationese-scan.ts:397 keeps filtering it out.
NoLostRecord ==
  \A pair \in everRecorded : pair[2] \in seen[pair[1]]

====
