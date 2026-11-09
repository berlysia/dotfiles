# macOS の互換の層の残件

2026-11-09 に、macOS の手元で落ちていた unit テストを直した。利用者の方針は、Linux と macOS の差を互換の層にまとめ、各所で OS を判定しないことである。層は次の 3 か所にある。

- `home/dot_claude/hooks/lib/platform.ts`: プロセスの開始時刻を、Claude Code が書く `procStart` と同じ形で読む
- `home/dot_shell_common/time_limit.sh`: 時間制限つきの実行（`timeout`、`gtimeout`、perl の順に選ぶ）
- `scripts/run-unit-tests.mjs`: テストファイルの対象 OS の表と、一時ディレクトリの基点の選び方

このとき層へ移さなかった箇所を残す。

## 層へ移していない箇所

- `home/dot_claude/hooks/cli/dotfiles-feedback.ts` の `getPidStartTime` が、独自に OS を判定している。`readProcessStart` へ置き換えると、`tests/unit/dotfiles-feedback-boundaries.test.ts` が守る依存の許可リストに反する。許可リストに `lib/platform.ts` を足すかを決めてから移す。移すとロックに書く開始時刻が UTC になる
- heavy テストの 2 本が `/proc` を直接読む。`tests/heavy/completion-gate.test.ts` と `tests/heavy/claude-sessions-real.test.ts` である。macOS の `npm run test:heavy` では動かないとみられるが、確かめていない
- `home/dot_claude/hooks/tests/unit/reviewer-codex-run.test.ts` が `/proc/<pid>/stat` を読む。macOS の unit 実行では失敗していないので、その経路は通っていないとみられる
