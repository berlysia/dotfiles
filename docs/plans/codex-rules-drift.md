# Codex が配布先の rules に書き足すと chezmoi apply が止まる

Codex は許可した操作を `~/.codex/rules/default.rules` の末尾に `prefix_rule(...)` として追記する。
chezmoi は前回適用後に配布先が変更されていると、上書きの可否を TTY で確認する。
そのため TTY のない環境（モデルの Bash など）では `chezmoi apply` がそこで停止し、後続のステップ（スキル同期など）も実行されない。

2026-10-23 には、`bun run test` と `bun run typecheck` の 2 行が続けて追記された。
ユーザーの判断により、いずれもソースの `home/dot_codex/rules/default.rules` に取り込んだ（berlysia/dotfiles-archive#372 と berlysia/dotfiles-archive#375）。

## 決めること

- 追記が発生するたびに 1 行ずつ取り込むか、仕組み自体を変更するか
- 仕組みを変更する場合の方式。たとえば chezmoi の `modify_` スクリプトで配布先の追記を保持する案や、Codex の rules をソース管理から外して配布先のみで管理する案がある

いずれも Codex に与える許可範囲に関わるため、着手する際は Document Workflow（plan.md）を通す。

## このファイルを消す条件

扱いを決定して対応を完了したとき。
