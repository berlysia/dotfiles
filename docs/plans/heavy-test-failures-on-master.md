# master で落ちている heavy テスト

GitHub Actions の利用上限で CI が動かなかった間に、master の `bun run test:heavy` で落ちるテストが溜まった。CI が動かないので、merge の前に検知されなかった。2026-11-14 に origin/master（`85ba67fe2`）で、次の 3 ファイル 7 件の失敗を手元で確かめた。CI の再開は `ci-cost-followups.md` が扱う。

## ADR の書式（doc-structure.test.ts）

`home/dot_claude/hooks/tests/heavy/doc-structure.test.ts` の 5 件が落ちる。

規則は `.skills/document-workflow-reference/references/record-migration.md` の D-9、D-10、ADR-E7、ADR-N1 である。

- 0010: 見出しが固定の 7 つに収まらない（D-1。例外の一覧に入っていない）。
- 0078: 本文が 145 行で、上限 120 行を超える（D-10）。
- 0084: 要点の段落が 4 文で上限 3 文を超え、Context に「新規にした理由:」の行が無く、Decision に「決定しないこと」の節が無い。
- 0085: Context に「新規にした理由:」の行が無い。
- 0086: Context に「新規にした理由:」の行が無く、Decision に「決定しないこと」の節が無い。
- 0089: 要点の段落が 269 字・6 文で、上限の 240 字・3 文を超える。

2026-11-24 に、docs/plans の 1 ファイルだけを足した PR #821 の head（`557ab1b9b`）で流したとき、0010 のほかに次の 2 件も違反として出た。どの規則に当たるかは、まだ見ていない。

- 0023: 改訂の記録「改訂（2026-11-17）: 台帳への Bash の書き込みは止めない」
- 0039: ADR 全体

ADR の本文を書き直すか、規則の例外の一覧に足すかを、ADR ごとに決める。

## 配布する文書からの ADR の参照（deployed-docs-repo-refs.test.ts）

`home/dot_claude/rules/autonomous-lane.md` が「停止の決定は ADR-0087 を参照」と書いている。配布先の `~/.claude/rules/` には ADR が無いので、検査が落ちる。参照の書き方を、配布先でも読める形に直す。

## completion-gate のプロセステスト（completion-gate.test.ts）

`home/dot_claude/hooks/tests/heavy/completion-gate.test.ts` の 2 件が落ちる。

- records the reason on a block and reports it at the limit
- completion-gate hook from a block to the retry-limit notice (as a process)（上の 1 件を含む親）

原因はまだ調べていない。`completion-gate-leftover-processes.md` との関係も確かめる。

## 片付いたら

3 つの節がすべて片付き、`bun run test:heavy` が手元で全件通ったら、このファイルを消す。
