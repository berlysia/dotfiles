# macOS の互換の層の残件

2026-11-09 に、macOS の手元で落ちていた unit テストを直した。利用者の方針は、Linux と macOS の差を互換の層にまとめ、各所で OS を判定しないことである。層は次の 3 か所にある。

- `home/dot_claude/hooks/lib/platform.ts`: プロセスの開始時刻を、Claude Code が書く `procStart` と同じ形で読む
- `home/dot_shell_common/time_limit.sh`: 時間制限つきの実行（`timeout`、`gtimeout`、perl の順に選ぶ）
- `scripts/run-unit-tests.mjs`: テストファイルの対象 OS の表と、一時ディレクトリの基点の選び方

このとき層へ移さなかった箇所と、計ってみて分かった問題を残す。

## 層へ移していない箇所

- `home/dot_claude/hooks/cli/dotfiles-feedback.ts` の `getPidStartTime` が、独自に OS を判定している。`readProcessStart` へ置き換えると、`tests/unit/dotfiles-feedback-boundaries.test.ts` が守る依存の許可リストに反する。許可リストに `lib/platform.ts` を足すかを決めてから移す。移すとロックに書く開始時刻が UTC になる
- heavy テストの 2 本が `/proc` を直接読む。`tests/heavy/completion-gate.test.ts` と `tests/heavy/claude-sessions-real.test.ts` である。macOS の `npm run test:heavy` では動かないとみられるが、確かめていない
- `home/dot_claude/hooks/tests/unit/reviewer-codex-run.test.ts` が `/proc/<pid>/stat` を読む。macOS の unit 実行では失敗していないので、その経路は通っていないとみられる

## 計って分かった問題

- unit テスト全体の実時間が上限の 1 分を超えている。macOS の手元で、直す前に 97 秒、直した後に 74〜96 秒だった
- `tests/adr-judge.test.mjs` は、ファイル 1 本で 7.7 秒かかる（上限 3 秒）。直す前も 6.3 秒だった。偽の `claude` が呼ばれるたびに node を起動して権限を読んでいる
- `tests/delegation-offload.test.mjs` の「100KB の入力を 1 秒以内に処理する」テストは、load average が 26 のときに 1.06 秒で落ちた
- macOS は、書いたばかりのスクリプトを初めて実行するときに検査で 0.1〜1.5 秒かかる。時間制限を試すテストでは、測る前に一度空打ちしている。新しいテストも同じ形にしないと、macOS で不安定になる

## 完了の条件

上の各項目について、直すか、直さないと決めた理由を書いて、この文書から消す。
