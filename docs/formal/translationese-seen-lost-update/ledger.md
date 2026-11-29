# 形式検査の台帳: translationese-seen-lost-update

- manifest: docs/formal/translationese-seen-lost-update/formal.json
- 作った日: 2026-11-29
- モデル: `TranslationeseSeen.tla`（今の実装）、`TranslationeseSeenFixed.tla`（lock を足した案）
- 対象: `home/dot_claude/hooks/lib/translationese-scan/seen.ts` の `recordSeen`、`home/dot_local/share/japanese-check/state.ts` の `atomicJson`、`home/dot_claude/hooks/implementations/translationese-scan.ts:383` の呼び出し

## 読み方

`recordSeen` は「このセッションで既に知らせた語」をセッションごとの JSON に持ち、語ごとに 1 回だけ報告する。
そのファイルは `sessions/<digest(session)>/translationese-seen.json` に 1 つだけあり、書くのは translationese-scan の PostToolUse hook だけである。
モデルは、同じセッションの hook が 2 本同時に走ったときにこの read-modify-write が直列化されるかだけを見る。

状態は `Key -> SUBSET Word` の写像として抽象化した。JSON の本文や schema、失敗時の縮退は持たない。
各過程は「1 ファイルについて新しい語を 1 つ見つけた 1 回の hook」であり、2 本は別のファイル（別 key）・別の語を持つ。

## 実装の主張

| 主張                                                                                                                | file:line                                                                                                                           | check id                                                                                  | 対象外                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 同じセッション・同じファイルで既出の語は再報告しない（`seen` に入った語は出力から落とす）                           | home/dot_claude/hooks/lib/translationese-scan/seen.ts:196-207、home/dot_claude/hooks/implementations/translationese-scan.ts:397     | translationese-seen-lost-update、translationese-seen-locked、translationese-seen-unlocked | 語の抽出（`findHits`）とメッセージの組み立ては対象外                                                                                  |
| 既出判定に使う写像は 1 回の read の結果で、書く直前に読み直さない                                                   | home/dot_claude/hooks/lib/translationese-scan/seen.ts:189-193                                                                       | 同上                                                                                      | パースと schema 検査（seen.ts:135-151）は対象外                                                                                       |
| 記録する語が 1 つも増えないときは書かない                                                                           | home/dot_claude/hooks/lib/translationese-scan/seen.ts:208                                                                           | 同上                                                                                      | 変化なしの経路は他の記録を消さないので、モデルでは `done` に落ちる                                                                    |
| 1 回の書き出しは一時ファイルを作って rename する（個々の書き出しは原子的）                                          | home/dot_local/share/japanese-check/state.ts:161-164                                                                                | 同上                                                                                      | 一時ファイル自体は他から読まれないので、モデルでは rename だけが `seen` を変える                                                      |
| read から rename までの間に他の hook が同じファイルを rename しても、差分を検出しない（lock も再読も merge もない） | home/dot_claude/hooks/lib/translationese-scan/seen.ts:189-213                                                                       | translationese-seen-lost-update（finding）                                                | —                                                                                                                                     |
| 状態ファイルはセッションごとに分かれる                                                                              | home/dot_claude/hooks/lib/translationese-scan/seen.ts:63-69、home/dot_local/share/japanese-check/state.ts:175-177                   | 同上                                                                                      | セッションが違えば別ファイルなので、モデルは同一セッションの 2 本だけを扱う                                                           |
| このファイルを書くのは translationese-scan の hook だけ                                                             | home/dot_claude/hooks/implementations/translationese-scan.ts:383（他に書き手なし。grep で確認）                                     | 同上                                                                                      | `japanese-check` CLI は読まない。`pruneState` は 7 日を超えた他セッションのディレクトリを消すだけで、同じセッションの seen は消さない |
| 書き出しに失敗したら語を全部報告する（状態なしと同じに縮退する）                                                    | home/dot_claude/hooks/lib/translationese-scan/seen.ts:214-216、home/dot_claude/hooks/implementations/translationese-scan.ts:384-389 | 同上                                                                                      | 失敗時の縮退であり、記録が失われる経路とは別                                                                                          |

抽象化で捨てたもの:

- 1 回の hook が複数の group（複数ファイル）を持つことはあるが、1 過程 1 語で足りる。失われる更新は「2 つの過程が別の key を書き、後勝ちで前の key が消える」形なので、group を増やしても同じ反例になる。
- 同じ語を 2 本が同時に処理したときの二重報告は、このモデルでは検査しない（2 本は別の語を持つ）。失われる更新の方が起きやすく、影響も長い（同じセッションの後続の編集で再報告が続く）ため、まずこちらを契約にした。
- `prepareState` / `checkDirs`（state.ts:105-125、seen.ts:79-99）はディレクトリの用意だけで、seen の内容を変えない。モデルでは省略した。

## 機械検査の結果

