# gh-auth を macOS にも配置するかを決める

gh-auth は Linux にだけ配置している。`home/.chezmoiignore` の `ne .chezmoi.os "linux"` の節が、Linux 以外では配置から外している。外すのは `.local/share/gh-auth` や `.shell_common/gh_auth_unlock.sh` などである。

そのため macOS の手元では、unit テストのうち次の 2 ファイルを外している。外す宣言は `scripts/run-unit-tests.mjs` の `OS_ONLY` にある。

- `tests/gh-auth-pty-unlock.test.ts`
- `tests/gh-auth-shell.test.mjs`

利用者は 2026-11-09 に、テストの対象 OS を 1 か所で宣言する方針を選んだ。そのとき、macOS にも配置すべき機能かどうかは別に考える、と述べた。この文書はその検討の残件である。

## 決めること

- macOS でも gh-auth の agent（PAT と org の token を持つもの）を使いたいか
- 使うなら、Linux だけに頼っている次の箇所を互換の層へ移す
  - `home/dot_local/share/gh-auth/lib/pty-unlock.ts` が `/proc` から子プロセスを列挙し、開始時刻を読む箇所
  - 同じファイルが util-linux の `script -qec` で pty を割り当てる箇所。BSD の `script` は引数の形が違い、tty の無い標準入力では動かない
  - テストの fake が `setsid` と `/proc/<pid>/{stat,cmdline,environ}` を使う箇所
- 使わないなら、今の `OS_ONLY` の宣言のままでよい。この文書を消す

## 完了の条件

方針が決まり、macOS に配置する場合は、上の 2 つのテストファイルを `OS_ONLY` から外しても、macOS で失敗が 0 件になる。
