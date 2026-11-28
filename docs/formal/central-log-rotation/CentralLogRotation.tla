------------------------ MODULE CentralLogRotation ------------------------
\* Model of the CURRENT implementation:
\*   home/dot_claude/hooks/lib/centralized-logging.ts
\*
\* One JSONL log file per category. A "line" is an opaque model value; the
\* content of a line does not matter, only whether a line still exists in the
\* current file, in a retained backup, or was removed by the intended
\* retention cleanup.
\*
\* Two processes (Procs = 1..N) each call writeLog twice, which is the normal
\* shape of two hook processes logging several events. Every filesystem
\* syscall the code performs is its own action, so another process can run
\* between any two of them:
\*   appendFileSync        -> Append          (line 74)
\*   existsSync            -> CheckExists     (line 85)
\*   readFileSync          -> Read            (line 87)
\*   (pure computation)    -> Decide          (lines 88-117, 119)
\*   renameSync            -> Rename          (line 126)
\*   readdirSync + stat    -> Scan            (lines 140-147)
\*   unlinkSync            -> Unlink          (lines 150-156)
\*
\* Rotation trigger. The real code rotates when the first line is older than
\* rotateIntervalDays (lines 93-112) or when there are more than maxLines
\* lines (lines 115-117). This model instantiates the time-based trigger:
\* `stale` is TRUE for the file that exists at the start and FALSE for every
\* file created after a rotation (its first line is fresh). MaxLines=4 is
\* above the largest number of lines this run can accumulate after a
\* rotation (2 processes x 2 appends), so the count branch never fires on a
\* fresh file; it cannot create a rotation that the real 1000-line threshold
\* would not. The line-count trigger has the same read-then-rename shape.
\*
\* Names = 1..NameCount stands for the second-resolution backup suffix
\* `${logFile}.${new Date().toISOString().replace(/[:.]/g, "-").slice(0,19)}`
\* (lines 120-124). Two renames that pick the same number stand for two
\* rotations in the same wall-clock second.
\*
\* Expected violation:
\*   Append(1) a1, CheckExists(1), Read(1), Decide(1),
\*   Append(2) b1, CheckExists(2), Read(2), Decide(2),
\*   Rename(1) -> name 1, Scan(1), Unlink(1),
\*   Append(1) a2,            (a later writeLog call creates a new current file)
\*   Rename(2) -> name 1      (POSIX rename replaces A's backup; A's lines vanish)
\*
\* Keep=1 is the retention bound; a line removed because it is older than the
\* newest Keep backups is recorded in `retired` (the intended generation
\* deletion). Any other disappearance of a written line violates NoLostLines.

EXTENDS Naturals, FiniteSets

CONSTANTS N, InitCount, MaxLines, NameCount, Keep

Procs == 1..N
Names == 1..NameCount

\* <<0, i>> are the lines already in the file at the start; <<p, r>> is the
\* r-th line appended by process p.
InitialLines == {0} \X (0 .. (InitCount - 1))
Lines == InitialLines \cup (Procs \X (1..2))

Stages == {"a1", "e1", "r1", "d1", "x1", "s1", "u1", "k1",
           "a2", "e2", "r2", "d2", "x2", "s2", "u2", "k2", "done"}

VARIABLES cur, bak, mtime, clock, pc, big, scanned, retired, written, stale

vars == <<cur, bak, mtime, clock, pc, big, scanned, retired, written, stale>>

Init ==
  /\ cur = InitialLines
  /\ bak = [n \in Names |-> {}]
  /\ mtime = [n \in Names |-> 0]          \* 0 = no such backup file
  /\ clock = 0
  /\ pc = [p \in Procs |-> "a1"]
  /\ big = [p \in Procs |-> FALSE]        \* last read said "rotate"
  /\ scanned = [p \in Procs |-> {}]
  /\ retired = {}
  /\ written = InitialLines
  /\ stale = TRUE                         \* first line of the initial file is old

\* centralized-logging.ts:74  appendFileSync(logFile, logLine)
\* One O_APPEND write; the line is never split, so it either fully arrives or
\* not at all. It is its own action so a rename can happen before or after.
Append(p) ==
  /\ pc[p] \in {"a1", "a2"}
  /\ cur' = cur \cup {<<p, IF pc[p] = "a1" THEN 1 ELSE 2>>}
  /\ written' = written \cup {<<p, IF pc[p] = "a1" THEN 1 ELSE 2>>}
  /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "a1" THEN "e1" ELSE "e2"]
  /\ UNCHANGED <<bak, mtime, clock, big, scanned, retired, stale>>

\* centralized-logging.ts:85  if (!existsSync(logFile)) return;
\* The existence check is a separate syscall from the read. The file can be
\* renamed away between the two (then readFileSync throws and the catch at
\* lines 129-131 ends the rotation attempt).
CheckExists(p) ==
  /\ pc[p] \in {"e1", "e2"}
  /\ pc' = [pc EXCEPT ![p] =
       IF pc[p] = "e1"
       THEN (IF cur = {} THEN "k1" ELSE "r1")
       ELSE (IF cur = {} THEN "k2" ELSE "r2")]
  /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale>>