<!-- check: translationese-seen-lost-update -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していないロックを表す。covers を持つ contract として置くと、実装が修正済みであると申告することになるため、昇格するときに外した。修正を見送った理由は `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id                        | 問い                                                                                                                                                                                                                                                                                                                               | 答え              |
| ------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| q1      | translationese-seen-lost-update | 同一セッションで PostToolUse hook が同時に走ることはあるか（1 つのメッセージで複数の Write/Edit を並列に実行した場合など）。あるなら、`translationese-seen.json` の read から rename までをセッション単位の lock で囲む（または lock の内側で読み直して merge する）べきか。ないなら、この検査は起こらない競合を見ていることになる | (main loop fills) |

## witness の予想

TLC が見つけるはずの反例は、次の 8 手の形である（TLC が選ぶ順序は一例。read 2 つが rename 2 つより前にあれば、decide と temp write の順序が違っても同じように破れる）。

1. hook A（セッション S、`plan.md` の Edit）が状態を読む。`seen.ts:189` の `readSeen` が `translationese-seen.json` を open し（`seen.ts:115-118`）、ファイルが無いので absent、`previous = {}`（`seen.ts:121`、`seen.ts:192`）。モデル: `ReadSeen(1)`。
2. hook B（同じセッション S、`research.md` の Edit）が同じファイルを読む。まだ A は書いていないので `previous = {}`（`seen.ts:189`）。モデル: `ReadSeen(2)`。
3. A が自分の語 `wA` を未記録と判定し、`next = {kA: ["wA"]}` を作る（`seen.ts:196-207`）。モデル: `Decide(1)`。
4. A が一時ファイルを書く（`state.ts:162`）。モデル: `WriteTemp(1)`。
5. A が rename して `seen = {kA: ["wA"]}` になる（`state.ts:164`）。モデル: `Rename(1)`。
6. B が自分の写像（手順 2 の `{}`）から `next = {kB: ["wB"]}` を作る（`seen.ts:196-207`）。A の記録は B の写像に無い。モデル: `Decide(2)`。
7. B が一時ファイルを書く（`state.ts:162`）。モデル: `WriteTemp(2)`。
8. B が rename して `seen = {kB: ["wB"]}` になる（`state.ts:164`）。`kA` の `wA` が消え、`NoLostRecord` が破れる。モデル: `Rename(2)`。

その後の実害: 同じセッションで `plan.md` をもう一度編集すると、`seen.ts:189` が `wA` の無い写像を読み、`seen.ts:200` で未記録と判定して `wA` を再び報告する。`translationese-scan.ts:397` のフィルタも通してしまう。つまり「セッションで 1 回だけ」という約束が、同じファイルについて何度も破れる。

この 8 手が実運用で届く理由:

- 競合するのは同じ `session_id` の 2 本だけである。`sessionDir` は `digest(session)`（`state.ts:175-177`）なので、別セッション同士は同じファイルを触らない。したがって「2 セッションの hook が同じ ms に」ではなく「1 つのメッセージで並列に走った 2 つの Write/Edit の PostToolUse」が条件になる。
- Claude Code は 1 つのメッセージ内の複数ツール呼び出しを並列に実行し、各呼び出しの PostToolUse hook を別プロセスで起動する。`.settings.hooks.json.tmpl:191-207` の matcher は `Write|Edit` で、`translationese-scan.ts` は `async` ではないが、ツール呼び出しが並列なら hook のプロセスも並ぶ。両プロセスはほぼ同時に起動し、走査（`translationese-scan.ts:468-477`）を終える時刻も数 ms 以内に揃いやすい。
- subagent の tool call も同じ `session_id` で hook に届く（`agent-board-taint.ts:12` が「subagent（agent_id あり）の呼び出しも、同じ session_id の印にする」と書いており、`repeat-failure` は `sessionId` と `agentId` の組で状態を分ける）。`translationese-scan.ts` は `agent_id` を読まず `session_id` だけで seen を引くので、並列に動く 2 つの subagent が別々の `.md` を編集すると、同じ seen ファイルへの 2 本の hook になる。窓の長さは同じで、並列に走る hook の組が増える。
- read から rename までの区間は、JSON のパース、写像の組み立て、一時ファイルの書き出し、rename だけで、走査は含まない（`applySeen` は `seen.ts:189` 以降）。区間は 1 ms 未満になりうる。したがって「2 本の hook が同じ 1 ms に read する」必要があり、頻度は低い。ただし 2 つの Edit を同時に出す場面（複数文書の同時更新、`apply_patch` の複数 section）は日常的にあり、そのたびに窓が開く。
- 影響は静かである。エラーもログも出ず、次の編集で同じ語がもう一度出るだけなので、利用者は「たまに同じ指摘が繰り返される」としか気づかない。

fix 案（`TranslationeseSeenFixed.tla`）は、`recordSeen` の read の前後を 1 つの lock ファイル（`translationese-seen.json.lock` を `{ flag: "wx" }` で作る）で囲み、read・write・rename をその中で行い、最後に unlink する。lock が取れないときは短く待ってやり直し、それでも取れなければこれまでどおり「全部報告」に縮退する。プロセスが落ちて残った lock は mtime で回収する。モデルでは `Acquire` / `Release` がそれにあたり、`ReadSeen` が lock の内側にあるので、`NoLostRecord` は全状態で成り立つ。モデルは crash と stale lock の回収を持たない（lock を取った過程は必ず `Release` まで進む）。
