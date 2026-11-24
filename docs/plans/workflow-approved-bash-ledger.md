# 承認後の Bash による approvals.log の書き込みを拒否する

承認済みの Document Workflow で、`echo x > <root>/.tmp/sessions/<id8>/approvals.log` が document-workflow-guard を通る。共有 `.tmp` を持つ worktree のパスでも同じ結果になる。plan-1 の worktree 対応では、本体側でも通る場合は別の不具合として残すことが決まっていたため、ここに記録する。

`checkApprovalWrite` は Write、Edit、MultiEdit だけを検査する。Bash の書き込みは承認済み計画の gate 判定で許可されるため、承認後も台帳への書き込みを拒否する検査が必要になる。

再現は `home/dot_claude/hooks/tests/unit/document-workflow-guard.test.ts` の `keeps approved Bash ledger writes identical to the root` にある。このテストは現在の本体側と worktree 側の結果が同じことを確認している。修正時には両方のパスへの書き込みが拒否されることを確認する。
