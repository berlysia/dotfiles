# master で落ちている heavy テスト

GitHub Actions の利用上限により CI が停止していた期間に、master の `bun run test:heavy` で失敗するテストが蓄積した。CI が動作しなかったため merge 前に検知されなかった。2026-11-14 に origin/master（`85ba67fe2`）で以下の 3 ファイル 7 件の失敗をローカルで確認した。このうち ADR の書式（doc-structure.test.ts）の失敗は ADR-0095 の作業で解消した。CI の再開については `ci-cost-followups.md` で扱う。

## 配布する文書からの ADR の参照（deployed-docs-repo-refs.test.ts）

`home/dot_claude/rules/autonomous-lane.md` が「停止の決定は ADR-0087 を参照」と記述している。配布先の `~/.claude/rules/` には ADR が存在しないため検証が失敗する。配布先でも読める参照形式に修正する。

## completion-gate のプロセステスト（completion-gate.test.ts）

`home/dot_claude/hooks/tests/heavy/completion-gate.test.ts` の 2 件が失敗する。

- records the reason on a block and reports it at the limit
- completion-gate hook from a block to the retry-limit notice (as a process)（上記 1 件を含む親）

原因は未調査である。`completion-gate-leftover-processes.md` との関連も確認する。

## 片付いたら

上記 2 節がすべて解消し、`bun run test:heavy` がローカルで全件通過したら、本ファイルを削除する。
