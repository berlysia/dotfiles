# 形式検査の台帳: workflow-round-baseline-race

- manifest: docs/formal/workflow-round-baseline-race/formal.json
- 作った日: 2026-11-29

## 実装の主張

| 主張                                                                                                               | file:line                                                                       | check id              | 対象外                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| baseline 行の時刻は CLI 起動時の `new Date()` で、文書の read より前                                               | home/dot_claude/hooks/cli/workflow.ts:2177                                      | round-baseline-window | `runWorkflowCli` を直接呼ぶ経路（本番は CLI entry のみ）。`now` を後から作る改修は Broken 側の前提                                                                                                                                                     |
| round は read した `## Reviewer Outputs (Round N)` の見出し数で次 round を決める                                   | home/dot_claude/hooks/cli/workflow.ts:868-871                                   | round-baseline-window | 見出し判定そのもの（document-hash.ts:160 を信頼）                                                                                                                                                                                                      |
| round は read 時点の内容から作った全体を `writeFileSync` で置き換える（同時刻の別 round の見出しは同じ内容になる） | home/dot_claude/hooks/cli/workflow.ts:932-943                                   | round-baseline-window | `writeFileSync` の truncate 窓（読み手が空文書を見る）は別の危険として対象外                                                                                                                                                                           |
| baseline 追記は `O_APPEND` の 1 write、`<round>\t<ISO>\t<doc>`                                                     | home/dot_claude/hooks/cli/workflow.ts:790-814                                   | round-baseline-window | 追記失敗は best-effort（811-813）                                                                                                                                                                                                                      |
| stamp は同じ doc・同じ round の baseline 行のうち最新の時刻を採る                                                  | home/dot_claude/hooks/cli/workflow.ts:985-1014, 1009                            | round-baseline-window | 行なしのときの epoch fallback（1024-1026, 1240）は窓が広がる側なので対象外。ただし `--wf-dir` で wfDir を共有すると ledger 行はセッションで絞られないため（1049-1056 は session 列を見ない）、round 1 では他セッションの run でも通る。別 topic の候補 |
| stamp は baseline 以降の ledger 行だけを数える                                                                     | home/dot_claude/hooks/cli/workflow.ts:1029-1059, 1242                           | round-baseline-window | Codex 経路（1248-1264）も同じ比較なので同型                                                                                                                                                                                                            |
| reviewer 記録は Agent 終了後の 1 write で、round は round コマンドが印字した番号                                   | home/dot_claude/hooks/implementations/reviewer-run-recorder.ts:107-115, 142-165 | round-baseline-window | metadata 不正時の round なし記録（116-125）は stamp が数えない                                                                                                                                                                                         |
| 同じ doc・round の baseline 行が 2 行できるのは、2 つの round が同じ snapshot を読んだ場合だけ                     | home/dot_claude/hooks/cli/workflow.ts:870-871, 943-944                          | round-baseline-window | 並行 round の起動自体（1 メッセージ内の並列 Bash、`--wf-dir` で同じ dir を指す運用）                                                                                                                                                                   |

## 機械検査の結果

<!-- check: round-baseline-window -->

- 日付: 2026-11-29
- verdict: hold（role contract）

<!-- check: round-baseline-window-broken -->

- 日付: 2026-11-29
- verdict: violate（role broken-variant）

## 確認質問

| 質問 id | check id              | 問い                                                                                  | 答え |
| ------- | --------------------- | ------------------------------------------------------------------------------------- | ---- |
| (なし)  | round-baseline-window | finding ではないため質問なし（下の witness 節に、前提が崩れた場合の質問候補を書いた） | -    |

## witness の予想

### 現行モデル（`round-baseline-window`、expect: hold）

