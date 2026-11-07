# 見送った欠陥: 更新確認 worker の lock 回収中の割り込み

`home/dot_shell_common/updates/worker.sh` は、古い lock を回収するとき、lock を `lock.reclaim.<pid>` へ移してから token を照合し、新しい lock だったら元へ戻す。移してから戻すまでの数ミリ秒に別のシェルの worker が `mkdir lock` に成功すると、worker が 2 つ同時に走る。

## 見立て

- 最悪の場合: 同じ確認（GitHub API、`mise --version`、`chezmoi git fetch`）が 2 本走り、同じ内容の `.msg` を 2 回書く。fetch の衝突は git の ref lock で片方が失敗するだけで、リポジトリは壊れない。戻す `mv` が入れ子の残骸を作っても、10 分後の回収で消える。
- 条件: trap で拾えない終了（SIGKILL、電源断）で古い lock が残り、さらに 3 つのシェルが数ミリ秒のうちに同時に起動する。
- 確率: 1 万〜100 万回の起動に 1 回程度（メインループと別モデルがそれぞれ見積もった）。

## 判断

戻せない・気づけない、深刻、頻発のどれにも該当しないため、直さずに記録した。計画レビューの logic-validator は「重複に気づけない」として needs-work としたが、重複しても無害なため、利用者が判断の割れを確認したうえで計画を承認した。

## 実害が出たら

Linux では `flock` に置き換え、プロセスの終了で lock が外れる形にする（macOS には `flock` が無いので、mkdir 方式を残す分岐が要る）。
