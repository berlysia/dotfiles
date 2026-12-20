# torifune 端末デーモンの残件

dotfiles が配置する torifune 端末デーモンについて、残りの作業と必要になったときの手順をまとめる。対象は `.chezmoitemplates/torifune-device-enabled` が `true` を返す機械である。

## torifune を更新した後の再起動

`~/workspace/torifune` を `git pull` しても、動いているデーモンは古いコードのままである。plist と unit の本文は checkout のパスしか持たないため、更新しても `chezmoi apply` の再起動スクリプトは走らない。更新したら次を実行する。

- macOS: `launchctl kickstart -k <domain>/$(id -u)/com.berlysia.torifune-device`
- Linux: `systemctl --user restart torifune-device.service`

`<domain>` には `.chezmoitemplates/gh-auth-launchd-domain` が返す値を入れる。

続けて `device status` が応答することと、各ハーネスで `[torifune:local-inbox]` を受け取れることを確かめる。torifune 側で hook の契約が変わっても、dotfiles のテストでは気づけない。契約とは、adapter ID の検査、`registrationId` の冪等性、hook のイベントを指す。この確認が唯一の見張りになる。

## 条件が外れた機械から撤去する

`torifune-device-enabled` が後から `true` でなくなっても、配置済みの plist と unit は残り、デーモンは動き続ける。torifune setup を実行して `manifest.json` ができた場合や、checkout を消した場合がこれにあたる。`~/.claude.json` の MCP も、スクリプトが既存の server を消さないので残る。hook と、Codex・agy の MCP は次の apply で消える。

自動では撤去しない。必要になったら次を実行する。

- macOS: `launchctl bootout <domain>/$(id -u)/com.berlysia.torifune-device` を実行し、plist を消す
- Linux: `systemctl --user disable --now torifune-device.service` を実行し、unit を消す
- `~/.claude.json` の `mcpServers.torifune` を消す
- 登録済みの adapter を止めるには、`device adapter update <id> --json` に `{"enabled":false}` を渡す

## adapter ID が変わるとき

adapter ID は `sha256("torifune-adapter/v1/<hostname>/<kind>")` から作る。ホスト名か式を変えると新しい ID で登録され、古い adapter は台帳に残る。古いものは `device adapter list` で探し、`{"enabled":false}` で止める。

## Linux の linger

Linux の user service は、linger が無効だとログアウトで止まる。apply では変えない。`loginctl show-user $USER -p Linger` が `no` なら `loginctl enable-linger` を検討する。

## 実行ファイルを置き換えたときの警告

同じ adapter ID に別の実行ファイルが登録されていると、登録スクリプトは `update` で置き換えて警告を出す。警告に出るのは新しいパスだけである。古いパスを出すには `device adapter list` の出力を読まなければならず、スクリプトの依存も増える。古いパスを要する場面が出たら足す。

## casm スキルの記述

`.skills/casm/SKILL.md` には「macOS の `agy` は `--read-only` だけが動く」とある。casm は macOS の agy の書き込みにも対応したので、casm の README と照合して直す。
