# Tailscale 経由の SSH

秘密鍵は各端末で OpenSSH の Ed25519 鍵（パスフレーズなし、ファイル `600`・ディレクトリ `700`）として生成し、`~/.ssh/tailnet-keys/` にのみ保持する。1Password には公開鍵・指紋・端末一覧のみ保存し、秘密鍵の保存・配布は行わない。端末紛失時は新端末で鍵を再生成して登録する。

Tailscale 用 SSH は `IdentityAgent none` で共有エージェントを無効化し、端末の秘密鍵ファイルを明示して接続する。例外は macOS から Linux への接続で、接続先 `git` の認証・署名用に `ForwardAgent` と `IdentityAgent` に 1Password エージェントを指定する。ログイン鍵自体は `IdentitiesOnly yes` と `IdentityFile` により端末鍵を維持する。

公開リポジトリにはマシン一覧・IP・ユーザー名・公開鍵対応・1Password アイテム ID を含めない。一覧は 1Password の Secure Note `Tailnet SSH inventory` に保存する。各端末の設定は Git 管理外の `~/.config/tailnet-ssh/settings.json`（ファイル `600`、ディレクトリ `700`）に置く。ヘルパーは TypeScript（`.mts`、Node.js 24.12 以降）で、`pnpm typecheck` で型検査する。

## 変更の確認と反映

配布対象は、非公開一覧に公開鍵本体と SHA256 指紋が登録済みの鍵に限る。指紋不一致、管理対象端末の秘密鍵不在や権限 `600` 以外、未登録鍵への置換があれば反映前に中止する。確認ハッシュなしの `plan` と `sync` は SSH 設定を変えない。

```sh
dotfiles tailnet-ssh plan
# 変更内容を確認し、出力されたコマンドを実行する
dotfiles tailnet-ssh sync --approve <表示されたハッシュ>
```

確認ハッシュは登録内容・取得公開鍵・端末設定・`known_hosts`・ヘルパー内容に対応する。反映時の再読込で差分があれば中止する（配布途中の失敗時も自動ロールバックは行わない）。未知のホスト鍵は接続時に自動承認せず、`trust-hosts` で登録する。受信側の管理公開鍵は Tailscale の IPv4・IPv6 範囲からの接続に制限する。

## 非公開一覧の形式

各フィールドは 1Password のテキスト型（`STRING`）で作成する。セクション外の共通フィールドに `version`（`4`）と `vault`（保管庫名）を置き、接続先と承認済み公開鍵を別セクションへ分ける（同種別内での `name` 重複は不可）。

### 接続先のセクション

| フィールド      | 内容                                                 |
| --------------- | ---------------------------------------------------- |
| `type`          | `host`                                               |
| `name`          | SSH 接続先の別名                                     |
| `hostname`      | MagicDNS 名または Tailscale IP                       |
| `user`          | 接続先の OS ユーザー                                 |
| `platform`      | `darwin` または `linux`（WSL は `linux`）            |
| `localHostname` | 接続先の OS ホスト名（大小文字・末尾 `.local` 無視） |
| `keyName`       | 発信に使う公開鍵セクションの `name`（1 対 1）        |

### 承認済み公開鍵のセクション

| フィールド       | 内容                                               |
| ---------------- | -------------------------------------------------- |
| `type`           | `key`                                              |
| `name`           | 鍵の識別名                                         |
| `publicKey`      | 公開鍵本体（Ed25519。接続元専用は ECDSA P-256 可） |
| `keyFingerprint` | 公開鍵の `SHA256:...` 指紋                         |

`publicKey` は末尾コメントを除いて登録する。鍵更新中に旧鍵を一時保持する場合は、同じセクションへ `previousPublicKey1` と `previousKeyFingerprint1` を対で追加する（2 本目以降は連番 `2`、`3`）。接続元専用端末は公開鍵セクションのみ登録する。

## 新しい端末の追加

macOS と Linux（WSL 含む）の新端末は `enroll` で追加する。

1. 新端末に Tailscale・SSH サーバー・Node・`op`・dotfiles を導入し、`op` にサインインする。
   - 私用 macOS は `chezmoi apply` で `tailscale-app` が入る。リモートログインを許可する。
   - WSL は WSL 内の Tailscale と OpenSSH サーバーを起動する。
2. 新端末のローカル端末で `enroll` を実行する（鍵生成・1Password 登録・設定取込・他端末ホスト鍵登録を一括実行。別名省略時は小文字の OS ホスト名）。
3. 配布元端末で `trust-hosts`・`plan` を実行する。`enroll` が表示した指紋を確認してから `sync --approve` を実行する。
4. 新端末で `check` を実行する。

```sh
# 新端末
dotfiles tailnet-ssh enroll [<別名>]
# 配布元端末
dotfiles tailnet-ssh trust-hosts
dotfiles tailnet-ssh plan
dotfiles tailnet-ssh sync --approve <表示されたハッシュ>
# 新端末
dotfiles tailnet-ssh check
```

