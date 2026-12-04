# クラウド開発機：Oracle Cloud の常設 VM と GitHub Codespaces

手元の端末の資源を使わずに、Claude Code・Codex・agy と hooks をクラウドで動かすための手順である。費用は無料の範囲に収める。

- **常設の VM**：Oracle Cloud Always Free の Arm 機（A1.Flex、2 OCPU・12GB、Ubuntu 24.04 aarch64）。chezmoi のデータは `cloud_dev = "vm"`。
- **Codespaces**：無料枠の範囲で補助に使う。chezmoi のデータは `cloud_dev = "codespaces"`。

判定は `home/.chezmoi.toml.tmpl` が行う。`/etc/cloud-dev`（cloud-init が書く）があれば `vm`、環境変数 `CODESPACES=true` なら `codespaces` になる。

## 1. 守っていること

- 外からの受信はすべて閉じる。入口は Tailscale だけで、VM を送信元とする tailnet の通信も許可しない。外向きの通信は制限しない（各エージェントの API やログインはそのまま通る）。
- VM に 1Password と `op` を置かない。秘密は手元の `op` で解決し、`cloud-dev secrets push` で VM へ書く。
- VM の GitHub 操作は専用の GitHub App で行い、本人のトークンは置かない。master の ruleset は管理者の迂回を許す。本人のトークンが VM から漏れると master へ直接 push され、次の `chezmoi apply` で手元の端末に悪いコードが届く。App は迂回できないので、既定ブランチの更新は PR とマージを通る。
- sshd はエージェント転送を拒否する。macOS の tailnet-ssh は Linux への接続で 1Password エージェントを転送するが、VM のプログラムからは使えない。
- VM の commit は App の bot が作者になり、署名しない。

## 2. Oracle Cloud の VM を作る

1. Oracle Cloud のアカウントを作る。有料プラン（Pay As You Go）には上げない。上げると Always Free の上限を超えた分が課金される。
2. ホームリージョンを選ぶ。ホームリージョンは後から変えられず、Always Free の A1 はホームリージョンにしか作れない。近さ（東京・大阪）と A1 の空きやすさのどちらを優先するかをここで決める。
3. VCN とサブネットを作る。セキュリティリストの受信規則は全部消す（既定の VCN は 22 番を 0.0.0.0/0 に開ける）。送信規則は全許可のままでよい。
4. Tailscale の管理画面で次を用意する。
   - ポリシー：`tagOwners` に `tag:cloud-dev` を定義する。既定の全許可（`*:*`）を外し、手元の端末どうしと「手元の端末 → `tag:cloud-dev`」だけを許可する。`tag:cloud-dev` を送信元にする許可は書かない（ポリシーは許可リスト方式なので、書かなければ拒否になる）。
   - 参加用キー：1 回限り、事前承認、タグ `tag:cloud-dev`、期限 1 時間。
5. インスタンスを作る。シェイプは VM.Standard.A1.Flex（2 OCPU・12GB）、イメージは Ubuntu 24.04（aarch64）を選ぶ。ブートボリュームは 100GB 程度にする（Always Free はブートとブロックの合計 200GB まで）。SSH 公開鍵は手元の鍵を登録しておく（非常口で使う）。
6. 「cloud-init スクリプト」に `cloud-dev/cloud-init.yaml` を貼り、`__TAILSCALE_AUTHKEY__` を手順 4 のキーに置き換える。
7. 作成後、インスタンスの詳細でレガシーのメタデータ（IMDS v1）を無効にする。
8. 数分待って、Tailscale の管理画面に VM が現れることを確かめる。

容量不足（Out of host capacity）で作成に失敗し続けたら、時間を置いて作り直す。参加用キーの期限（1 時間）が切れていたら、新しいキーを発行して貼り直す。

### Tailscale に参加できなかったときの非常口

Ubuntu のクラウドイメージにはパスワードが無く、シリアルコンソールからはログインできない。次の手順で入る。

1. セキュリティリストに、手元のグローバル IP から 22 番への受信規則を一時的に足す。
2. 手順 5 で登録した鍵で `ssh ubuntu@<パブリック IP>` し、`sudo tailscale up` を実行する。ログは `/var/log/cloud-dev-init.log` にある。
3. 足した受信規則を消す。

### 確かめること

- 手元から `ssh ubuntu@<VM の tailnet 名>` で入れる。
- VM から手元の端末へ `tailscale ping <手元の端末>` と `ssh` が通らない。
- `systemctl --user status` がログアウト後も動いている（linger。Remote Control の claude-rc がログインなしで動く前提）。

## 3. GitHub App を作る

