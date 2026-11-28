------------------------ MODULE CentralLogRotationFixed ------------------------
\* Model of the MINIMAL FIX for:
\*   home/dot_claude/hooks/lib/centralized-logging.ts
\*
\* Same abstraction and the same NoLostLines contract as
\* CentralLogRotation.tla. Only the backup name in rotateLogIfNeeded changes:
\* every backup gets a never-before-used suffix
\*
\*   `${logFile}.${timestamp}-${process.pid}-${randomBytes(4).toString("hex")}`
\*
\* (centralized-logging.ts:121-128). Two rotations in the same wall-clock
\* second can no longer pick the same path, so renameSync (line 130) never
\* replaces an existing backup. There is deliberately NO lock in this model:
\* append, read and the stale decision stay interleaved exactly as before.
\*
\* Names = 1..NameCount stands for the suffix space. `freeNames` is the set of
\* suffixes that have never been used; every Rename removes the suffix it
\* picked. A removed suffix is never returned to `freeNames`, even when the
\* retention cleanup unlinks that backup, because the process pid and random
\* bytes make the real name unique for the lifetime of the directory. With
\* N=2 and MaxLines=4 at most one rotation per process can happen (stale
\* becomes FALSE after the first rename, and a fresh file cannot reach
\* MaxLines), so NameCount=2 still leaves a free name for every rename.
\*
\* The retention cleanup (Scan/Unlink) is intentionally the same as the racy
\* model: it can only remove a backup once that backup is beyond the newest
\* Keep. Because a name is never reused, a later rename cannot resurrect a
\* name that an older Scan snapshot is about to unlink.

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

VARIABLES cur, bak, mtime, clock, pc, big, scanned, retired, written, stale,
          freeNames

vars == <<cur, bak, mtime, clock, pc, big, scanned, retired, written, stale,
          freeNames>>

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
  /\ freeNames = Names                    \* backup names never used so far

\* centralized-logging.ts:75  appendFileSync(logFile, logLine)
\* One O_APPEND write; the line is never split, so it either fully arrives or
\* not at all. It is its own action so a rename can happen before or after.
Append(p) ==
  /\ pc[p] \in {"a1", "a2"}
  /\ cur' = cur \cup {<<p, IF pc[p] = "a1" THEN 1 ELSE 2>>}
  /\ written' = written \cup {<<p, IF pc[p] = "a1" THEN 1 ELSE 2>>}
  /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "a1" THEN "e1" ELSE "e2"]
  /\ UNCHANGED <<bak, mtime, clock, big, scanned, retired, stale, freeNames>>

\* centralized-logging.ts:86  if (!existsSync(logFile)) return;
\* The existence check is a separate syscall from the read. The file can be
\* renamed away between the two (then readFileSync throws and the catch at
\* lines 133-135 ends the rotation attempt).
CheckExists(p) ==
  /\ pc[p] \in {"e1", "e2"}
  /\ pc' = [pc EXCEPT ![p] =
       IF pc[p] = "e1"
       THEN (IF cur = {} THEN "k1" ELSE "r1")
       ELSE (IF cur = {} THEN "k2" ELSE "r2")]
  /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale,
                 freeNames>>

\* centralized-logging.ts:88  const content = readFileSync(logFile, "utf-8");
\* The whole content is a snapshot taken here. Only "should rotate" is
\* remembered (big[p]), because that is all the code uses later.
\* Lines 94-113 (oldest line too old) and 116-118 (more than maxLines) both
\* feed the same flag.
Read(p) ==
  /\ pc[p] \in {"r1", "r2"}
  /\ \/ (cur = {}
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "r1" THEN "k1" ELSE "k2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written,
                        stale, freeNames>>)
     \/ (cur # {}
         /\ big' = [big EXCEPT ![p] =
              (stale \/ (Cardinality(cur) > MaxLines))]
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "r1" THEN "d1" ELSE "d2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, scanned, retired, written,
                        stale, freeNames>>)

\* centralized-logging.ts:89-118  split/filter, time-based check, line count
\* centralized-logging.ts:120      if (shouldRotate)
\* Pure computation over the snapshot; no syscall.
Decide(p) ==
  /\ pc[p] \in {"d1", "d2"}
  /\ \/ (big[p]
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "d1" THEN "x1" ELSE "x2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written,
                        stale, freeNames>>)
     \/ (~big[p]
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "d1" THEN "k1" ELSE "k2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written,
                        stale, freeNames>>)

\* FIX: centralized-logging.ts:121-128  backupFile =
\*   `${logFile}.${timestamp}-${process.pid}-${randomBytes(4).toString("hex")}`
\* centralized-logging.ts:130           renameSync(logFile, backupFile)
\* The pid and the fresh random bytes make the target unique, so the rename
\* can only choose a suffix in `freeNames`. The chosen suffix is removed for
\* good: even after the backup is cleaned up, a later rotation never reuses
\* it. No lock is taken. The rename still moves the CURRENT file (not the
\* snapshot that was read), which is why a stale decision can move a newer
\* file; that is acceptable because it lands in its own new backup.
\* A renamed-away file's successor starts with a fresh first line, so stale
\* becomes FALSE. If the current file is gone, renameSync throws ENOENT
\* (caught at 133-135) and the file state does not change.
Rename(p) ==
  /\ pc[p] \in {"x1", "x2"}
  /\ \/ (cur = {}
         /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "x1" THEN "k1" ELSE "k2"]
         /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written,
                        stale, freeNames>>)
     \/ (cur # {}
         /\ \E n \in freeNames :
              /\ bak' = [bak EXCEPT ![n] = cur]
              /\ mtime' = [mtime EXCEPT ![n] = clock + 1]
              /\ clock' = clock + 1
              /\ freeNames' = freeNames \ {n}
              /\ cur' = {}
              /\ stale' = FALSE
              /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "x1" THEN "s1" ELSE "s2"]
              /\ UNCHANGED <<big, scanned, retired, written>>)

\* centralized-logging.ts:144-151  readdirSync + statSync + sort by mtime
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
        /\ UNCHANGED <<cur, bak, mtime, clock, big, retired, written, stale,
                       freeNames>>

\* centralized-logging.ts:156  unlinkSync(file.path) for the tail
\* The names to unlink come from the snapshot. At unlink time we record the
\* removal in `retired` only if THAT file is still beyond the newest Keep
\* backups. Names are never reused, so a file cannot become one of the newest
\* through a later rename; the only reason a snapshot entry is not justified
\* is the intended retention cleanup itself.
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
                  /\ UNCHANGED <<cur, clock, pc, big, written, stale, freeNames>> )
        \/ ( scanned[p] = {}
             /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "u1" THEN "a2" ELSE "done"]
             /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired,
                            written, stale, freeNames>> )

\* No rotation: rotateLogIfNeeded returns (line 120 / 133-135). The process
\* goes on to its next writeLog call, or finishes.
SkipRotation(p) ==
  /\ pc[p] \in {"k1", "k2"}
  /\ pc' = [pc EXCEPT ![p] = IF pc[p] = "k1" THEN "a2" ELSE "done"]
  /\ UNCHANGED <<cur, bak, mtime, clock, big, scanned, retired, written, stale,
                 freeNames>>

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

================================================================================
