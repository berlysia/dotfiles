# gh-auth の macOS 対応の残件

gh-auth を macOS に配置した作業（#705、#709、#711、#712）で、直さずに残した点をまとめる。速くするテストの件は `docs/plans/gh-auth-process-test-speed.md` にある。

## Linux での動作を CI で確かめる

4 つの PR は、GitHub Actions の billing の問題で CI が 1 つも起動しないまま、管理者権限で merge した。手元の確認は macOS だけである。

- やること: billing を直した後、master の CI（特に `Tests (unit)` と `test:heavy`）が通るかを見る。落ちたら、Linux の gh-auth のテストから順に直す。
- 終わりの条件: master の CI がすべて通る。
