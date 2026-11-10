# macOS の unit でも gh-auth の process テストを走らせる

gh-auth の process を起動するテスト 9 本は、macOS でも失敗が 0 件だった。それでも `scripts/os-only-tests.mjs` で Linux 専用にしている。macOS の unit に入れると全体が 88 秒になり、unit の上限 60 秒を超えるからである（2026-11-10 の計測。外すと 58 秒）。

## 対象

- `tests/gh-auth-ghk.test.mjs`、`tests/gh-auth-ghk-{lock,mine-lock,status,token}.test.mjs`
- `tests/gh-auth-ghtkn-{onepassword,pat,unlock}.test.mjs`
- `tests/gh-auth-unlock-org.test.ts`

## 計測（macOS、1 回目、ファイル分割の後）

- 「ghk unlock mine with a 1Password item」: 43 秒
- 「PAT loading on every successful mine exit」: 33 秒
- 「ghk unlock org」: 27 秒
- 「ghk lock」: 21 秒
- 遅いテストの例: 「when the refresh fails」7.6 秒、「ghk lock org while an unlock holds org.lock exits 9」7.1 秒。lock の待ち（`GH_AUTH_LOCK_WAIT_SECONDS`）と process の起動が多い

## やること

- 実時間の待ちを、注入する短い timeout か偽の時計に置き換える。
- 起動しなくても確かめられる分岐は、関数を直接呼ぶテストに移す。各 entrypoint の起動テストは 1 本ずつ残す。
- 1 本 1 秒（process を起動するテスト）の上限に収まったファイルから、`OS_ONLY` の項目を外す。

## 終わりの条件

`OS_ONLY` に gh-auth の項目が無く、macOS の `bun run test` が 3 回の中央値で 60 秒以下。
