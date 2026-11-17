# 見送った欠陥: 更新確認 worker の lock 回収中の割り込み

`home/dot_shell_common/updates/worker.sh` は、古い lock を回収するとき、lock を `lock.reclaim.<pid>` へ移してから token を照合し、新しい lock だったら元へ戻す。移してから戻すまでの数ミリ秒に別の worker が `mkdir lock` に成功すると、次のどちらかが起きる。

- worker が 2 つ同時に走る
- 割り込んだ worker が token を書く前後に lock を移され、token の無い lock が残る。その worker は何もせず終わる

token の無い lock は、作られてから 10 分経つと次の worker が回収する。10 分より若いものは、作った直後の worker が token を書く前の状態と区別できないので、回収しない。

## 見立て

- 最悪の場合: 同じ確認（GitHub API、`mise --version`、`chezmoi git fetch`）が 2 本走り、同じ内容の `.msg` を 2 回書く。または、更新確認が最大 10 分止まる。fetch の衝突は git の ref lock で片方が失敗するだけで、リポジトリは壊れない。
- 条件: trap で拾えない終了（SIGKILL、電源断）で古い lock が残り、さらに 2 つ以上のシェルが数ミリ秒のうちに同時に起動する。CPU に負荷をかけて 2 つを同時に起動すると、150 回に 1〜2 回起きた。
- 確率: 古い lock が残ること自体がまれなので、通常の使い方では 1 万回の起動に 1 回より少ないと見積もる。

## 判断

戻せない・気づけない、深刻、頻発のどれにも該当しないため、競合そのものは直さずに記録した。token の無い lock が残る形は、以前は回収されず、更新確認が黙って止まり続けた。これは気づけない欠陥なので、lock の古さで回収するように直した。

## 実害が出たら

Linux では `flock` に置き換え、プロセスの終了で lock が外れる形にする（macOS には `flock` が無いので、mkdir 方式を残す分岐が要る）。
