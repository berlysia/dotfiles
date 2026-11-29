# 形式検査の台帳: agent-scene-cache-cap

- manifest: docs/formal/agent-scene-cache-cap/formal.json
- 作った日: 2026-11-29

## 実装の主張

| 主張                                                                                                 | file:line                                                                                                                                                                                               | check id                                                         | 対象外                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 同じセッションの cache ファイル（`<sessionId>.cache`）の行数は 64 以下に保たれる                     | home/dot_claude/hooks/lib/agent-learnings/core/scene-state.ts:28, home/dot_claude/hooks/lib/agent-learnings/core/scene-state.ts:285, home/dot_claude/hooks/lib/agent-learnings/core/scene-inject.ts:366 | cache-cap-current（finding: 同時実行で 65 行）, cache-cap-broken | 単独プロセスでは守られる。同じ session id の hook が並行すると守られない                                                            |
| 追記の直前に読み直した行数で上限を判定するので、先読みの行数が古くても上限は守られる                 | home/dot_claude/hooks/lib/agent-learnings/core/scene-state.ts:284-285                                                                                                                                   | cache-cap-current                                                | 再読と追記の間に他のプロセスが追記できるため、この再確認だけでは上限を保証しない                                                    |
| `appendCache` の read→check→append を排他ロックで直列化すれば上限は厳密に守られる（修正案）          | home/dot_claude/hooks/lib/agent-learnings/core/scene-state.ts:273-294（未実装）                                                                                                                         | cache-cap-fixed                                                  | 実装は未変更。ロックの実装は home/dot_claude/hooks/lib/session-marker.ts:107 の `flag: "wx"` と同型                                 |
| `injectScene` の 2 回目の append（repoKey の変化時）も同じ `appendCache` を通る                      | home/dot_claude/hooks/lib/agent-learnings/core/scene-inject.ts:375-385                                                                                                                                  | cache-cap-current                                                | 外側の上限確認（`scene-inject.ts:366`）が無いぶん窓は広いが、判定は同じ `scene-state.ts:284-285`。モデルは 1 回目の経路で代表させた |
| 同じ cwd の重複行は起きうるが、参照は末尾優先（`[...cache.entries].reverse().find`）なので実害はない | home/dot_claude/hooks/lib/agent-learnings/core/scene-inject.ts:363-364                                                                                                                                  | —                                                                | 行数の上限とは別。重複そのものは対象外                                                                                              |
| injected の合計上限（件数・バイト）は並行でも壊れない（知らない形の行も数える）                      | home/dot_claude/hooks/lib/agent-learnings/core/scene-state.ts:186-215, home/dot_claude/hooks/lib/agent-learnings/core/select.ts:36-54                                                                   | —                                                                | 別の状態ファイル（`<sessionId>.injected`）で、この topic の対象外                                                                   |
| 7 日より古い state の GC は行数上限に影響しない                                                      | home/dot_claude/hooks/lib/agent-learnings/core/scene-state.ts:296-316                                                                                                                                   | —                                                                | 削除のみ。追記との競合は上限を超えさせない（対象外）                                                                                |

補足: 上限の判定は「完了行（末尾の改行で終わる行）」の数で、壊れた JSON の行も数える
（`scene-state.ts:157-161, 259, 270`）。追記は `O_APPEND` の単一 `writeSync` なので、
1 行は原子的に増える（`scene-state.ts:147-148`）。1 行が約 100〜200 バイトの通常の
path 長では 63 行は約 10KB で、読み取り上限の 64KB（`scene-state.ts:27, 113`）には
達しない。極端に長い path では 63 行より前に `readCache` が null になり、この反例は
起きない（モデルの範囲外）。

## 機械検査の結果

<!-- check: cache-cap-current -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していないロックを表す。covers を持つ contract として置くと、実装が修正済みであると申告することになるため、昇格するときに外した。修正を見送った理由は `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id          | 問い                                                                                                                                                                                                                                               | 答え |
| ------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| q1      | cache-cap-current | セッション cache の 64 行上限は、同じセッションの hook 2 本がどちらも 63 行を読むと 65 行まで超えます（N 本なら最大 N-1 行）。これは目安として許容しますか、それとも `appendCache` の read→check→append をロックで直列化して厳密な上限にしますか。 |      |

## witness の予想

TLC が返す最短の反例は、次の順序（`ReadOpen` / `ReadClose` などの open・close は
前後してよい。本質は「2 本の `InnerObserve` が最初の `AppendWrite` より前」）になる。

1. 初期状態: `cacheLines = 63`（`StartLines`）。63 行は逐次 append で到達できる状態。
2. p1: `readStateFile` の open → fstat+read → close（`scene-state.ts:102-105, 112-122, 126`）。
   `scene-inject.ts:361` の `readCache` として 63 行を観測する。
3. p1: `if (cache.lineCount >= MAX_CACHE_LINES) return null` を通る（63 < 64、`scene-inject.ts:366`）。
4. p1: `resolveRepo`（`scene-inject.ts:367-369`）が `git rev-parse --show-toplevel` と
   `resolveRepoKey` を子プロセスで実行する（`scene-inject.ts:302-305`）。ここが最も広い窓。
5. p2: 同じく open → fstat+read → close で 63 行を観測し、`scene-inject.ts:366` を通り、
   `resolveRepo` まで進む。
6. p1: `appendCache` の再読（`scene-state.ts:284`）で 63 行を観測する。
7. p2: `appendCache` の再読（`scene-state.ts:284`）で 63 行を観測する。
   ← ここが分岐点。p1 の追記より前に p2 の再読が入る。
8. p1: `existing.lineCount >= MAX_CACHE_LINES` を通る（63 < 64、`scene-state.ts:285`）。
9. p1: `appendLine` の open（`scene-state.ts:133`）→ `writeSync`（`scene-state.ts:148`）で 64 行。
10. p2: 自分の再読値 63 で `scene-state.ts:285` を通る。
11. p2: `writeSync`（`scene-state.ts:148`）で 65 行。`CacheLinesWithinCap` が破れる。

この順序が実利用で到達しうる理由:

- 同じ session id の hook は別プロセスで走る。1 つの assistant メッセージ内の並列ツール
  呼び出しは PreToolUse を並行に発火させ、並列サブエージェント（Task）の hook も
  親と同じ `session_id`・別の `agent_id` で走る（`learnings-trigger.ts:83-89` が
  `agent_id` を読む）。実装自身も「並行する hook が互いの追記を見る前に選ぶ」ことを
  前提にしている（`scene-state.ts:22-23`）。
- 窓は `scene-inject.ts:361` の読みから `scene-state.ts:148` の write までで、
  その間に `resolveRepo` の git 子プロセス 2 本（数十 ms 程度）が入る。2 本の hook の
  起動がその窓に重なればよい。
- ただし発火には「そのセッションの cache がちょうど 63 行」が必要。cache は session id
  ごとのファイルで、1 行は新しい cwd（または repoKey が変わった cwd、同じ cwd の
  重複追記）ごとに増える。
  1 セッションで 63 個の cwd を訪れるのは稀で、実際の窓は小さい。別セッションは
  別ファイルなので共有しない。Codex は `~/.codex/state/...` で Claude と分かれる
  （`scene-state.ts:41-42`）。したがって現実味は低い。
- 破れたときの影響は上限が N-1 行（2 本なら 1 行）超えるだけ。65 行になると以後の
  追記は `scene-state.ts:285` で拒否され、新しい cwd では注入が起きない。これは
  64 行に達したときと同じ挙動で、データ破壊や注入の重複抑止の破れではない。
