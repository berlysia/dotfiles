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

## サーバ用の Mac で確かめること

claude、codex、agy は launchd の job として稼働している。仕組みとログの場所は `rc-sync --help` にある。次の 2 つは確かめていない。

- スマートフォンなどから、claude の各プロジェクト、codex、agy に接続できること。`rc-sync status` は接続状態までは確認しない
- 再起動してディスクのロックを解いた後、画面にログインしない状態で SSH から `rc-sync status` を実行し、claude と codex が `active` になること。claude の認証情報をこの状態で読めるかも、ここで分かる。agy は画面にログインしている間だけ存在する `gui` ドメインに自分の job を登録するため、ログインするまで動かない見込みである

## 最終テスト

Windows を再起動し、ログオンしていない状態で claude の各サービスと codex がオンラインになることを確認する。
