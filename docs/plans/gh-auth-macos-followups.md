# gh-auth の macOS 対応の残件

gh-auth を macOS に配置した作業（berlysia/dotfiles-archive#705、berlysia/dotfiles-archive#709、berlysia/dotfiles-archive#711、berlysia/dotfiles-archive#712）において、修正を見送って残した項目をまとめる。テスト高速化の件は `docs/plans/gh-auth-process-test-speed.md` に記載している。

## Linux での動作を CI で確かめる

4 つの PR は、GitHub Actions の billing の問題により CI が 1 つも起動しないまま管理者権限で merge した。ローカルでの確認は macOS のみである。

- やること: billing の問題を解消した後、master の CI（特に `Tests (unit)` と `test:heavy`）が通るかを確認する。失敗した場合は、Linux の gh-auth テストから順に修正する。
- 完了条件: master の CI がすべて成功すること。
