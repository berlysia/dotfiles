# CONTEXT.md Rules

CONTEXT.md を読む、作る、更新するとき（配置、構造、`@path` の解決、読む順、template）は `context-md` skill を読む。SessionStart の hook が CONTEXT.md を検出すると案内する。

## 目的

- aihero.dev grill-with-docs 思想 (Socratic 質問で語彙を確定する) を将来のスキルとして接続する基盤を提供する

## 配置

- 既存 `.tmp/` gitignore と `~/.claude/rules/developer-experience.md` の WIP docs 規約に乗る (新規 gitignore ルールを各プロジェクトに要求しない)
- GC 対象外: `~/.claude/rules/workflow.md` Session Artifact Retention 節「`.tmp/docs/` は永続扱い」を参照。chezmoi の GC スクリプトは `.tmp/sessions/` の path-prefix のみを対象とする SAFE pattern

## 参照解決規約 (`@path`)

- **syntax は CLAUDE.md の `@~/.claude/rules/*.md` 自動ロードと見た目同型**: `@` プレフィックス + path 表記
- **path 種別**: `${projectRoot}` 相対 (例: `@docs/decisions/NNNN-foo.md`) を基本とする。home 相対 (`@~/`) は機密引き込みリスクのため非推奨

## grill 発火条件 (将来の skill 実装前提)

将来 `/grill` skill を実装する際、以下のいずれかが成立した場合のみ発火する設計とする (本 rule で予約):

- mechanical-lane criteria 全 4 条件 AND 成立タスク (`workflow.md` mechanical-lane 参照)

## template

- **template ヘッダ規約**:
  - 機密 path 非参照: `@.env*`, `@secrets/`, `@~/.ssh/` 等は CONTEXT.md に書かない (AI が follow して機密を context に取り込むリスク回避)
