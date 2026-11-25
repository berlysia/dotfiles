# deny-node-modules と自動承認の実験の残件

決定内容、理由、受容したリスク、および見直し条件は [ADR-0020](../decisions/0020-boundary-deny-rephrase.md) の追記に記載している。2026-10-10 の追記は「deny-node-modules は ask を返さない」「自動承認の hook を停止して auto mode を観察する」「deny して別手段に誘導する候補は追加しない」の 3 件である。「実験を閉じる」は 2026-11-05 の追記である。

## 残っている判断

- `tee`・`sort -o`・`uniq` の deny と、`xargs`・`find` の許可ルールの削除を見直すか。前者は、`auto-approve` が allow を返すことを前提に追加したものである。
- `autoMode.classifyAllShell: true` を次の段階で試すか。これは auto mode の間のみ Bash の許可ルールをすべて無効化し、分類器に通す設定である。今回は hook と許可ルールを同時に変更すると効果を切り分けられないため使用しなかった。
- 変数経由の `rm -rf` をどう扱うか。分類器は、対象を変数で記述した `S=<scratchpad>; rm -rf $S/w`（subagent の呼び出し）を通過させた一方、同じセッションの `S=<scratchpad>/w && rm -rf $S` は停止した。同じ種類の操作でも書き方によって判定が分かれる。`rules/developer-experience.md` の「一時ディレクトリは、`mktemp -d` が出した絶対パスをリテラルで書く」が守られていない呼び出しが、停止された側にも複数セッションで出現している。hook を戻せば `rm -rf` のテーブルで停止できるが、このテーブルは対象パスを参照しないため、絶対パスで書いた一時領域の削除まで停止してしまう。ルールを subagent に徹底させる手段（brief への記載、または hook で変数経由のみを停止する方式）と比較して決定する。
- `git checkout -- node_modules` と `bun run build node_modules` を deny に追加するか、許可ルール側で修正するか。いずれも許可ルールに一致するため分類器を通らない。追加基準の (1)（引数で書き込み先のファイルを名指しする）は満たさない。
