# クラウド開発機：Oracle Cloud の常設 VM と GitHub Codespaces

手元端末の資源を使わずに、Claude Code・Codex・agy と hooks をクラウドで無料範囲内に動かす手順である。

- **常設の VM**: Oracle Cloud Always Free の Arm 機（A1.Flex、2 OCPU・12GB、Ubuntu 24.04 aarch64）。chezmoi のデータは `cloud_dev = "vm"`。
- **Codespaces**: 無料枠の範囲で補助に使う。chezmoi のデータは `cloud_dev = "codespaces"`。

判定は `home/.chezmoi.toml.tmpl` が行う。`/etc/cloud-dev`（cloud-init が作成）があれば `vm`、環境変数 `CODESPACES=true` なら `codespaces` になる。

## 1. 守っていること

- 外部からの受信はすべて閉じる。接続は Tailscale のみに限定し、VM 送信元の tailnet 通信も許可しない。外向き通信は制限しない。
- VM に 1Password と `op` を置かない。秘密は手元の `op` で解決し、`cloud-dev secrets push` で VM へ書く。
- VM の GitHub 操作は専用の GitHub App で行い、本人トークンは置かない。master の ruleset は管理者迂回を許すため、本人トークン漏えい時に直接 push され得る。App は迂回できないため、既定ブランチの更新が必ず PR を通る。
- sshd はエージェント転送を拒否する。macOS の tailnet-ssh が Linux へ 1Password エージェントを転送しても VM からは使えない。
- VM の commit は App の bot が作者になり、署名しない。

## 2. Oracle Cloud の VM を作る

1. Oracle Cloud アカウントを作る。Always Free 超過時の課金を防ぐため有料プラン（Pay As You Go）には上げない。
2. ホームリージョンを選ぶ（変更不可。Always Free の A1 はホームリージョンにしか作れない）。近さ（東京・大阪）と A1 の空きやすさで決める。
3. VCN とサブネットを作り、セキュリティリストの受信規則をすべて消す（既定の 22 番 `0.0.0.0/0` を削除）。送信規則は全許可のままでよい。
4. Tailscale 管理画面で次を用意する。
   - ポリシー：`tagOwners` に `tag:cloud-dev` を定義し、既定の全許可（`*:*`）を外す。手元端末どうしと「手元端末 → `tag:cloud-dev`」のみ許可する（`tag:cloud-dev` 送信元は書かない）。
   - 参加用キー：1 回限り、事前承認、タグ `tag:cloud-dev`、期限 1 時間。
5. インスタンスを作成する。シェイプは `VM.Standard.A1.Flex`（2 OCPU・12GB）、イメージは Ubuntu 24.04（aarch64）を選ぶ。ブートボリュームは 100GB 程度（Always Free は合計 200GB まで）とし、緊急接続用に手元の SSH 公開鍵を登録する。
6. cloud-init スクリプトに `cloud-dev/cloud-init.yaml` を貼り、`__TAILSCALE_AUTHKEY__` を手順 4 のキーへ置き換える。
7. 作成後、インスタンス詳細でレガシーメタデータ（IMDS v1）を無効化し、数分後に Tailscale 管理画面で VM の出現を確認する。

容量不足（Out of host capacity）で失敗する場合は時間を置いてやり直す。参加用キーの期限（1 時間）が切れたら再発行する。

### Tailscale に参加できなかったときの復旧手順と確認

パスワード未設定のためシリアルコンソールからは入れない。セキュリティリストへ手元グローバル IP から 22 番の受信を一時追加する。登録鍵で `ssh ubuntu@<パブリック IP>` して `sudo tailscale up` を実行する（ログは `/var/log/cloud-dev-init.log`）。完了後に受信規則を消す。

確認事項は以下の 3 点である。

- 手元から `ssh ubuntu@<VM の tailnet 名>` で入れる。
- VM から手元端末へ `tailscale ping` と `ssh` が通らない。
- `systemctl --user status` がログアウト後も動く（linger）。

