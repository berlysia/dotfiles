# 新しいセッションでは承認済みの workflow が見えない

承認したセッションとは別の、workflow の成果物を持たない新規セッションで実装を開始すると、gate が機能しない。

## 観察（2026-11-09、plan.md Round 5 の logic-validator と security-vulnerability-analyzer の指摘を確かめた）

- `document-workflow-guard.ts:238` は、現在の wfDir に workflow がなければ（`isWorkflowActive` が false）、書き込みをそのまま許可する
- wfDir は `session_id` から導出され（ADR-0013）、SessionStart は別の wfDir を引き継がない
- そのため新規セッションでは、承認済みの plan.md も impl-notes.md も読み込まれず、gate は書き込みをブロックしない

## 判断

Document Workflow に元来ある性質であり、ADR-0078（impl-notes の導入）の変更で生じた問題とは別のため、その計画のスコープ外とした。reviewer 2 名が「目的を果たさない」に該当すると判定したため、判断が割れた指摘として承認時にユーザーへ提示した。

## 決めること

- 新規セッションでの実装時に承認済みの wfDir をどう指定するか（`DOCUMENT_WORKFLOW_DIR` の手順、`status` に承認済み wfDir の一覧を表示する等）
- 上記が決まるまで、別セッションで実装を開始する運用をどう扱うか
