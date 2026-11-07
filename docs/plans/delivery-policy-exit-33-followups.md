# delivery-policy の exit 33 の残件

PR #640 で、必須 check の失敗を exit 33 に分け、agent が CI のログから直す手順を規約に書いた。
次の点は決めずに残した。実害が出たら、その時点で直すかを決める。

## 手順の言葉の範囲

- 「既定ブランチの最近の CI」が、どこまでさかのぼった実行を指すかを決めていない。古い実行と比べると、既存の失敗を見誤りうる。
- 1 PR につき push 2 回までという上限は、同じセッションの中でしか数えない。セッションをまたぐと、上限を超えて push しうる。

## 古くなった記述

- `docs/decisions/0058-cli-help-contract.md` の 76 行目は、保護パスを含む PR では `merge` が終了コード 30 で止まると書いている。2026-10-31 の ADR-0046 の追記から、この場合は 31 を返す。経緯の記録なので書き換えるかは決めていない。

## 手元でだけ落ちる heavy のテスト

- 対象は `bun run test:heavy` の「show runs as a process in a git repo with a fake gh first on PATH」である。
- 手元で `XDG_RUNTIME_DIR` が未設定なため、master でも落ちる（2026-11-07 に確認）。CI では通っている。テストが `XDG_RUNTIME_DIR` を自分で用意するか、未設定なら飛ばすかを決める。
