# Remote Control の展開で残っている作業

claude と codex の Remote Control を、`rc-sync` で管理する。設定の置き場は `~/.config/rc/` である。

## claude の残りのプロジェクト

- 残りのプロジェクトを `~/.config/rc/claude-projects` に登録して、`rc-sync` を実行する。
  - 未登録: my-secretary、markdown-to-html、my-app（git でない）、pi-sandbox。先にそのディレクトリで `claude` を一度起動して信頼させる
  - 登録の名前 `CPK` と、以前挙げていた `CPK-C108` が同じものかを確かめる
  - 起動後: `rc-sync status`、`journalctl --user -u claude-rc@<name>`、スマホでオンラインを確認する

## ほかのマシンで codex を有効にする

1. `chezmoi apply` を実行する。旧一覧 `~/.config/claude-rc/projects` があれば、apply の最初に `~/.config/rc/claude-projects` へ移る。`rc-sync status` で claude の行が今までどおり出ることを確かめる
2. `~/.codex/app-server-daemon/settings.json` の `remoteControlEnabled` を見る。`true` でなければ、次の手順で daemon が再起動しうるので、使っている codex のセッションを止めてよいときに進める
3. `touch ~/.config/rc/codex` のあと、`rc-sync` を実行する
4. `rc-sync status` の codex の行が `unit=active daemon=running remoteControlEnabled=true` になることを確かめる。`rc-sync restart codex` が出ていれば、その手順で戻す
5. スマホの Codex から接続できることを確かめる。`rc-sync status` は接続の状態を見ない

linger が無効なマシンでは、`rc-sync` が警告を出す。ログオンなしで起動させるには `loginctl enable-linger $USER` を実行する。

## 最終テスト

Windows を再起動し、ログオンしない状態で、claude の各サービスと codex がオンラインになるかを確かめる。