途中で止まった場合は同じ `enroll` を再実行すれば続きから進む。生成済み鍵（`~/.config/tailnet-ssh/enroll-key.pub`）の再利用や登録済みセクションのスキップを行う。

`op` を使えない端末のみ手作業で追加する。新端末で `keygen` を実行し、配布元から `register-key` と `bootstrap <別名>` を行う。出力を新端末へ渡して `import` し、配布元から `trust-hosts`・`plan`・`sync --approve` を実行する。最後に新端末側で `ssh-keyscan -t ed25519` と `check` を行い、中間ファイルを削除する。

### ホスト鍵を Tailscale で確かめる

`trust-hosts` は `known_hosts` に未登録の端末を対象とする。`tailscale status` で特定した Tailscale アドレスへ `ssh-keyscan` して Ed25519 ホスト鍵を登録する。既存鍵は上書きしないため、変更時はローカル確認後に古い行を削除する。

## 接続元専用端末と Windows の追加

スマホ等の接続元専用端末はクライアントで鍵（Ed25519 または ECDSA P-256）を生成する。公開鍵 1 行を依頼 JSON（拡張子 `.json` 必須、Git 管理外）に書いて配布元端末から登録する。

```json
{
  "name": "<公開鍵セクションのname>",
  "publicKey": "<公開鍵。末尾コメント付きでも可>"
}
```

```sh
umask 077
dotfiles tailnet-ssh register-key /path/to/request.json
```

`register-key` は一覧の検証と `op item edit --dry-run` 確認のうえ対話プロンプト（`y` / `yes`）で書き込む。別端末との並行実行は上書き消失の原因になるため 1 件ずつ実行する。完了後は `plan` で指紋を確認し、`sync --approve` 後に依頼ファイルを削除する。同一端末の多重実行は `~/.config/tailnet-ssh/register-key.lock` で停止する。

Windows（Windows の OpenSSH）も接続元専用として扱い、Tailscale を導入する。手順は以下のとおりである。

1. PowerShell で `mise exec node -- node "$HOME\.local\bin\tailnet-ssh.mts" keygen` を実行し、上と同様に登録と `sync` を行う。
2. 配布元で `dotfiles tailnet-ssh bootstrap-client <鍵名> > private-settings.json` を生成して Windows へ渡す。
3. PowerShell で設定を `import` する。

```powershell
Get-Content C:\path\to\private-settings.json -Raw | mise exec node -- node "$HOME\.local\bin\tailnet-ssh.mts" import
```

接続先変更時は手順 2・3 をやり直す。Windows の鍵ファイルは ACL で権限を検査する。他ユーザーが読める場合は `icacls <鍵パス> /inheritance:r /grant:r "$($env:USERNAME):F"` で制限する（`\\wsl$\` 越しの鍵は不可）。

## 通常の鍵更新と失効

1. 対象端末で `dotfiles tailnet-ssh keygen` を実行する（旧秘密鍵は残す）。
2. 公開鍵セクションの旧鍵を `previousPublicKey1`・`previousKeyFingerprint1` へ移し、`publicKey`・`keyFingerprint` を新鍵へ更新する。
3. 配布元で `plan`・`sync --approve` を実行する（新旧鍵の許可→新鍵接続確認→旧鍵削除と接続元切替の順で反映され、確認失敗時は旧鍵を保って中止する）。
4. 更新端末で `dotfiles tailnet-ssh check` を実行して他端末への到達性を確認する。
5. 旧鍵フィールドを削除して再度 `plan`・`sync --approve` を実行し、最後に旧秘密鍵と旧公開鍵ファイルを削除する。

接続元専用端末は切り替えを自動確認できないため、端末自身で新鍵接続を確認した後に旧鍵フィールドを削除して再反映する。鍵漏えい時は旧鍵保持を使わず、対象端末の隔離やローカル操作を含めて即時除去する。鍵の失効には接続先セクションだけでなく公開鍵セクションも削除し（参照中なら接続先も削除か `keyName` を変更）、`plan`・`sync --approve` を実行する。

## ローカルの再反映

`chezmoi apply` と `dotfiles tailnet-ssh apply` は保存済み設定のみを再反映する（1Password 取得や他端末配布は行わない）。`~/.ssh/config` と `authorized_keys` の `BEGIN/END chezmoi tailnet-ssh` ブロックのみを更新し、ブロック末尾で `Host *` へ戻す。実効設定は `ssh -G <別名>` で確認する。

接続には一覧の別名を使う。ユーザー名と鍵の指定は `Host <別名>` にだけ書かれるため、MagicDNS 名や IP で直接つなぐと適用されず、パスワードを求められることがある。

macOS では管理ブロック先頭（最初の `Host` より前）に `KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512` を配置する。`/etc/ssh/crypto/apple.conf` より先に読まれるため耐量子鍵交換が優先される。
