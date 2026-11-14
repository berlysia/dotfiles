# reviewer-codex-run が失敗したとき、本文が出力に残らない

`reviewer-codex-run.ts` は、回答の検証に失敗すると `reviewed-by: codex failed` と `reason:` の 2 行だけを返す。Codex が書いた本文は出力に含まれない。片付いたら、このファイルを消す。

## 状態

未着手。出どころ: dotfiles-feedback 20261030T050223Z-afa386a3ca0e。

## 分かっていること

- 2026-10-30 の plan-1 の Round 7 で、Codex の reviewer 4 名が `reason: multiple-verdicts` で終わった。本文には指摘と判定がそろっていた。
- このときは haiku の中継が本文の末尾を返したので、メインループは中身を使えた。中継が返さなければ、指摘は失われていた。
- 同じ値の判定の行が複数あっても成功にする修正は済んでいる。値が食い違う回答と、判定の行で終わらない回答は、今も失敗になる。

## 再開するときの手順

1. 失敗のときも、本文の末尾を決まった区切りで標準出力に含める。
2. 標準出力の形が変わるので、reviewer 定義の中継の指示と、標準出力を読む側を先に確かめる。読む側は `reviewer-run.ts`、`reviewer-run-recorder`、delegation の capture である。
