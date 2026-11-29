# 形式検査の台帳: workflow-approval-stale-rewrite

- manifest: docs/formal/workflow-approval-stale-rewrite/formal.json
- 作った日: 2026-11-29
- モデル: `ApprovalStaleRewrite.tla`（rename 直前の読み直しを入れた現行の実装）
- 実行: `formal-check docs/formal/workflow-approval-stale-rewrite/formal.json`

## 読み方

TLC で回す TLA+ のモデルである。文書は spec.md 1 枚とする。
状態は、本文の版（hash が取る値）、Approval Status の行、approvals.log の最後の hash、承認の処理が読んだ hash、読み取った本文、一時ファイルの本文、ロックの持ち主、プログラムカウンタだけである。
plan-N.md の `spec` 束縛（`workflow-approval-record.ts:118-123`）はモデルに入れていない。
main loop が TLC を回す。ここでは実行していない。

## 抽象化

- 文書の hash は本文の版で表す。Approval Status の値は hash の前に落ちる（`document-hash.ts:74`）ため、行を書き換えても hash は変わらない。
- 本文の版は 1 と N（cfg で N = 2）の 2 つだけである。1 は利用者が承認する版、N は後から書かれた改訂である。
- 書き手 b は `writeFileSync` の truncate + write を 1 回の置換として扱う（課題の指示どおり）。stamp、round、triage は Approval Status の行を変えない（`workflow.ts:1329`、`:937`、`:1811`）。
- 一時ファイルの名前は pid と乱数で一意である（`workflow-approval-record.ts:72`）。他のプロセスはこれを読まない。
- 承認の対象は、まだ approved でない文書である。すでに approved なら `setApprovalLineApproved` は `:61` で false を返し、rename しない。
- 台帳への追記は、O_APPEND の 1 回の write を 1 アクションとする。open と close は状態を変えない。

## 実装の主張

| 主張                         | file:line                                                      | check id               | 対象外         |
| ---------------------------- | -------------------------------------------------------------- | ---------------------- | -------------- |
| 承認の hash は文書から読む   | home/dot_claude/hooks/implementations/approval-recorder.ts:129 | approval-stale-rewrite | 台帳は読まない |
| その hash を台帳に 1 行追記  | home/dot_claude/hooks/lib/workflow-approval.ts:207-209         | approval-stale-rewrite | -              |
| 承認行は文書を読んでから書く | home/dot_claude/hooks/lib/workflow-approval-record.ts:69       | approval-stale-rewrite | -              |
| 一時ファイルに書いて rename  | home/dot_claude/hooks/lib/workflow-approval-record.ts:63-69    | approval-stale-rewrite | -              |
| rename の直前に読み直す      | home/dot_claude/hooks/lib/workflow-approval-record.ts:88       | approval-stale-rewrite | ロック無し     |
| gate は台帳の hash で決める  | home/dot_claude/hooks/lib/workflow-gate.ts:167                 | approval-stale-rewrite | -              |
| 同時に書く経路は全体を置換   | home/dot_claude/hooks/cli/workflow.ts:1335                     | approval-stale-rewrite | -              |
| .md は gate を通らない       | home/dot_claude/hooks/lib/workflow-gate.ts:791                 | approval-stale-rewrite | 誰でも書ける   |
| 並行編集を失わない（未実装） | home/dot_claude/hooks/lib/workflow-approval-record.ts:56-81    | approval-stale-rewrite | finding        |

補足を箇条書きで置く。