違反なしを予想する。同じ snapshot を読んだ 2 つの round が baseline を 2 行書いても、行の時刻は
`deps.now`（workflow.ts:2177）であり、これは自分の `readFileSync`（868）より前、ひいては twin の
`writeFileSync`（943）より前である。reviewer 記録（reviewer-run-recorder.ts:114）は twin の
round が返った後＝その write より後なので、`readRoundBaselineTime` の最新採用（1009）でも
記録が窓の外へ出ることはない。TLC が到達しうる「2 行目が後」の状態は、2 行目を書いた round が
文書を read した時点で見出し数が 2 になっており、872 の「stamp 済みでない round」で拒否される側に落ちる。

### Broken 変種（`round-baseline-window-broken`、expect: violate）

TLC が見つけると予想する反例（各段は 1 アクション、時刻は抽象クロック）:

1. `StartInvocation("A")` — A が起動し `deps.now` を採る（workflow.ts:2177）。clock 1。
2. `ReadDoc("A")` — A が文書を読み見出し数 1、次 round 2（868-871）。clock 2。
3. `DecideRound("A")` — round 1 は stamp 済みなので通過（872, 888）。clock 3。
4. `StartInvocation("B")` — B が起動（2177）。clock 4。
5. `ReadDoc("B")` — B も同じ文書を読み、同じ次 round 2（868-871）。clock 5。
6. `DecideRound("B")` — 同じく通過（872-892）。clock 6。
7. `WriteDoc("A")` — A が `## Reviewer Outputs (Round 2)` を挿入して全体を置換（943）。clock 7。
8. `AppendBaselineRow("A")` — `.round-baseline` に `2\t<tA>\tplan-1.md` を追記（790-814, 944）。Broken では時刻＝追記時。tA = 8。
9. `RecordReviewerRun` — A が印字した metadata（969）で起動した reviewer が終了し、`reviewer-runs.log` に
   `…\t<slug>\t<tR>\tplan-1.md\t2` を追記（reviewer-run-recorder.ts:107-115, 159）。tR = 9。
10. `WriteDoc("B")` — B が同じ Round 2 見出しを、read 済みの内容から置換（943）。時刻は進むだけ。clock 10。
11. `AppendBaselineRow("B")` — `2\t<tB>\tplan-1.md` を追記。Broken では tB = 11 > tR。
12. この状態で `BaselineTimesFor(2) = {8, 11}`、ledger 行 `(2, 9)` は `9 >= 8` かつ `9 >= 11` が偽なので
    `RoundWindowCoversRuns` が偽。stamp は `readRoundBaselineTime` で 11 を採用し（1009）、
    `readLedgerSlugsAtOrAfter` が 9 の行を捨てる（1049-1056）ため、A 側の reviewer 記録が
    `missing reviewer run(s)` として現れる（1275-1284）。

現行コードでこの 12 が起こらない理由は 1 と 2 の順序にある。Broken は「baseline の時刻を追記時に採る」という
1 行の改修（`appendRoundBaseline(..., new Date())`）だけを変えたモデルで、この前提が現行の安全根拠であることを示す。
前提が崩れた場合に owner へ聞くなら「baseline の時刻は round の作成時刻であるべきか、追記時刻でもよいか」になる。

### 現実の interleaving の起きやすさ

- 同じ wfDir・同じ doc に対する 2 つの `round` が、868 から 943 の数 ms の間に重なる必要がある。
  セッションの workflow dir は session id ごとに分かれる（workflow.ts:173-229, 474-509）ため、
  別セッション同士では起きず、同じセッションで 1 メッセージに 2 つの Bash を並べた場合か、
  `DOCUMENT_WORKFLOW_DIR` / `--wf-dir` で同じ dir を共有した場合に限られる。
- 現行コードでは、その重なりがあっても reviewer 記録は失われない（上の hold の理由）。
  実害は「reviewer が二重に起動される」「baseline 行が 2 行残る」だけで、stamp の判定は変わらない。
- 文書の上書きで reviewer の書いた verdict が消える経路は、round の read→write の数 ms の窓の中に
  reviewer の実行（分単位）が収まる必要があり、通常運用では起きない。仮に起きても triage が
  空の `- verdict:` 行を拒否する（workflow.ts:570-572, 1794-1798）ため、通ってしまう合格にはならない。
