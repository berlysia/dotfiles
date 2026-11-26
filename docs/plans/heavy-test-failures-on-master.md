# master で落ちている heavy テスト

GitHub Actions の利用上限により CI が停止していた期間に、master の `bun run test:heavy` で失敗するテストが蓄積した。CI が動作しなかったため merge 前に検知されなかった。2026-11-14 に origin/master（`85ba67fe2`）で以下の 3 ファイル 7 件の失敗をローカルで確認した。このうち ADR の書式（doc-structure.test.ts）の失敗は ADR-0095 の作業で解消した。CI の再開については `ci-cost-followups.md` で扱う。

## 配布する文書からの ADR の参照（deployed-docs-repo-refs.test.ts）

`home/dot_claude/rules/autonomous-lane.md` が「停止の決定は ADR-0087 を参照」と記述している。配布先の `~/.claude/rules/` には ADR が存在しないため検証が失敗する。配布先でも読める参照形式に修正する。

2026-11-26 に origin/master（`7dc2d9887`）へ rebase したブランチで実行したところ、次の 2 か所も違反として出た。

- `.skills/document-workflow-reference/SKILL.md` の 49 行目: 「理由は ADR-0023 の 2026-11-17 の改訂を参照」
- 当時の札の SKILL.md（commit e754f4d14 の版）の 49 行目: 例として書いた「ADR-0084 の K5 のまま送らない」。札は dotfiles から消したので、feat/quipu-rewire ではこの検査に出ない（2026-11-26 に確認）。同じ例は quipu-card の SKILL.md の 49 行目にある。
  - 対象: quipu。quipu の `docs/plans/ja-carry-over-followups.md`の「札の例が dotfiles の ADR の ID を指している」に移した。

## 2026-11-26 に新たに見た失敗

origin/master（`7dc2d9887`）へ rebase したブランチで `bun run test:heavy` を実行したところ、上記と別に次の 4 ファイルで失敗した。このブランチの差分（ADR の書式の検査と ADR）とは関係しないファイルである。master 単体では流していない。

- `hook-target-drift.test.ts`: 参照集合と実体集合が一致しない。実体だけにある hook として `japanese-document-gate` が出た。
- `workflow-test-evidence-entry.test.ts`: 出力の末尾に `stamp will accept this record` の行が増え、期待する正規表現に合わない。
- `tests/heavy/cli-help.test.mjs`: `workflow-test-evidence` のコマンドが cli-help の表にない。`japanese-check --help` と `-h` の 2 件も失敗した（原因は未調査）。

## completion-gate のプロセステスト（completion-gate.test.ts）

`home/dot_claude/hooks/tests/heavy/completion-gate.test.ts` の 2 件が失敗する。

- records the reason on a block and reports it at the limit
- completion-gate hook from a block to the retry-limit notice (as a process)（上記 1 件を含む親）

原因は未調査である。`completion-gate-leftover-processes.md` との関連も確認する。

## 片付いたら

上記 3 節がすべて解消し、`bun run test:heavy` がローカルで全件通過したら、本ファイルを削除する。