- 1 行目の hash は、発話の経路では `approval-recorder.ts:129`、質問の経路では `workflow-approval-record.ts:274-278` が、どちらも記録の時点で `evaluateApprovalReadiness`（`workflow-gate.ts:958-959`）から読む。モデルはこれを 1 つの read にした。
- 5 行目が finding の本体である。`workflow-approval-record.ts:63-103` は rename の直前に読み直すが、文書単位のロックは無い。読み直しと rename の間に入った書き込みは消える。`:73` の `O_EXCL` は一時ファイル名の衝突を防ぐだけで、本文の版を見ていない。
- 6 行目は承認の判定である。台帳の hash と今の hash が一致しなければ gate は閉じる（`workflow-gate.ts:167`）。承認行の表示だけが approved で台帳が古い、という状態は閉じる側に倒れる。これは対象外とする（安全側であり、並行編集の消失とは別である）。
- 7 行目と 8 行目は書き手 b の根拠である。`--wf-dir` と `DOCUMENT_WORKFLOW_DIR`（`workflow-resolve.ts:118-142`）で、別のセッションの workflow dir も書ける。
- rename の後に `evaluateDocument` で読み直す（`workflow-approval-record.ts:170`）が、これは結果の報告に使うだけで、消えた版を戻さない。
- 取り消し（承認行を pending に戻す）も同じ機構で失われる。モデルでは、書き手 b が本文を版 N にし、Approval 行をそのまま残す形で代表させた。
- 緩和の記録（2026-11-29）: `setApprovalLineApproved` が rename の直前に本文を再読し、最初の読み取りと違えば一時ファイルを削除して rename しない（`recordOne` は `detail: "concurrent-edit"` の `loggedOnly` を返す）。gate は台帳の hash を今の文書と比べるので閉じ側に倒れる。ただしこれで消える版の窓は「再読 → rename の隙間」に狭まるだけで、無くならない。モデルにも読み直しの手順（`ARecheck`）を足したが、finding（check approval-stale-rewrite）は依然として violate になる。

## 機械検査の結果

<!-- check: approval-stale-rewrite -->

- 日付: 2026-11-29
- verdict: violate（読み直しを入れた後も、読み直しと rename の間に B が書くと版 N が消える）
- 実コードを壊す確認: 読み直しを外した実装で `workflow-approval-record.test.ts` の競合の検査が落ちることを確認した。モデルは書き取りのため、実装を変えると covers の hash の差で stale-model になる。

## 確認質問

| 質問 id | check id               | 問い                       | 答え                                                                                                                                                                                                                                            |
| ------- | ---------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| q1      | approval-stale-rewrite | finding の question を見よ | 受け入れる（2026-11-30、利用者）。窓は読み直しから rename までの µs で、同じ workflow dir を 2 つのセッションで同時に編集するときだけ開く。harness の Edit や人のエディタはリポジトリのロックを取れないので、ロックを足しても窓は閉じきれない。 |

## witness の予想

現行モデルの反例は 8 状態である。

1. Init。文書は版 1、Approval 行は pending、台帳は空。
2. A が hash を読む（`approval-recorder.ts:129` → `workflow-gate.ts:959`）。hash は 1。
3. A が台帳に追記する（`workflow-approval-record.ts:149` → `workflow-approval.ts:207-209`）。台帳の最後の hash は 1。
4. A が文書を読む（`workflow-approval-record.ts:69`）。手元の本文は版 1。
5. A が一時ファイルを書く（`workflow-approval-record.ts:72-80`）。中身は版 1 に approved を付けたもの。
6. A が文書を読み直す（`workflow-approval-record.ts:88`）。まだ版 1 なので先へ進む。
7. B が文書を版 N に書く（`workflow.ts:1335`、または別セッションの Edit）。
8. A が rename する（`workflow-approval-record.ts:92`）。文書は版 1 に戻り、版 N は消える。ここで `docBody >= published` が偽になる。

手順 7 が手順 6 より前に来た場合は、A は書き換えをやめて loggedOnly を返し、版 N は残る。

この並びが実運用で届く理由は次のとおりである。

- 手順 6 から 8 の実時間は、読み直しと文字列の比較だけであり、修正前の数 ms（`fsyncSync` を含む）より短い。ただし 0 ではない。
- 同じ workflow dir を 2 つのセッションが共有できる。`DOCUMENT_WORKFLOW_DIR` の pin と `--wf-dir` である。片方のモデルが `workflow-cli stamp --wf-dir` を回し、もう片方で利用者が承認を打つ、という組み合わせは作れる。
- 承認の hash は記録の時点で読む（`approval-recorder.ts:129`、`workflow-approval-record.ts:274-278`）。その read から rename までの窓は両方の経路にあり、質問の経路でも閉じない。

最後に、この interleaving の確率は低い。数 ms の窓に別の書き込みが入る必要があり、通常の 1 セッションでは承認の hook の間に同じ文書を書く主体がいない。壊れるのは文書の本文全体であり、しかも承認済みの版に戻るため、gate は閉じない。気づきにくい点が重い。
