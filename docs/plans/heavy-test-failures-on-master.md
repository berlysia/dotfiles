# master で落ちている heavy テスト

GitHub Actions の利用上限により CI が停止していた期間に、master の `bun run test:heavy` で失敗するテストが蓄積した。CI が動作しなかったため merge 前に検知されなかった。2026-11-14 に origin/master（`85ba67fe2`）で以下の 3 ファイル 7 件の失敗をローカルで確認した。CI の再開については `ci-cost-followups.md` で扱う。

## ADR の書式（doc-structure.test.ts）

`home/dot_claude/hooks/tests/heavy/doc-structure.test.ts` の 5 件が失敗する。

対象ルールは `.skills/document-workflow-reference/references/record-migration.md` の D-9、D-10、ADR-N1 である。ADR-E7（新規にした理由の行）の検査は ADR-0094 で除外した。

- 0010: 見出しが固定の 7 項目に収まらない（D-1。例外一覧に含まれていない）。
- 0078: 本文が 145 行で上限 120 行を超過している（D-10）。
- 0084: 要点の段落が 4 文で上限 3 文を超過しており、Decision に「決定しないこと」の節がない。
- 0086: Decision に「決定しないこと」の節がない。
- 0089: 要点の段落が 269 字・6 文で上限の 240 字・3 文を超過している。

2026-11-24 に、docs/plans の 1 ファイルのみを追加した PR #821 の head（`557ab1b9b`）で実行したところ、0010 に加えて以下の 2 件も違反として検出された。該当ルールは未確認である。

- 0023: 改訂の記録「改訂（2026-11-17）: 台帳への Bash の書き込みは止めない」
- 0039: ADR 全体

2026-11-25 に origin/master（`e478b830c`）の素の clone で実行したところ、doc-structure の 7 件が失敗した。上記に加えて、次の違反が出た。

- 0092: 要点の段落が 290 字で上限 240 字を超過している。`.tmp/sessions/` への参照と、実在しないパスへの参照も違反として出た。
- 0090、0091: 要点の段落がそれぞれ 6 文、4 文で、上限 3 文を超過している。
- 0093: Decision に「決定しないこと」の節がない。
- 0078: 本文が 147 行になった。

ADR 本文を修正するか、ルールの例外一覧に追加するかを ADR ごとに決定する。

## 配布する文書からの ADR の参照（deployed-docs-repo-refs.test.ts）

`home/dot_claude/rules/autonomous-lane.md` が「停止の決定は ADR-0087 を参照」と記述している。配布先の `~/.claude/rules/` には ADR が存在しないため検証が失敗する。配布先でも読める参照形式に修正する。

## completion-gate のプロセステスト（completion-gate.test.ts）

`home/dot_claude/hooks/tests/heavy/completion-gate.test.ts` の 2 件が失敗する。

- records the reason on a block and reports it at the limit
- completion-gate hook from a block to the retry-limit notice (as a process)（上記 1 件を含む親）

原因は未調査である。`completion-gate-leftover-processes.md` との関連も確認する。

## 片付いたら

上記 3 節がすべて解消し、`bun run test:heavy` がローカルで全件通過したら、本ファイルを削除する。
