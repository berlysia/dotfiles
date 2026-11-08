# 新しいセッションでは承認済みの workflow が見えない

承認したセッションとは別の、workflow の成果物を持たない新しいセッションで実装を始めると、gate が働かない。

## 観察（2026-11-09、plan.md Round 5 の logic-validator と security-vulnerability-analyzer の指摘を確かめた）

- `document-workflow-guard.ts:238` は、今の wfDir に workflow が無ければ（`isWorkflowActive` が false）、書き込みをそのまま通す
- wfDir は session_id から導き（ADR-0013）、SessionStart は別の wfDir を引き継がない
- そのため新しいセッションでは、承認済みの plan.md も impl-notes.md も読まれず、gate は書き込みを止めない

## 判断

Document Workflow に元からある性質で、ADR-0078（impl-notes の導入）の変更で生じたものとは別なので、その計画の範囲外とした。reviewer 2 名は「目的を果たさない」に該当すると付けたので、判断が割れた指摘として承認時に利用者へ出した。

## 決めること

- 新しいセッションの実装で、承認済みの wfDir をどう指定するか（`DOCUMENT_WORKFLOW_DIR` の手順、`status` に承認済み wfDir の一覧を出す、など）
- それを決めるまで、別セッションで実装を始める運用をどう扱うか
