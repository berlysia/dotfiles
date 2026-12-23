# torifune 端末デーモンの残件

dotfiles が配置する torifune 端末デーモンについて、残りの作業と必要になったときの手順をまとめる。対象は `.chezmoitemplates/torifune-device-enabled` が `true` を返す機械である。デーモンのサービスまで dotfiles が配置するのは、`torifune-device-service` も `true` を返す機械に限る。torifune の `setup install --harness none` でサービスだけを入れた機械では、dotfiles は hook・MCP・adapter の登録だけを受け持つ。

## torifune を更新した後の再起動

`~/workspace/torifune` を `git pull` しても、動いているデーモンは古いコードのままである。plist と unit の本文は checkout のパスしか持たないため、更新しても `chezmoi apply` の再起動スクリプトは走らない。更新したら次を実行する。

- macOS: `launchctl kickstart -k <domain>/$(id -u)/com.berlysia.torifune-device`
- Linux: `systemctl --user restart torifune-device.service`

`<domain>` には `.chezmoitemplates/gh-auth-launchd-domain` が返す値を入れる。

続けて `device status` が応答することと、各ハーネスで `[torifune:local-inbox]` を受け取れることを確かめる。torifune 側で hook の契約が変わっても、dotfiles のテストでは気づけない。契約とは、adapter ID の検査、`registrationId` の冪等性、hook のイベントを指す。この確認が唯一の見張りになる。

## 条件が外れた機械から撤去する

`torifune-device-service` が後から `true` でなくなっても、配置済みの plist と unit は残り、デーモンは動き続ける。torifune setup を実行して `manifest.json` ができた場合や、checkout を消した場合がこれにあたる。macOS で setup に切り替えたときは、下の `bootout` と plist の削除だけを行う。残すと、次のログインで 2 つのデーモンが起動する。Linux では setup の unit も同じ名前 `torifune-device.service` なので、下の `disable` と unit の削除は行わない。残りの記述は、`torifune-device-enabled` も外れた機械を対象とする。`~/.claude.json` の MCP も、スクリプトが既存の server を消さないので残る。hook と、Codex・agy の MCP は次の apply で消える。

自動では撤去しない。必要になったら次を実行する。

- macOS: `launchctl bootout <domain>/$(id -u)/com.berlysia.torifune-device` を実行し、plist を消す
- Linux: `systemctl --user disable --now torifune-device.service` を実行し、unit を消す
- `~/.claude.json` の `mcpServers.torifune` を消す
- 登録済みの adapter を止めるには、`device adapter update <id> --json` に `{"enabled":false}` を渡す

## adapter ID が変わるとき

adapter ID は `sha256("torifune-adapter/v1/<hostname>/<kind>")` から作る。ホスト名か式を変えると新しい ID で登録され、古い adapter は台帳に残る。古いものは `device adapter list` で探し、`{"enabled":false}` で止める。

## もう一台の Linux 機に配置する

macOS の機械では、配置と 3 つのハーネスでの受け渡しを確かめた。もう一台の private な Linux 機には、まだ配置していない。その機械で `chezmoi apply` を実行し、次を確かめる。

- `systemctl --user status torifune-device.service` が動いている
- `device adapter list` に claude、codex、agy の 3 つがある
- 各ハーネスで新しいセッションを立て、別のセッションから送ったメッセージが会話に入る

## Linux の linger

Linux の user service は、linger が無効だとログアウトで止まる。apply では変えない。`loginctl show-user $USER -p Linger` が `no` なら `loginctl enable-linger` を検討する。

## 実行ファイルを置き換えたときの警告

同じ adapter ID に別の実行ファイルが登録されていると、登録スクリプトは `update` で置き換えて警告を出す。警告に出るのは新しいパスだけである。古いパスを出すには `device adapter list` の出力を読まなければならず、スクリプトの依存も増える。古いパスを要する場面が出たら足す。

## `.gitconfig` の衝突で apply が後段のスクリプトを飛ばす

hk の導入スクリプトは、apply のたびに `.gitconfig` へ hook の設定を書き足す。そのため次の apply で、chezmoi は `.gitconfig` が「前回書き込んだ後で変更された」と判定し、上書きするかを尋ねる。端末が無いと、apply はこの質問で止まるか、後段の `run_after_` スクリプトを飛ばして終わる。adapter の登録もこの後段にある。

端末の無いところで apply するときは、`printf 's\n' | chezmoi apply --no-tty` で `.gitconfig` を残す。この質問を出さなくする方法は 2 つある。hk が書き足す設定を chezmoi の管理する `.gitconfig` に含める方法と、hk の書き込み先を別のファイルにする方法である。

## ハーネスが hook の出力を捨てても accepted と記録される

torifune のデーモンは、hook が出力を返した時点で配送を `accepted` と記録する。ハーネスが出力の形を受け付けずに捨てても、デーモンの記録は成功のままである。Antigravity 向けの出力の形を誤っていたときも、デーモンの記録は成功だった。誤りに気づけたのは、Antigravity のログ（`~/.gemini/antigravity-cli/log/`）に読めなかった記録が残っていたからである。

ハーネスを更新した後に差し込みが止まったように見えたら、デーモンの記録ではなく各ハーネスのログを読む。直すなら torifune 側で、ハーネスが出力を受け付けたかを確かめる手段を足す。