## 3. GitHub App を作る

1. GitHub の Settings → Developer settings → GitHub Apps で private の App を作る（Webhook は無効）。
2. Repository permissions は Contents と Pull requests を Read and write、Metadata を Read-only にする。Workflows や Administration など他は付けない。
3. 利用するリポジトリと chezmoi の external（private-skills・quipu・casm）を選んでインストールする。
4. 秘密鍵（`.pem`）を作成して 1Password に保存し、同じ項目に次の 2 つも入れる。
   - `github-app.env`: `APP_ID=<App ID>` と `INSTALLATION_ID=<インストール ID>` の 2 行。
   - `gitconfig`: bot を作者にする設定（ユーザー ID は `gh api /users/<App の slug>%5Bbot%5D --jq .id` で取得）。
     ```
     [user]
         name = <App の slug>[bot]
         email = <bot のユーザー ID>+<App の slug>[bot]@users.noreply.github.com
     ```
5. private-skills・quipu・casm の既定ブランチに PR 必須の ruleset を追加する（迂回は管理者のみ。dotfiles は設定済み）。

## 4. VM の初回セットアップ

1. 手元に `~/.config/cloud-dev/secrets` を作成する（Git 管理外）。1 行に `<VM 上のファイル名> <op の参照>` を書く。
   ```
   github-app.pem op://<保管庫>/<項目>/<秘密鍵のフィールド>
   github-app.env op://<保管庫>/<項目>/github-app.env
   gitconfig op://<保管庫>/<項目>/gitconfig
   ```
2. 手元で `cloud-dev secrets push <VM の tailnet 名>` を実行する。値は VM の `~/.config/cloud-dev/` に `0600` で書かれ、引数や画面に出ない。
3. VM で dotfiles を入れる。external の clone より先に資格情報ヘルパーを置くため 2 回に分けて `apply` する。
   ```sh
   chezmoi init berlysia/dotfiles
   mkdir -p ~/.local/bin
   chezmoi apply ~/.local/bin/cloud-dev-gh-token ~/.gitconfig
   chezmoi apply
   ```
4. 新しいシェルで `gh api /installation/repositories --jq '.repositories[].full_name'` を実行し、App トークンを確認する。
5. `gh api repos/berlysia/<リポジトリ>/rules/branches/<既定ブランチ>` で PR 必須規則と App の迂回不可を確認する。既定ブランチへの試験的な push は行わない。
6. Claude Code・Codex・agy にログインする（表示された URL を手元ブラウザで開く）。Remote Control を使う場合は `~/.config/rc/claude-projects` を書いて `rc-sync` を実行する。

## 5. Codespaces

1. GitHub の Settings → Codespaces で Dotfiles に `berlysia/dotfiles` を指定し自動導入を有効にする。作成ごとに `install.sh` が版固定・チェックサム照合で chezmoi を入れて apply する。
2. Settings → Billing で Codespaces 予算を `$0` に設定する。
3. agent-vm と同じ許可リスト対象のみ配置される。private external（private-skills・quipu・casm）は入らず、APM 失敗は警告で終わる。Claude Code・Codex は作成ごとにログインする。

## 6. 侵害時の失効と運用上の注意

VM 乗っ取りのおそれがある場合は、次をすべて失効させる。

- GitHub App の秘密鍵（削除・再作成し 1Password を更新）
- Claude Code・Codex・agy のログインセッションと claude.ai の Remote Control 端末
- Tailscale の VM ノードと、`secrets` で送った他の API キー

運用上の注意点は以下の 2 点である。

- Oracle は Always Free インスタンスを 7 日間 CPU（95 パーセンタイル）・ネットワーク・メモリすべて 20% 未満で回収し得る。停止時はコンソールから起動する（ディスクは残る。負荷偽装はしない）。
- Always Free 枠は 2026-06 に 2 OCPU・12GB へ縮小した。使えなくなったら別 VM へ移る（`/etc/cloud-dev` を置けば同じ設定を使える）。
