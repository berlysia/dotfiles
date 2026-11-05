# deny-node-modules と自動承認の実験の残件

決定、理由、受容したリスク、見直す条件は、[ADR-0020](../decisions/0020-boundary-deny-rephrase.md) の追記にある。2026-10-10 の追記は「deny-node-modules は ask を返さない」「自動承認の hook を止めて auto mode を観察する」「deny して別の方法に誘導する候補は足さない」の 3 件である。「実験を閉じる」は 2026-11-05 の追記である。

## 残っている判断

- `tee`・`sort -o`・`uniq` の deny と、`xargs`・`find` の許可規則の削除を見直すか。前者は、`auto-approve` が allow を返すことを前提にして足した。
- `autoMode.classifyAllShell: true` を次の段で試すか。auto mode の間だけ、Bash の許可規則をすべて止めて分類器に通す設定である。今回は、hook と許可規則を同時に変えると効果を分けられないので、使わなかった。
- 変数経由の `rm -rf` をどう扱うか。分類器は、対象を変数で書いた `S=<scratchpad>; rm -rf $S/w`（subagent の呼び出し）を通し、同じセッションの `S=<scratchpad>/w && rm -rf $S` は止めた。同じ種類の操作でも書き方で判定が分かれる。`rules/developer-experience.md` の「一時ディレクトリは、`mktemp -d` が出した絶対パスをリテラルで書く」が守られていない呼び出しが、止められた側にも複数のセッションで出ている。hook を戻せば `rm -rf` の表が止めるが、この表は対象のパスを見ないので、絶対パスで書いた一時領域の削除も止める。規則を subagent に届かせる手段（brief に書く、hook で変数経由だけを止める）と比べて決める。
- `git checkout -- node_modules` と `bun run build node_modules` を deny に足すか、許可規則の側で直すか。どちらも許可規則に当たり、分類器を通らない。足す基準の (1)（引数で書き込み先のファイルを名指しする）は満たさない。

## 片付け

実験の結果は ADR-0020 の「実験を閉じる」に移した。auto mode の棚卸しが済んでから、`~/.claude/logs/auto-mode-experiment/` の報告と `summary.json` を消す。伏せ字はかけてあるが、トランスクリプトから来た文字列を含む。同時に、`tests/lib/chezmoiremove-coverage.mjs` の `KEEP` から 2 行とその理由のコメントを消す。2 行は `report-*.md` と `summary.json` である。
