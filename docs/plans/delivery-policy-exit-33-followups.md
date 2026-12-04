# delivery-policy の exit 33 の残件

PR berlysia/dotfiles-archive#640 で必須 check の失敗を exit 33 に分離し、agent が CI ログから修正する手順を規約に記載した。
以下の点は未決定のまま残している。実害が出た時点で修正するかを判断する。

## 手順の言葉の範囲

- 「既定ブランチの最近の CI」がどこまで遡った実行を指すかを定義していない。古い実行と比較すると、既存の失敗を見誤る可能性がある。
- 1 PR あたり push 2 回までという上限は、同一セッション内でのみカウントする。セッションをまたぐと上限を超えて push しうる。

## 古くなった記述

- `docs/decisions/0058-cli-help-contract.md` の 76 行目では、保護パスを含む PR の `merge` が終了コード 30 で停止すると記載されている。2026-10-31 の ADR-0046 追記以降、この場合は 31 を返す。経緯の記録であるため書き換えるかは未決定である。

## 手元でだけ落ちる heavy のテスト

- 対象は `bun run test:heavy` の「show runs as a process in a git repo with a fake gh first on PATH」である。
- 手元環境では `XDG_RUNTIME_DIR` が未設定のため master でも失敗する（2026-11-07 に確認）。CI では成功している。テスト側で `XDG_RUNTIME_DIR` を用意するか、未設定時にスキップするかを決定する。
