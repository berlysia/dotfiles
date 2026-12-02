# 計画テンプレートの外部送信の欄を撤去する

ADR-0103 で外部へ送る委譲先と `delegation offload` を撤去したため、計画テンプレートの Task にある `**外部送信**:` 欄は読む側のいない欄になった。

## 残っている箇所

- `home/dot_claude/templates/plan-execution.md` の `**外部送信**: 不可` 行とその説明コメント
- `home/dot_claude/hooks/lib/workflow-gate.ts` の判定（`外部送信: 可` の Task があると委任しない）と `workflow-gate.test.ts`
- `docs/formal/dw-gate/ledger.md` の該当性質
- `home/dot_claude/rules/model-offloading.md`・`.skills/model-offloading/SKILL.md`・`home/dot_codex/AGENTS.md` に欄への言及が残っていれば、その行

## やること

1. テンプレートから欄と説明を消す。
2. workflow-gate の判定と、その形式モデル・テストを消す。既存の計画に欄が残っていても gate が拒否しないことをテストで確かめる。
3. 文書の言及を消す。

Document Workflow の機構に触れるので、Document Workflow（plan.md）で進める。
