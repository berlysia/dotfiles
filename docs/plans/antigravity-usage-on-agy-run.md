# agy を実行したついでに Antigravity の利用状況を記録する

## 何をするか

`agy` を実行したあとに `ai-usage antigravity` を実行し、その時点の 5h・週の使用率を履歴に記録する。

## なぜ

`ai-usage` は agy が保存した token を読むのみで、更新は行わない。token は 1 時間で失効するため、agy をしばらく使っていないと ai-usage は新しい値を取得できない。取得できない場合は履歴に残っている最後の値を出力する。

枠を消費するのは agy を実行したタイミングであるため、実行直後に記録すれば最後の値が実態に近くなる。実行直後であれば token も新しく、取得に失敗しない。

## 決めること

次の 2 案から選択する。

1. agy の hook を使う。agy のバイナリには `hooks`、`SessionEnd`、`Stop` などの文字列が含まれるが、ユーザーが設定できる hook 機構の有無は未確認である。まず `agy help` と settings.json のキーを調査する
2. シェル関数で `agy` をラップし、終了後に `ai-usage antigravity >/dev/null 2>&1 &` をバックグラウンドで実行する。hook がなくても動作する。ただし、gemini-polish のように別プログラムから起動された agy は対象外になる

hook が存在すれば 1 を、なければ 2 を選択する。

## 終わりの条件

agy を 1 回実行したあと、`ai-usage history antigravity` にその時刻の記録が 1 件追加されている。
