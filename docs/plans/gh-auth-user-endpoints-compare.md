# gh-auth: `user/orgs` と `user/repos` を PAT と App のトークンで比べる

ADR-0077 の R1 で、名指しのない読み取りを App のトークンに回した。`user/orgs` と `user/repos` は、PAT で読むより結果が少なくなりうる。比べるには org agent のアンロックが要るので、まだ比べていない。

## やること

1. Claude Code の外のターミナルで `ghk unlock mine` と `ghk unlock org` を実行する。
2. `user/orgs` と `user/repos` を、PAT と App のトークンでそれぞれ全ページ取得し、id の集合の差を出す。トークンの値は画面とファイルに出さない。
3. 差が無ければ、この文書を消す。
4. 差があれば、App のトークンで見えない項目を書き、振り分けを変えるかを利用者が決める。変えるなら別の作業として扱う。
