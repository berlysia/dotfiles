# master で落ちている heavy テスト

GitHub Actions の利用上限により CI が停止していた期間に、master の `bun run test:heavy` で失敗するテストが蓄積した。CI が動作しなかったため merge 前に検知されなかった。2026-11-14 に origin/master（`85ba67fe2`）で以下の 3 ファイル 7 件の失敗をローカルで確認した。このうち ADR の書式（doc-structure.test.ts）の失敗は ADR-0095 の作業で解消した。CI の再開については `ci-cost-followups.md` で扱う。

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
