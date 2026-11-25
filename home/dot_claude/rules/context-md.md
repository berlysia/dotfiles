# CONTEXT.md Rules

`CONTEXT.md` の読み込み・作成・更新（配置、構造、`@path` の解決、読み込み順、テンプレート）を行う際は `context-md` スキルを参照する。SessionStart hook が `CONTEXT.md` を検出すると案内を表示する。以下はスキル本文と表現が異なる点、またはスキルに含まれない補足事項である。

## 目的と配置

- aihero.dev の grill-with-docs 思想（Socratic 質問で語彙を確定する）を将来のスキルとして接続するための基盤を提供する。
- 既存の `.tmp/` gitignore と `~/.claude/rules/developer-experience.md` の WIP docs 規約に準拠する（各プロジェクトに新規 gitignore ルールを要求しない）。
- GC 対象外：`~/.claude/rules/workflow.md` の Session Artifact Retention 節（「`.tmp/docs/` は永続扱い」）を参照。chezmoi の GC スクリプトは `.tmp/sessions/` の path-prefix のみを対象とする SAFE pattern を採用している。

## 参照解決規約 (`@path`)

- **構文は `CLAUDE.md` の `@~/.claude/rules/*.md` 自動ロードと同型**: `@` プレフィックス + パス表記とする。
- **パス種別**: `${projectRoot}` 相対（例：`@docs/decisions/NNNN-foo.md`）を基本とする。ホーム相対（`@~/`）は機密情報を取り込むリスクがあるため非推奨とする。

## grill 非該当（発火させない条件）

- mechanical-lane criteria の全 4 条件を AND で満たすタスク（`workflow.md` の mechanical-lane 参照）。

## テンプレート

- **テンプレートヘッダー規約**:
  - 機密パス非参照：`@.env*`、`@secrets/`、`@~/.ssh/` などは `CONTEXT.md` に記載しない（AI が参照を辿って機密情報をコンテキストへ取り込むリスクを回避するため）。
