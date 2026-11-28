---------------------------- MODULE SceneCacheCap ----------------------------
\* 現在の実装: セッション cache (<sessionId>.cache) の行数上限 64。
\* Claude の learnings-trigger (PreToolUse / PostToolUseFailure) と Codex の
\* PreToolUse が同じ core を通る (scene-context.ts:31, codex/scene-hook.ts:80)。
\*
\* 対象のコード:
\*   scene-inject.ts:361  const cache = readCache(stateDir, sessionId)
\*   scene-inject.ts:366  if (cache.lineCount >= MAX_CACHE_LINES) return null
\*   scene-inject.ts:367  repo = resolveRepo(...)   (git の子プロセス 2 本)
\*   scene-inject.ts:370  if (!appendCache(stateDir, sessionId, entry)) return null
\*   scene-state.ts:284   const existing = readCache(dir, sessionId)  (appendCache の中)
\*   scene-state.ts:285   if (existing === null || existing.lineCount >= MAX_CACHE_LINES) return false
\*   scene-state.ts:133   open(O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW)
\*   scene-state.ts:145   fstatSync(fd)
\*   scene-state.ts:148   writeSync(fd, `${line}\n`)
\*   scene-state.ts:152   closeSync(fd)
\*
\* 件数の確認と追記の間にロックが無い。同じセッションの hook が 2 本並ぶと、
\* 両方が 63 行を観測し、両方の確認を通り、両方が追記して 65 行になる。
\*
\* 抽象化: 行数だけを持つ。各プロセスは自分の cwd が cache に無い (miss) hook で、
\* read -> 上限確認 -> resolveRepo -> appendCache(read -> 上限確認 -> append) を通る。
\* hit のときは最初の append が起きず行数は変わらないので、この経路だけを模型化する。
\* readCache / appendCache の前の ensureSceneDir (scene-state.ts:256, 281) は
\* lstat/mkdir/chmod で、既に在る前提では行数を変えない。
EXTENDS Naturals

CONSTANTS N,        \* 同じセッションで同時に走る hook の本数
          MaxLines, \* MAX_CACHE_LINES (scene-state.ts:28) = 64
          StartLines \* <sessionId>.cache に既に在る完了行数 (63 は逐次 append で到達できる)

Procs == 1..N

VARIABLES cacheLines,
          pc,
          observed,
          observedInner

vars == <<cacheLines, pc, observed, observedInner>>

Init ==
  /\ cacheLines = StartLines
  /\ pc = [p \in Procs |-> "start"]
  /\ observed = [p \in Procs |-> 0]
  /\ observedInner = [p \in Procs |-> 0]

\* scene-state.ts:102-105  open(path, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
ReadOpen(p) ==
  /\ pc[p] = "start"
  /\ pc' = [pc EXCEPT ![p] = "readObserve"]
  /\ UNCHANGED <<cacheLines, observed, observedInner>>

\* scene-state.ts:112-122  fstat + read、次に completeLines (scene-state.ts:157-161)。
\* 追記は O_APPEND の単一 write なので、この読みは 1 つの行数を観測する。
ReadObserve(p) ==
  /\ pc[p] = "readObserve"
  /\ observed' = [observed EXCEPT ![p] = cacheLines]
  /\ pc' = [pc EXCEPT ![p] = "readClose"]
  /\ UNCHANGED <<cacheLines, observedInner>>

\* scene-state.ts:126  close
ReadClose(p) ==
  /\ pc[p] = "readClose"
  /\ pc' = [pc EXCEPT ![p] = "outerCheck"]
  /\ UNCHANGED <<cacheLines, observed, observedInner>>

\* scene-inject.ts:366  miss かつ lineCount >= MAX_CACHE_LINES なら何も追記せず終わる
OuterCheck(p) ==
  /\ UNCHANGED <<cacheLines, observed, observedInner>>
  /\ (
       \/ /\ observed[p] < MaxLines
          /\ pc' = [pc EXCEPT ![p] = "resolve"]
       \/ /\ observed[p] >= MaxLines
          /\ pc' = [pc EXCEPT ![p] = "done"]
     )

\* scene-inject.ts:367-369  resolveRepo: `git rev-parse --show-toplevel` と
\* resolveRepoKey。子プロセス 2 本で、窓のうち最も広い区間。
Resolve(p) ==
  /\ pc[p] = "resolve"
  /\ pc' = [pc EXCEPT ![p] = "innerOpen"]
  /\ UNCHANGED <<cacheLines, observed, observedInner>>

\* scene-state.ts:102-105  appendCache の中の 2 回目の readCache: open
InnerOpen(p) ==
  /\ pc[p] = "innerOpen"
  /\ pc' = [pc EXCEPT ![p] = "innerObserve"]
  /\ UNCHANGED <<cacheLines, observed, observedInner>>

\* scene-state.ts:284  readCache の再読 (fstat + read)
InnerObserve(p) ==
  /\ pc[p] = "innerObserve"
  /\ observedInner' = [observedInner EXCEPT ![p] = cacheLines]
  /\ pc' = [pc EXCEPT ![p] = "innerCheck"]
  /\ UNCHANGED <<cacheLines, observed>>

\* scene-state.ts:285  if (existing.lineCount >= MAX_CACHE_LINES) return false
InnerCheck(p) ==
  /\ UNCHANGED <<cacheLines, observed, observedInner>>
  /\ (
       \/ /\ observedInner[p] < MaxLines
          /\ pc' = [pc EXCEPT ![p] = "appendOpen"]
       \/ /\ observedInner[p] >= MaxLines
          /\ pc' = [pc EXCEPT ![p] = "done"]
     )

\* scene-state.ts:133-140  open(O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW)
AppendOpen(p) ==
  /\ pc[p] = "appendOpen"
  /\ pc' = [pc EXCEPT ![p] = "appendWrite"]
  /\ UNCHANGED <<cacheLines, observed, observedInner>>

\* scene-state.ts:145-148  fstat + writeSync(fd, `${line}\n`)。
\* 行数を変える唯一のステップ (単一の O_APPEND write)。
AppendWrite(p) ==
  /\ pc[p] = "appendWrite"
  /\ cacheLines' = cacheLines + 1
  /\ pc' = [pc EXCEPT ![p] = "appendClose"]
  /\ UNCHANGED <<observed, observedInner>>

\* scene-state.ts:152  close
AppendClose(p) ==
  /\ pc[p] = "appendClose"
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<cacheLines, observed, observedInner>>

Done ==
  /\ (\A p \in Procs : pc[p] = "done")
  /\ UNCHANGED vars

Step(p) ==
  \/ ReadOpen(p)
  \/ ReadObserve(p)
  \/ ReadClose(p)
  \/ OuterCheck(p)
  \/ Resolve(p)
  \/ InnerOpen(p)
  \/ InnerObserve(p)
  \/ InnerCheck(p)
  \/ AppendOpen(p)
  \/ AppendWrite(p)
  \/ AppendClose(p)

Next ==
  Done \/ (\E p \in Procs : Step(p))

\* 主張: セッション cache の行数は MAX_CACHE_LINES を超えない。
CacheLinesWithinCap == cacheLines <= MaxLines
=============================================================================
