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

## 共有先の lock の持ち主不在

`acquireDestinationLock`（`home/dot_claude/hooks/lib/agent-collection/outbox.ts`）は、lock のディレクトリを作ってから owner.json を書く。

- メインループ: その間でプロセスが落ちると、持ち主のない lock が残る。以後の共有のコマンドは、手でディレクトリを消すまで exit 2 で失敗する。共有は手で叩くコマンドであり、窓は 1 ms 未満なので、起きるのは稀である。持ち主が分からない lock を奪わないのは意図した設計で、テストもある。
- subagent: 失敗は exit 2 で見え、ディレクトリを消せば戻ると判断し、100 万回に 1 回以下と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## 共有先の lock の回収が生きている lock を消す

`recoverDestinationLock`（同じファイル）は、死んだ持ち主を確かめた後、その時点で lock の場所にあるディレクトリを、持ち主を確かめ直さずに移して消す。

- メインループ: 前の共有が異常終了して lock が残り、さらに 2 つの共有が同時に回収を試みたときだけ、2 つの共有が同時に動く。
- subagent: 被害は二重の処理程度で、1,000 万回に 1 回以下と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## dotfiles-feedback の flush.lock の二重取得

`acquireLock`（`home/dot_claude/hooks/lib/dotfiles-feedback/lock.ts`）の回収は、分類した後に lock を退避し、中身が違えば link で戻す。link が `EEXIST` で失敗すると、退避した生きている lock を消す。

- メインループ: 死んだ持ち主の lock を 3 つのプロセスが同時に回収すると、2 つのプロセスが flush.lock を持つ。そのとき `truncateSent` が `markSent` の追記を上書きし、送信済みの記録が 1 行消える。GitHub の issue そのものは、重複せず欠落もしない。
- subagent: 失うのは重複防止用の記録 1 行で、1 億回に 1 回以下と見積もった。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。

## agent-learnings の lock の 10 分での奪取

`home/dot_claude/hooks/lib/agent-learnings/core/lock.ts` は、10 分より古い lock を、持ち主が生きていても奪う。
TLC は、2 つのプロセスが同時に持つ反例を出した。
これは `agent-learnings-lock.test.ts` が固定している意図した挙動なので、欠陥として扱わず、モデルも置かない。
同じ lock の、3 つのプロセスによる回収の競合は、まだ検査していない。

## 判断が割れたもの: crash 後に残った collection journal

この項目は判断が割れたため、ユーザーに判断を求めた。
2026-11-30 にユーザーは修正を選んだ。直し方は、commit の前に、本文と対応しない未 commit の journal を片付ける方式である。
修正は Document Workflow で進め、終わったらこの節を消す。

`home/dot_claude/hooks/lib/agent-collection/journal.ts` は、learnings の本文より先に journal を書く。
その間でプロセスが落ちると、journal だけが store の作業ツリーに残る。
次の `commitStore` は `git add -A` でその journal を commit する。
共有の収集（`collect-local.ts`）は、その journal に対応する本文が見つからないので保留にし、同じ宛先と repo の後続をすべて止める。
保留を知らせる hook はなく、自動の復旧もない。

- メインループ: worker が kill や OOM で落ちたときだけ起き、頻度は低い。ただし 1 回起きると、共有が気づかれないまま止まり続ける。
- subagent: 10 万回に 1 回程度と見積もり、保留が通知なしに固定される点を「気づけない」として FIX と判定した。
- 判断: 戻せない・気づけない=はい、深刻=いいえ、頻繁=いいえ。

## agent-learnings の lock の回収の競合

`stealIfStale`（`home/dot_claude/hooks/lib/agent-learnings/core/lock.ts`）は、dotfiles-feedback の flush.lock と同じ形をしている。
死んだ持ち主の lock を 3 つのプロセスが同時に回収すると、生きている lock を退避して消すことがある。
その結果、2 つのプロセスが learnings の本文を同時に書き換え、片方の更新が失われる。

- メインループ: 持ち主の crash と、3 つのプロセスの回収が µs の窓で重なる必要があり、発生は稀である。失うのは learnings の更新 1 件分である。
- subagent: 実際の頻度では 1,000 万回に 1 回未満と見積もり、失う更新は次の抽出で記録し直せると判断した。
- 判断: 戻せない・気づけない=いいえ、深刻=いいえ、頻繁=いいえ。
