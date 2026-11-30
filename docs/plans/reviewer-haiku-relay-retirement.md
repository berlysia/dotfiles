# 旧 executor: codex haiku 中継の撤去計画

ADR-0099（旧来の統合計画 `spec.md` K7(6)）に基づく後続計画である。Document Workflow レビューを `reviewer-casm-run.ts` へ一本化し、旧 `executor: codex` の haiku 中継を撤去する。完了したらこのファイルを削除する。

## 着手条件（clean 3 round の定義）

次の 4 条件をすべて満たした時点で撤去作業に着手する。

1. **起算点**: `reviewer-casm-run.ts` の ADR-0092 `shared-tmp` 修正（`plan-4` T2）を `chezmoi apply` で配備した**後**から数える。配備前の `plan-4.md` Round 1 などは含めない。
2. **対象 round**: 実リポジトリの Document Workflow 文書（`spec.md` または `plan-*.md`）で `reviewer-casm-run.ts` を使う。その独立レビューの round を 3 回以上完了すること。
3. **clean の判定**: 対象 round で起動した全 casm reviewer が妥当な `verdict:` 行で完了すること。`bad-arguments`・`internal-error`・`casm-outdated`・`casm-output-mismatch` が 0 件でなければならない。その上で `workflow-cli sync` が全件を取り込んで `stamp` まで通ること。
4. **証跡の確認先**: 各セッションの `reviewer-runs.casm.jsonl`、対象文書の `## Reviewer Outputs (Round N)` で確認する。あわせて `delegation` 台帳（`invocation` に `reviewer-casm-run` を含む行）も確認する。

## 撤去対象一式

- **Agent 定義**: `home/dot_claude/agents/*.md` の先頭にある `executor: codex` 分岐と中継指示段落。
- **ランナー群**: `home/dot_claude/scripts/reviewer-run.ts`、`reviewer-codex-run.ts`、`reviewer-codex-answer.ts` を削除する。あわせて `reviewer-casm-run.ts` 内 `reviewerInstructions` の旧段落除去ロジックを整理する。
- **`home/.chezmoiremove`**: 削除した `dot_claude/scripts/*.ts` の配布先撤去エントリの追加。
- **delegation CLI**: `home/dot_local/share/delegation/cli.ts` の `runner: "reviewer-codex-run"` 分岐を削除する。`home/dot_local/share/delegation/capture.ts` の `ENTRANCE_HARNESSES` と旧ランナー除外も削除する。
- **案内とスキル**: `home/dot_local/bin/executable_dotfiles` の旧ランナー記載を削除する。`document-workflow-reference` と `model-offloading` のスキルも更新する。関連計画 `docs/plans/reviewer-codex-run-verdicts.md` も整理する。
- **テスト群**: `reviewer-codex-run.test.ts` と `reviewer-run.test.ts`（`home/dot_claude/hooks/tests/unit/` 配下）を削除する。加えて `tests/delegation-{capture,cli,schema}.test.mjs` の旧分岐テストも除く。

## あわせて検討する項目

- `reviewer-casm-run.ts`（`~/.claude/scripts/`）と `launch.ts`（`~/.local/share/delegation/`）は共通の基盤を使う。双方に分かれている `casm` 起動・環境変数除去・契約検査を、中立な共通置き場（例: `~/.local/share/casm-client/`）へまとめるか検討する。
