# 人だけに許す操作を、Remote Control からも確認つきで実行できるようにする

別セッションから dotfiles-feedback 経由で届いた提案である（2026-10-29）。
受け口は dotfiles-feedback の private repo の `20261029T072843Z-8f3196966359` である。
対応が完了したら本ファイルを削除する。

## 困っていること

- 人間のみに許可された操作は、出先から Remote Control で作業している際に実行できない。現状は ssh で入り直すしかない
- 対象操作は以下の 2 つの CLI に存在する
  - `agent-learnings` の `add --common`・`promote`・`rekey`・`init`
  - `dotfiles-feedback triage --to issue`
- 人間の判定は `home/dot_claude/hooks/lib/agent-caller.ts` の `isHumanCaller` のみで行っている。条件は「TTY がある」かつ「エージェントの環境変数がない」である
- Remote Control から `!` で実行すると `CLAUDECODE` が設定され TTY もないため拒否される

## 提案の方向

- `delivery-policy ask` と同じ方式で人間の確認を取る。CLI が出力した質問をエージェントが AskUserQuestion にそのまま渡し、ユーザーの回答を hook が記録する
- エージェントは `answers` を書き込めないため、自身で承認を偽装できない。この質問には Remote Control からも回答できる
- 手元の端末で TTY から実行する現行方式は維持する

## 守る条件

- エージェントが自身で権限を昇格できない現行の性質を維持する
- 回答記録はエージェントから書き込めない場所に保存し、1 回の操作のみに有効とする
- 質問には実行内容（対象 id、`--common` の本文など）をすべて表示し、ユーザーが内容を確認して回答できるようにする

## 決めること

- dotfiles-feedback の spec は、人間の判定が環境変数と TTY からの推定であることを許容している（R5）。新方式でこの前提がどう変わるかを、spec を持つ Document Workflow で決定する
- agent-learnings と dotfiles-feedback で、確認機構を 1 つの共通部品とするか
- 回答記録の保存先と、使用済み記録を削除するタイミング
