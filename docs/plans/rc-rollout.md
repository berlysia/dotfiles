# Remote Control の展開で残っている作業

claude と codex の Remote Control を `rc-sync` で管理する。設定の配置先は `~/.config/rc/` である。

## claude の残りのプロジェクト

- 残りのプロジェクトを `~/.config/rc/claude-projects` に登録して、`rc-sync` を実行する。
  - 未登録: my-secretary、markdown-to-html、my-app（git でない）、pi-sandbox。先に各ディレクトリで `claude` を一度起動して信頼させる
  - 登録名 `CPK` と、以前挙げていた `CPK-C108` が同一プロジェクトか確認する
  - 起動後: `rc-sync status`、`journalctl --user -u claude-rc@<name>`、およびスマートフォン側でオンライン状態を確認する

## ほかのマシンで codex を有効にする

1. `chezmoi apply` を実行する。旧一覧 `~/.config/claude-rc/projects` が存在する場合、apply の冒頭で `~/.config/rc/claude-projects` へ移行される。`rc-sync status` で claude の行が従来どおり表示されることを確認する
2. `~/.codex/app-server-daemon/settings.json` の `remoteControlEnabled` を確認する。`true` でなければ次手順で daemon が再起動する可能性があるため、使用中の codex セッションを停止してよいタイミングで進める
3. `touch ~/.config/rc/codex` を実行した後、`rc-sync` を実行する
4. `rc-sync status` の codex 行が `unit=active daemon=running remoteControlEnabled=true` になることを確認する。`rc-sync restart codex` が表示されていれば、その手順に従って復旧する
5. スマートフォンの Codex から接続できることを確認する。`rc-sync status` は接続状態までは確認しない

linger が無効なマシンでは `rc-sync` が警告を出力する。ログオンなしで起動させるには `loginctl enable-linger $USER` を実行する。

## ほかのマシンで agy を有効にする

agy の daemon は、agy にログインしている Google アカウントからの操作を、ログアウト後も受け付ける。これを許可するマシンだけで次の手順を行う。

1. `agy` を一度起動してログインする
2. `touch ~/.config/rc/agy` を実行した後、`rc-sync` を実行する。未登録なら `register: agy` と表示され、`agy remote-control start` が自動起動を登録する
3. `rc-sync status` の agy 行が `unit=active enabled=enabled` になることを確認する
4. `agy remote-control status` に表示されるインスタンス名を、https://antigravity.google.com で確認する

## サーバ用の Mac で有効にする

macOS では `rc-sync` が launchd の job を登録する。仕組みとログの場所は `rc-sync --help` にある。

1. 本体 checkout を更新して `chezmoi apply` を実行し、`~/.config/rc/launchd-domain` が `user` になっていることを確認する
2. 登録するプロジェクトを決め、各ディレクトリで `claude` を一度起動して信頼させる。`~/.config/rc/claude-projects` に書いて `rc-sync` を実行し、`rc-sync status` が `active` になることを確認する
3. codex は、上の「ほかのマシンで codex を有効にする」の 2 から 5 を行う。`remoteControlEnabled` の記録がないため、動いている daemon が再起動する可能性がある
4. agy は、上の「ほかのマシンで agy を有効にする」を行う。登録後に `~/Library/LaunchAgents/com.antigravity.remote-control.plist` があることを確認する。この名前は agy のバイナリにある文字列からの推定で、違っていれば `rc-sync` の `agy_label` を直す。直すまでは、`rc-sync` のたびに agy が登録し直される
5. 再起動してディスクのロックを解く。画面のログインはせず、SSH から `rc-sync status` を確認する。claude と agy の認証情報をこの状態で読めるかは確かめていない

## 最終テスト

Windows を再起動し、ログオンしていない状態で claude の各サービスと codex がオンラインになることを確認する。
