# 別の repo を対象にした delivery-policy の残件

`delivery-policy` は `--repo-dir=<絶対パス>` で、セッションの repo とは別の repo を対象にできる。次の 2 つを残している。両方を決めたら、このファイルを削除する。出典: dotfiles-feedback 20261223T171320Z-7fca6528b4fd。

## Claude Code の `ask` は別の repo を記録できない

- `ask --repo-dir=...` は終了コード 2 で止まる。回答を記録する hook `delivery-policy-recorder.ts` は、セッションの repo から作り直した質問と一致する回答だけを記録する。
- このため、範囲が未記録の repo では、利用者がその repo でセッションを始めて `ask` を実行する。
- 記録できるようにするなら、質問に書かれた repo 名を hook が読み、その repo を `gh repo view` で調べて質問を作り直す。どの repo の質問でも記録されるようになるため、hook の「cwd の repo と違えば記録しない」というテストを変えることになる。
- 判断の基準は、範囲が未記録の repo へ別のセッションから PR を出すことがどれだけあるかである。範囲は repo ごとに 1 回記録すれば済む。

## PATH 上の名前で呼んだときも同じ形に絞るか

guard が形を調べるのは、コマンドがラッパーのパスを含むときだけである。`delivery-policy show` のように名前だけで呼ぶと、allow rule に当たらず、通常の許可判定に回る。案内する形を 1 つにそろえるなら guard の対象に加える。通常の許可判定で足りるなら今のままにする。
