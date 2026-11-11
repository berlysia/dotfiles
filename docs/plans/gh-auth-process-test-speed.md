# macOS の unit でも gh-auth の process テストを走らせる

gh-auth の process を起動するテスト 10 本は、macOS でも失敗が 0 件だった。それでも `scripts/os-only-tests.mjs` で Linux 専用にしている。macOS の unit に戻すと、全体が上限 60 秒を超えるからである。

## 対象

- `tests/gh-auth-ghk.test.mjs`、`tests/gh-auth-ghk-{lock,mine-lock,status,token}.test.mjs`
- `tests/gh-auth-ghtkn-{onepassword,pat,unlock}.test.mjs`
- `tests/gh-auth-unlock-org.test.ts`、`tests/gh-auth-unlock-org-process.test.ts`

## 計測（macOS、ほかの重い処理なし）

- 2026-11-10: 10 本を unit に入れると全体が 88 秒。
- 2026-11-11: 待ちの注入と偽物の使い回しで、各ファイルを単独で流す時間は 1.5 秒以下になった（変更前は 4〜24 秒）。
- 2026-11-11: それでも unit に戻すと、全体は 61〜64 秒になった。外すと 42〜51 秒。

## やること

- 全体の時間は、同時に走るテストの総量で延びている（どのファイルも単独では速い）。テストの数か起動の回数を減らす。
- macOS で同時に走らせるファイルの数を増やす案は、tailnet-ssh の鍵の登録のテストが lock を取り合って止まったので採らない（2026-11-11）。

## 終わりの条件

`OS_ONLY` に gh-auth の項目が無く、macOS の `bun run test` が 3 回の中央値で 60 秒以下、最大も 60 秒以下。
