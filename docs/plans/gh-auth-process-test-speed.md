# macOS の unit でも gh-auth の process テストを走らせる

gh-auth の process 起動テスト 10 本は、macOS でも失敗 0 件だった。それでも `scripts/os-only-tests.mjs` で Linux 専用にしているのは、macOS の unit に戻すと全体の実行時間が上限 60 秒を超えるためである。

## 対象

- `tests/gh-auth-ghk.test.mjs`、`tests/gh-auth-ghk-{lock,mine-lock,status,token}.test.mjs`
- `tests/gh-auth-ghtkn-{onepassword,pat,unlock}.test.mjs`
- `tests/gh-auth-unlock-org.test.ts`、`tests/gh-auth-unlock-org-process.test.ts`

## 計測（macOS、ほかの重い処理なし）

- 2026-11-10: 10 本を unit に含めると全体で 88 秒。
- 2026-11-11: 待ちの注入とモックの再利用により、各ファイル単体の実行時間は 1.5 秒以下になった（変更前は 4〜24 秒）。
- 2026-11-11: それでも unit に戻すと全体は 61〜64 秒となった。除外すると 42〜51 秒である。

## やること

- 全体の実行時間は同時実行されるテストの総量によって延びている（いずれのファイルも単体では高速である）。テスト数またはプロセス起動回数を削減する。
- macOS で同時実行するファイル数を増やす案は、tailnet-ssh の鍵登録テストが lock を取り合って停止したため却下した（2026-11-11）。

## 終わりの条件

`OS_ONLY` に gh-auth の項目がなく、macOS の `bun run test` が 3 回の中央値で 60 秒以下、かつ最大値も 60 秒以下である。
