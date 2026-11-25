# apply-sibling-guard（実害が出るまで作らない）

ユーザーの決定（2026-10-31）により、現時点では実装せず記録のみ残す。書きかけの hook が他セッションにも反映される実害が発生したら実装する。

## 解く問題

`chezmoi apply` は、worktree の cwd から実行してもメインの作業ツリーの内容を配置先へ反映する。そのため、別セッションや人の書きかけの hook が全セッションで動作し始めることがある。集計では、他セッションへの配慮が 9 回 / 5 セッションあり、そのうち apply の拒否は 2 回だった。

## 作るときの要点

- PreToolUse の settings hook で `ask` を返す。`deny` にはしない
- コマンド全体から引用符を除去して空白で分割し、basename が `chezmoi` の語と apply 系の語（`apply`、`update`、`--apply`、`-a` 等）を検出する。シェルの構文を網羅しようとすると漏れが出続けるため、粗く検出する
- 判定は、source の作業ツリー（`chezmoi source-path` の toplevel）に未 commit の変更があるかのみで行う。兄弟 worktree の状態は参照しない
- 語が文字列に現れない形式（変数での組み立て、スクリプト内からの呼び出し）は検出できない
- probe の結果: `ask` は手元でも出先でも応答できる。`!` で実行したコマンドは PreToolUse を通らない。auto、dontAsk、bypassPermissions でも `ask` は機能する

## 縮小案

`chezmoi` と apply 系の語を含み、本体が dirty であれば `ask` を返す。作業は worktree で行うルールのため、本体が dirty になる場面は少なく、確認が増えて邪魔になりにくいと見込む。

この案では、以下の 3 つを実装しない。

- dry-run の免除判定
- `-S`、`-c`、`-W` などの `custom-source` 判定
- 他セッションの name を理由に添える処理と、そのための sessions lib への依存
