# ADR-0001: Document Workflow (Plan Mode非依存)

## Status

Accepted (2026-02-18)

[ADR-0013](0013-workflow-dir-session-derivation.md) で workflow ディレクトリの導出方法を変更した。本 ADR の決定は supersede しない（環境変数による pin は引き続き有効である）。

## Context

Claude Code の Plan Mode は ExitPlanMode 時に一度しか検証できず、反復的なアノテーション（iterative annotation）が困難であった。また、Plan Mode には読み取り専用の制約があり、Document Workflow の成果物自体を作成できなかった。

## Decision

Plan Mode に依存しない Document Workflow を採用する。

- セッション開始時に `session.ts` hook で `DOCUMENT_WORKFLOW_DIR` を自動設定する
- `research.md` → `plan.md` → annotation → approval → implementation の順に進める
- `plan-review-automation` PostToolUse hook で `plan.md` の更新を自動検知し、レビューを実行する
- `document-workflow-guard` PreToolUse hook で承認前の実装をブロックする
- 承認は人間のみが行う（`Approval Status: approved`）

## Consequences

- 各セッションが独自の workflow ディレクトリを持つことで、セッション間の独立性が向上する
- Plan Mode は LEGACY として残すが、Document Workflow の使用を推奨する
- hook ベースの強制により、「プロンプトだけに頼る」アンチパターンを回避できる