\* centralized-logging.ts:87  const content = readFileSync(logFile, "utf-8");
\* The whole content is a snapshot taken here. Only "should rotate" is
\* remembered (big[p]), because that is all the code uses later.
\* Lines 93-112 (oldest line too old) and 115-117 (more than maxLines) both
\* feed the same flag.
Read(p) ==
  /\ pc[p] \in {"r1", "r2"}
  /\ \/ (cur = {}
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "r1" THEN "k1" ELSE "k2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale>>)
     \/ (cur # {}
         /\ big' = [big EXCEPT ![p] =
              (stale \/ (Cardinality(cur) > MaxLines))]
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "r1" THEN "d1" ELSE "d2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, scanned, retired, written, stale>>)

\* centralized-logging.ts:88-117  split/filter, time-based check, line count
\* centralized-logging.ts:119      if (shouldRotate)
\* Pure computation over the snapshot; no syscall.
Decide(p) ==
  /\ pc[p] \in {"d1", "d2"}
  /\ \/ (big[p]
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "d1" THEN "x1" ELSE "x2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale>>)
     \/ (~big[p]
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "d1" THEN "k1" ELSE "k2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale>>)

\* centralized-logging.ts:120-124  backupFile = `${logFile}.${timestamp}`
\* centralized-logging.ts:126      renameSync(logFile, backupFile)
\* The name is computed immediately before the rename and has one-second
\* resolution. Choosing any name here, including a name that already holds a
\* backup, is exactly "this rename happened in the same second as that one".
\* POSIX rename replaces an existing target, so the old backup is destroyed.
\* The rename moves the CURRENT file (not the snapshot that was read), which
\* is why a stale decision can move a much newer file.
\* A renamed-away file's successor starts with a fresh first line, so stale
\* becomes FALSE. If the current file is gone, renameSync throws ENOENT
\* (caught at 129-131) and the file state does not change.
Rename(p) ==
  /\ pc[p] \in {"x1", "x2"}
  /\ \/ (cur = {}
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "x1" THEN "k1" ELSE "k2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale>>)
     \/ (cur # {}
         /\ \E n \in Names :
              /\ bak' = [bak EXCEPT ![n] = cur]
              /\ mtime' = [mtime EXCEPT ![n] = clock + 1]
              /\ clock' = clock + 1
              /\ cur' = {}
              /\ stale' = FALSE
              /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "x1" THEN "s1" ELSE "s2"]
              /\ UNCHANGED <<big, scanned, retired, written>>)

\* centralized-logging.ts:140-147  readdirSync + statSync + sort by mtime
\* Snapshot of the backup directory: which backups exist, and which of them
\* are beyond the newest Keep. The snapshot is kept in scanned[p]; a rename
\* of another process can run between this and Unlink.
Scan(p) ==
  /\ pc[p] \in {"s1", "s2"}
  /\ LET present == {n \in Names : bak[n] # {}}
         doomed == {n \in present :
                      Cardinality({m \in present : mtime[m] > mtime[n]}) >= Keep}
     IN /\ scanned' = [scanned EXCEPT ![p] = doomed]
        /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "s1" THEN "u1" ELSE "u2"]
        /\ UNCHANGED <<cur, bak, mtime, clock, big, retired, written, stale>>

\* centralized-logging.ts:150-156  unlinkSync(file.path) for the tail
\* The names to unlink come from the snapshot. At unlink time we record the
\* removal in `retired` only if THAT file is still beyond the newest Keep
\* backups; a file that became one of the newest (for example because its
\* name was re-created by a later rename) is not an intended deletion, so
\* its lines are not recorded and NoLostLines fails.
Unlink(p) ==
  /\ pc[p] \in {"u1", "u2"}
  /\ LET present == {n \in Names : bak[n] # {}}
         justified(n) == Cardinality({m \in present : mtime[m] > mtime[n]}) >= Keep
     IN \/ ( scanned[p] # {}
             /\ \E n \in scanned[p] :
                  /\ retired' = retired \cup (IF justified(n) THEN bak[n] ELSE {})
                  /\ bak' = [bak EXCEPT ![n] = {}]
                  /\ mtime' = [mtime EXCEPT ![n] = 0]
                  /\ scanned' = [scanned EXCEPT ![p] = scanned[p] \ {n}]
                  /\ UNCHANGED <<cur, clock, pc, big, written, stale>> )
        \/ ( scanned[p] = {}
             /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "u1" THEN "a2" ELSE "done"]
             /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale>> )

\* No rotation: rotateLogIfNeeded returns (line 119 / 129-131). The process
\* goes on to its next writeLog call, or finishes.
SkipRotation(p) ==
  /\ pc[p] \in {"k1", "k2"}
  /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "k1" THEN "a2" ELSE "done"]
  /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale>>

Done ==
  /\ ( \A p \in Procs : pc[p] = "done" )
  /\ UNCHANGED vars

Next ==
  \/ ( \E p \in Procs :
         Append(p) \/ CheckExists(p) \/ Read(p) \/ Decide(p)
         \/ Rename(p) \/ Scan(p) \/ Unlink(p) \/ SkipRotation(p) )
  \/ Done


Spec == Init /\ [][Next]_vars

\* Contract: no line that was ever appended is lost, except a backup that
\* the retention cleanup intentionally removed (retired).
NoLostLines ==
  \A l \in written :
    l \in cur \/ (\E n \in Names : l \in bak[n]) \/ l \in retired

==========================================================================
