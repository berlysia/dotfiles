# Windows + WSL SSH Agent セットアップ

## 絶対守るべきルール

**SSH Agent は 1 つだけ使用する。併用は禁止。**

## 構成パターン

### パターン A: 1Password を使う（推奨）

```yaml
用途: 開発環境
制約: GUI が必要（CI/cron 不可）

必須設定:
  - 1Password SSH Agent: 有効
  - Windows OpenSSH ssh-agent: 停止・無効化
  - wsl2-ssh-agent: 使用する（必須）
```

```powershell
# Windows OpenSSH ssh-agent を無効化
Stop-Service ssh-agent
Set-Service ssh-agent -StartupType Disabled
```

### パターン B: OpenSSH ssh-agent を使う

```yaml
用途: CI/自動化/非対話環境
制約: 鍵ファイル管理が必要

必須設定:
  - 1Password SSH Agent: 完全に OFF
  - OpenSSH ssh-agent: 有効
  - wsl2-ssh-agent: 使用する（必須）
```

### 併用が必要な場合

```yaml
開発: 1Password（別の鍵）
自動化: OpenSSH ssh-agent（別の鍵）
```

**鍵を完全に分離する。同一の鍵を両方で使わないこと。**

## トラブルシュート

| 症状                            | 原因                   | 対処                     |
| ------------------------------- | ---------------------- | ------------------------ |
| `ssh-add -l` が実行ごとに変わる | Agent 複数起動         | パターン A/B に統一      |
| `git pull` が 30-60秒停止       | Agent 競合             | 上記を確認               |
| 鍵が消えたり現れたりする        | 1Password の統合モード | OpenSSH ssh-agent を停止 |

```powershell
# どのプロセスが ssh-agent を使っているか確認 (Sysinternals Handle が必要)
# https://learn.microsoft.com/ja-jp/sysinternals/downloads/handle
handle.exe -a openssh-ssh-agent
```

## なぜ併用がダメなのか

1Password が OpenSSH ssh-agent と統合されている場合、必要時のみ鍵の追加・削除が行われる。
`wsl2-ssh-agent` 経由で WSL から接続するとこの挙動が外部から露出し、状態が不安定になる。

# Windows Terminal の通知（OSC 777）

WSL の許可待ちトースト通知は、Claude Code 本体が OSC 777 で端末へ出力する（`preferredNotifChannel` は WSL のみ `ghostty`）。OSC 777 を表示できるのは Windows Terminal Preview のみであり、かつ `allowOSC777` を有効にしたプロファイルに限られる。

## 設定

先に Preview の導入と設定を済ませてから、WSL で `chezmoi apply` を実行する。順序が逆だと、`apply` 後に許可待ち通知が表示されない。

1. Windows Terminal Preview をインストールする（`packages.yaml` の winget で導入可能）。
2. Preview の `settings.json`（`%LOCALAPPDATA%\Packages\Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe\LocalState\settings.json`）で、WSL プロファイルのみにフラットなキーを追加する。

```json
{
  "name": "Ubuntu",
  "compatibility.allowOSC777": true
}
```

PowerShell など他のプロファイルや `defaults` には適用しない。

## 通知が出ない条件

- 前面でフォーカスされている現在のペイン
- 前回の通知から 5 秒以内
- tmux 内
- 安定版の Windows Terminal タブ、および `allowOSC777` が設定されていないプロファイル（本体の OSC 777 は無視され、hook は `WT_SESSION` を検知して自身のトーストを抑制する）

## 動作確認方法

Preview の WSL タブ（tmux 外）で以下を実行し、5 秒以内に別ウィンドウを前面へ切り替える。

```sh
sleep 5; printf '\e]777;notify;Claude Code;test\a'
```

hook 発の通知（LLM 判定、StopFailure）は、いずれの端末でも `wsl-notify-send` が出力する。

## なりすましへの注意

`allowOSC777` を有効にしたタブでは、端末へ出力される文字列から任意のタイトル・本文のトースト通知を発行できる。`cat` したファイル、`git log`、`curl` の出力、postinstall スクリプトの出力などでも発生し得る。トーストの内容をそのまま信用せず、実際の操作は端末上で確認する。信頼できない出力は `cat` せず、`-R`/`-r` を付けない `less` または `cat -v` で確認する。
