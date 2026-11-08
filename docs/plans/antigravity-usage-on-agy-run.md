# agy を実行したついでに Antigravity の利用状況を記録する

## 何をするか

`agy` を実行したあとに `ai-usage antigravity` を実行し、その時点の 5h・週の使用率を履歴に残す。

## なぜ

`ai-usage` は agy が保存した token を読むだけで、更新はしない。token は 1 時間で切れるので、agy をしばらく使っていないと、ai-usage は新しい値を取れない。取れないときは、履歴に残っている最後の値を出す。

枠が減るのは agy を使ったときなので、使った直後に記録すれば、最後の値が実際の値に近くなる。agy を使った直後なら token も新しく、取得に失敗しない。

## 決めること

次の 2 案から選ぶ。

1. agy の hook を使う。agy のバイナリには `hooks`、`SessionEnd`、`Stop` などの文字列がある。ただし、利用者が設定できる hook の仕組みがあるかは確かめていない。まず `agy help` と settings.json のキーを調べる
2. シェル関数で `agy` を包み、終了後に `ai-usage antigravity >/dev/null 2>&1 &` をバックグラウンドで実行する。hook が無くても動く。ただし、gemini-polish のように別のプログラムから起動された agy は対象にならない

hook があれば 1 を選ぶ。無ければ 2 を選ぶ。

## 終わりの条件

agy を 1 回実行したあと、`ai-usage history antigravity` に、その時刻の記録が 1 件増えている。
