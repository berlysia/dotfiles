# 内部 ID の opencode を Z.ai に置換する

`ai-usage` と `delegation` の provider ID `opencode` は、実際には Z.ai Coding Plan の枠を指す。
表示名は `z.ai` に直した（statusline は `zai`）。
内部の ID は `opencode` のままで、利用者が置換を求めている。

利用者が求めているのは、provider、モデル、ハーネスの名前の区別である。
今の `opencode` は、次の 2 つを同じ名前で指している。

- provider: 枠を持つ提供元。Z.ai、OpenCode Go、OpenCode の無料モデルがある。
- ハーネス: 委譲を実行する CLI。上の 3 つはどれも opencode で動く。

モデルは `zai-coding-plan/glm-5.3` のように provider の接頭辞を持つ。
ID を置換するときは、この 3 つを名前で区別できるようにする。

## 置換の対象

- `ai-usage opencode` の引数、`--summary` の JSON のキー、`opencode-usage` コマンド
- `delegation` の provider と委譲先の名前、`--exclude opencode`
- usage-line の外部ファイルの `providers` のキー

## 決める前に確かめること

- 委譲の台帳は harness と model で集計する。`opencode` の ID を持つ記録が残っていないかを確かめる。
- 無料モデルと OpenCode Go は OpenCode の提供なので、`opencode` の名前を残す箇所と分ける。
- 同時に配置されない古い呼び出し（実行中のセッションの Mod、`opencode-usage`）を、どう移行するかを決める。
