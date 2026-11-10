# gh-auth の macOS 対応の残件

gh-auth を macOS に配置した作業（#705、#709、#711、#712）で、直さずに残した点をまとめる。速くするテストの件は `docs/plans/gh-auth-process-test-speed.md` にある。

## Linux での動作を CI で確かめる

4 つの PR は、GitHub Actions の billing の問題で CI が 1 つも起動しないまま、管理者権限で merge した。手元の確認は macOS だけである。

- やること: billing を直した後、master の CI（特に `Tests (unit)` と `test:heavy`）が通るかを見る。落ちたら、Linux の gh-auth のテストから順に直す。
- 終わりの条件: master の CI がすべて通る。

## 1Password を開けないときの案内が macOS でも Linux 向けになる

`home/dot_local/share/gh-auth/ghtkn-unlock.ts` は、`op` を使うときの案内に「Linux の op にサインインする」という英文を出す。macOS でも同じ文が出る。動作には影響しない。

- やること: 案内の文を OS ごとに分ける（`lib/platform.ts` の案内の文と同じ置き場にする）。
- 終わりの条件: macOS で 1Password を開けないとき、案内に「Linux」が出ない。

## 全体の apply の後に MCP の launchd job が外れた

2026-11-10 に会社の Mac で全体の apply をした後、MCP の 3 つの job が launchd に読み込まれていなかった。3 つは context7、drawio、readability である。手で `launchctl bootstrap` して戻した。

- 見立て（未確定）: MCP の読み込み直しの run script（`run_after_reload-mcp-launchd.sh.tmpl`）が原因と見ている。
- この script は、`healthz` に 1 秒で応えない job を `bootout` し、すぐ `bootstrap` する。
- `bootout` は job の終了を待たずに戻るので、終わる途中の job への `bootstrap` が失敗しうる。gh-auth の変更時の run script では、外れるのを待ってから `bootstrap` するように直した。
- やること: 次に全体の apply をするとき、この script の出力に `FAILED` が出るかを見る。出たら、gh-auth と同じく待つ形に直す。
- 終わりの条件: 全体の apply の後に、3 つの job が running である。

## Codex の設定ファイルの差分

`~/.codex/config.toml` に、ChatGPT アプリが書き足した設定（`node_repl` の MCP など）と、chezmoi のソースとの差分があった。apply すると書き足しが消える。

- やること: 書き足しを残すか、ソースに取り込むかを利用者が決める。
- 終わりの条件: `chezmoi status` に `.codex/config.toml` が出ない。
