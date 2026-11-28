# 並行実行の欠陥のうち、修正を見送ったもの

2026-11-29 に、hook と CLI の並行実行を TLA+ でモデル検査した。
TLC が反例を出し、反例の手順が実コードで起こりうることを確かめた欠陥のうち、次の 6 件は修正しない。
いずれも、元に戻せない害、気づけない害、深刻な害、頻繁な発生のどれにも該当しないと判断したためである。
判断は、メインループの見立てと、見立てを渡さずに判定させた subagent の見立ての両方で一致した。
実害が出たら、その時点で判断し直す。

各項目の 1 行目はメインループ、2 行目は subagent の見立てである。
3 行目は、3 つの条件（元に戻せない・気づけない、深刻度が高い、頻繁に起きる）に対する判断である。

## dotfiles-feedback の pending の上限超過

`writePending`（`home/dot_claude/hooks/lib/dotfiles-feedback/spool.ts`）は、件数を数えてから書くまでをロックで囲んでいない。

- メインループ: 49 件の状態で `send` や ingest-vm が同時に 2 本走ると 51 件になる。flush が後で減らすので、超過は一時的である。
- subagent: 最悪でも 51 件になるだけで、1 万回に 1 回未満と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## plan-review cache の lost update

`writeDocCache`（`home/dot_claude/hooks/lib/workflow-review-core.ts`）は、共有の cache ファイルを読んで書き戻すまでをロックで囲んでいない。

- メインループ: 同じ workflow dir の別の文書を同時に編集すると、片方の文書の cache が消える。次の編集でレビュー推奨がもう一度出るだけで、承認の gate はこの cache を使わない。
- subagent: 害は推奨が 1 回重複することで、200 回に 1 回未満と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## 直訳語の通知済みの記録の lost update

seen の記録（`home/dot_claude/hooks/lib/translationese-scan/seen.ts`）は、読んでから一時ファイルと rename で書くまでをロックで囲んでいない。

- メインループ: 同じセッションで 2 つの文書を並列に編集すると、片方の通知済みの記録が消え、同じ語がもう一度通知される。
- subagent: 害は冗長な通知 1 件で、500 回に 1 回未満と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## delegation review の区切りと record の競合

`delegation review`（`home/dot_local/share/delegation/cli.ts`）が台帳を読んでから review 行を書くまでの間に、別のプロセスが record を書く場合がある。

- メインループ: その record は表示されないまま確認済みとして数えられ、振り返りの催促が 1 件分遅れる。record の行は台帳に残り、次の review で表示される。
- subagent: 害は催促が 1 件ずれることで、1,000 回に 1 回未満と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## agent-learnings の scene cache の上限超過

scene cache（`home/dot_claude/hooks/lib/agent-learnings/core/scene-state.ts`）は、行数を確かめてから追記するまでをロックで囲んでいない。

- メインループ: 63 行の状態で同じセッションの hook が 2 本同時に追記すると 65 行になる。以後の追記は 64 行のときと同じく断られる。
- subagent: 失うのは速度だけで、5,000 回に 1 回未満と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## delegation の record の二重書き込みとロックの奪取

`delegation record`（`home/dot_local/share/delegation/cli.ts` の `cmdRecord`）は、lapse 済みの id のとき、ロックの外で台帳を読み、ロックの外で書く。
id ごとのロック（`home/dot_local/share/delegation/store.ts` の `withPendingLock`）は、10 秒より古いロックを持ち主が生きていても消す。

- メインループ: lapse 済みの id を 2 本同時に record すると record の行が 2 行になる。`foldLedger` は最初の行だけを使うので、集計は変わらない。ロックの奪取は、ロックを 10 秒以上持つ場合にだけ起き、中の処理は数 ms で終わる。
- subagent: 二重書き込みは 1 万回に 1 回未満、ロックの奪取は 10 万回に 1 回未満と見積もり、どちらも集計への害はないとした。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。