1. GitHub の Settings → Developer settings → GitHub Apps で、自分のアカウントに private の App を作る。Webhook は無効にする。
2. Repository permissions は、Contents と Pull requests を Read and write、Metadata を Read-only にする。Workflows と Administration を含め、他は付けない。これで VM から workflow のファイルは変えられない。
3. 使うリポジトリだけを選んでインストールする。chezmoi の external（private-skills・quipu・casm）も読めるように含める。
4. 秘密鍵（.pem）を作り、1Password に保存する。同じ項目に次の 2 つも入れる。
   - `github-app.env`：`APP_ID=<App ID>` と `INSTALLATION_ID=<インストール ID>` の 2 行。
   - `gitconfig`：bot を作者にする設定。
     ```
     [user]
         name = <App の slug>[bot]
         email = <bot のユーザー ID>+<App の slug>[bot]@users.noreply.github.com
     ```
     bot のユーザー ID は `gh api /users/<App の slug>%5Bbot%5D --jq .id` で分かる。
5. private-skills・quipu・casm の既定ブランチに、PR を必須にする ruleset を足す（迂回は管理者だけ）。dotfiles は既存の ruleset で足りる。

## 4. VM の初回セットアップ

1. 手元に `~/.config/cloud-dev/secrets` を作る（Git 管理外）。1 行に `<VM 上のファイル名> <op の参照>` を書く。
   ```
   github-app.pem op://<保管庫>/<項目>/<秘密鍵のフィールド>
   github-app.env op://<保管庫>/<項目>/github-app.env
   gitconfig op://<保管庫>/<項目>/gitconfig
   ```
2. 手元で `cloud-dev secrets push <VM の tailnet 名>` を実行する。値は VM の `~/.config/cloud-dev/` に 0600 で書かれ、argv や画面には出ない。
3. VM で dotfiles を入れる。資格情報の helper を先に置くため、2 回に分けて apply する（external の clone は helper より先に走る）。
   ```sh
   chezmoi init berlysia/dotfiles
   mkdir -p ~/.local/bin
   chezmoi apply ~/.local/bin/cloud-dev-gh-token ~/.gitconfig
   chezmoi apply
   ```
4. 新しいシェルを開き、`gh api /installation/repositories --jq '.repositories[].full_name'` で App のトークンが使えることを確かめる。
5. 対象リポジトリの既定ブランチに PR 必須の規則があり、迂回の対象に App が入っていないことを確かめる。確認には `gh api repos/berlysia/<リポジトリ>/rules/branches/<既定ブランチ>` を使う。既定ブランチへ試しに push して確かめることはしない（規則が漏れていると本当に入ってしまう）。
6. Claude Code・Codex・agy にログインする。表示された URL を手元のブラウザで開く。agy が Linux の Arm で動かない場合は、その旨を `docs/plans/cloud-dev-followups.md` に書く。
7. Remote Control を使う場合は、`~/.config/rc/claude-projects` に対象を書き、`rc-sync` を実行する。

## 5. Codespaces

1. GitHub の Settings → Codespaces で、Dotfiles に `berlysia/dotfiles` を指定し、自動で入れる設定にする。作成のたびにリポジトリ直下の `install.sh` が chezmoi（版固定、チェックサム照合）を入れて apply する。
2. Settings → Billing で Codespaces の予算を $0 とし、超過したら止まるようにする。
3. Codespaces には agent-vm と同じ許可リストの配置対象だけが入る。private の external（private-skills・quipu・casm）は入らない（Codespaces のトークンは開いたリポジトリにしか効かない）。APM の失敗は警告で終わる。
4. Claude Code・Codex には作成のたびにログインする。

## 6. 漏れたときに止めるもの

VM の乗っ取りが疑われたら、次をすべて失効させる。

- GitHub App の秘密鍵：App の設定画面で鍵を削除し、作り直して 1Password を更新する。
- Claude Code・Codex・agy のログイン：各サービスのアカウント設定でセッションを失効させる。
- Remote Control：claude.ai の設定で接続中の端末を外す。
- Tailscale：管理画面で VM のノードを削除する。
- 他に `secrets` を使って送った API キー：発行元で失効させる。

## 7. 運用上の注意

- Oracle は Always Free のインスタンスを、7 日間 CPU（95 パーセンタイル）・ネットワーク・メモリのいずれも 20% 未満だと回収しうる。止まっていたらコンソールで起動する。ディスクは残る。負荷を偽装して避けることはしない。
- Always Free の枠は 2026-06 に 4 OCPU・24GB から 2 OCPU・12GB へ半減したと報じられた。縮んで使えなくなったら別の VM へ移る。判定は事業者名に依らないので、`/etc/cloud-dev` を置けば同じ設定が使える。
