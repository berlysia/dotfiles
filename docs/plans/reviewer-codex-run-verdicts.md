# reviewer-codex-run が失敗したとき、本文が出力に残らない

`reviewer-codex-run.ts` は、回答の検証に失敗すると `reviewed-by: codex failed` と `reason:` の 2 行のみを返す。Codex が生成した本文は出力に含まれない。解消したら、このファイルを削除する。

## 状態

未着手。出どころ: dotfiles-feedback 20261030T050223Z-afa386a3ca0e。

## 分かっていること

- 2026-10-30 の plan-1 の Round 7 で、Codex の reviewer 4 名が `reason: multiple-verdicts` で終了した。本文には指摘と判定がそろっていた。
- このときは haiku の中継が本文末尾を返したため、メインループは内容を利用できた。中継が返さなければ指摘は失われていた。
- 同じ値の判定行が複数存在しても成功とする修正は完了している。値が食い違う回答と、判定行で終わらない回答は現在も失敗となる。

## 再開するときの手順

1. 失敗時にも、本文の末尾を所定の区切りで標準出力に含める。
2. 標準出力の形式が変わるため、reviewer 定義の中継指示と標準出力の読み取り側を先に確認する。読み取り側は `reviewer-run.ts`、`reviewer-run-recorder`、delegation の capture である。
