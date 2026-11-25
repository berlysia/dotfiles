# OpenCode の常駐 service と設定読み込み元の確認

## 観察（2026-11-06、opencode.log の UTC 時刻）

- 10:18:27 に `opencode debug config` が応答しない既存 service を検出し、`opencode serve --service` を起動した。service の環境変数は `XDG_CONFIG_HOME=/tmp/t0-probe-bMDQ` だった。
- 10:20:50 と 10:21:00 に `opencode run --standalone` を実行した。この際は service に接続せず、実行ごとに `opencode serve --stdio --port 0` を起動し、終了後に子プロセスへ SIGTERM を送信した。
- 2026-11-06 の閉じ込め確認の 1 回目では、`debug config` が残存していた service の設定を返したため、static 確認は「想定外の読み込み元: directory /tmp/t0-probe-bMDQ/opencode」で停止した。ユーザーの了承を得て service を停止すると、読み込み元は通常の 2 つに戻った。

## 分かったこと

offload と containment でモデルを呼び出す処理は `--standalone` を使用するため、残存 service の環境変数には左右されない。
一方、読み込み元の確認は `debug config` で行う。これは service を起動するか既存 service に接続するため、別の環境変数で起動した service が残っていると、`--standalone` 実行時とは異なる設定を返す。
想定外の設定ディレクトリが返った場合はその結果を拒否する。
`debug config` が返すのは service の設定であり、`--standalone` の実行時設定と同一値かは未確認である。
通常の `~/.config/opencode` で service が起動している場合は読み込み元が一致する。

## 残っていること

読み込み元の確認方法が、`--standalone` と同じ設定を取得できるかは未確認である。

## 決める前に確かめること

OpenCode v2.2.0 の `debug config` に、service へ接続せず `--standalone` 相当の設定を取得する方法があるか確認する。
方法がなければ、現行の取得方法を既知の限界として残すか判断する。
なお、一時設定で OpenCode を実行する際は、終了後に service を停止するか `--standalone` のみを使用する。
