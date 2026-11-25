# macOS の互換の層の残件

2026-11-09 に、macOS のローカル環境で失敗していた unit テストを修正した。ユーザーの方針は、Linux と macOS の差異を互換層に集約し、各所で OS 判定を行わないことである。互換層は次の 3 か所にある。

- `home/dot_claude/hooks/lib/platform.ts`: プロセス開始時刻を、Claude Code が書き込む `procStart` と同じ形式で読み取る。
- `home/dot_shell_common/time_limit.sh`: 時間制限付き実行（`timeout`、`gtimeout`、perl の順に選択する）。
- `scripts/run-unit-tests.mjs`: テストファイルの対象 OS テーブルと、一時ディレクトリの基点選択ロジック。

この作業で互換層へ移行しなかった箇所を記録する。

## 層へ移していない箇所

- `home/dot_claude/hooks/cli/dotfiles-feedback.ts` の `getPidStartTime` が独自に OS を判定している。`readProcessStart` へ置き換えると、`tests/unit/dotfiles-feedback-boundaries.test.ts` が強制する依存許可リストに違反する。許可リストに `lib/platform.ts` を追加するかを決定してから移行する。移行するとロックに書き込む開始時刻が UTC になる。
- heavy テストの 2 本（`tests/heavy/completion-gate.test.ts`、`tests/heavy/claude-sessions-real.test.ts`）が `/proc` を直接参照している。macOS の `npm run test:heavy` では動作しないとみられるが未検証である。
- `home/dot_claude/hooks/tests/unit/reviewer-codex-run.test.ts` が `/proc/<pid>/stat` を参照している。macOS の unit テスト実行では失敗していないため、該当経路は通っていないとみられる。
