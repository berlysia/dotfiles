# Windows + WSL SSH Agent セットアップ

**SSH Agent は 1 つだけ使用する。併用は禁止。**

## 構成パターン

どのパターンでも `wsl2-ssh-agent` を使用する（必須）。

| パターン           | 用途             | 1Password Agent | OpenSSH Agent    | 制約・条件                      |
| ------------------ | ---------------- | --------------- | ---------------- | ------------------------------- |
| パターン A（推奨） | 開発環境         | 有効            | 停止・無効化     | GUI が必要（CI と cron は不可） |
| パターン B         | 非対話・自動化   | 完全に OFF      | 有効             | 鍵ファイル管理が必要            |
| 併用               | 開発と自動化分離 | 開発用の鍵のみ  | 自動化用の鍵のみ | 同一の鍵を両方で使わない        |

パターン A では Windows の OpenSSH ssh-agent を無効化する。

```powershell
Stop-Service ssh-agent
Set-Service ssh-agent -StartupType Disabled
```

1Password が OpenSSH ssh-agent と統合されている場合、必要時のみ鍵の追加と削除が行われる。
`wsl2-ssh-agent` 経由で WSL から接続するとこの挙動が外部へ露出し、状態が不安定になるため併用は避ける。

## トラブルシュート

| 症状                            | 原因                   | 対処                     |
| ------------------------------- | ---------------------- | ------------------------ |
| `ssh-add -l` が実行ごとに変わる | Agent 複数起動         | パターン A か B に統一   |
| `git pull` が 30-60 秒停止      | Agent 競合             | 上記を確認               |
| 鍵が消えたり現れたりする        | 1Password の統合モード | OpenSSH ssh-agent を停止 |

```powershell
# どのプロセスが ssh-agent を使っているか確認（Sysinternals Handle が必要）
# https://learn.microsoft.com/ja-jp/sysinternals/downloads/handle
handle.exe -a openssh-ssh-agent
```

## Windows Terminal の通知（OSC 777）

WSL の許可待ちトースト通知は Claude Code 本体が OSC 777 で出力する（`preferredNotifChannel` は WSL のみ `ghostty`）。
表示できるのは Windows Terminal Preview かつ `allowOSC777` 有効なプロファイルに限られる。

### 設定

先に Preview の導入と設定を済ませてから、WSL で `chezmoi apply` を実行する（順序が逆だと許可待ち通知が出ない）。

1. Windows Terminal Preview をインストールする（[`home/.chezmoidata/packages.yaml`](home/.chezmoidata/packages.yaml) の winget で導入できる）。
2. Preview の `settings.json` で、WSL プロファイルのみにフラットなキーを追加する（PowerShell 等や `defaults` には付けない）。
   - `%LOCALAPPDATA%\Packages\Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe\LocalState\settings.json`

```json
{
  "name": "Ubuntu",
  "compatibility.allowOSC777": true
}
```

### 通知が出ない条件

- 前面でフォーカスされている現在のペイン
- 前回の通知から 5 秒以内、または tmux 内
- 安定版の Windows Terminal タブ、または `allowOSC777` 未設定のプロファイル。本体の OSC 777 は無視され、hook は `WT_SESSION` を検知して自身のトーストを抑制する。

### 動作確認と注意

Preview の WSL タブ（tmux 外）で次を実行し、5 秒以内に別ウィンドウを前面へ切り替える。hook 発の通知（LLM 判定、StopFailure）は、いずれの端末でも `wsl-notify-send` が出力する。

```sh
sleep 5; printf '\e]777;notify;Claude Code;test\a'
```

`allowOSC777` 有効タブでは端末出力（`cat`、`git log`、`curl`、postinstall 出力等）から任意のタイトルと本文のトースト通知を発行できる。内容をそのまま信用せず端末上で確認し、信頼できない出力は `-R` と `-r` を付けない `less` または `cat -v` で見る。
