# Tailscale 経由の SSH

秘密鍵は各端末で OpenSSH の Ed25519 鍵として生成し、その端末の `~/.ssh/tailnet-keys/` にのみ保持する。1Password には公開鍵・指紋・端末一覧のみを保存し、秘密鍵の保存・取得・配布は行わない。Tailscale 用 SSH は `IdentityAgent none` で共有エージェントを無効化し、その端末の秘密鍵ファイルを明示して接続する。

例外は macOS 端末から Linux 端末への接続である。この組み合わせでは、接続先の `git` が認証と署名に利用できるよう 1Password エージェントを `ForwardAgent` で転送する。OpenSSH は `IdentityAgent none` があると転送要求を取り下げるため、この接続に限り `IdentityAgent` にも 1Password エージェントを指定する（ログイン鍵自体は `IdentitiesOnly yes` と `IdentityFile` により端末の秘密鍵ファイルのまま維持される）。

現在の自動生成鍵はパスフレーズなしであり、秘密鍵ファイルは `600`、鍵ディレクトリは `700` とする。同一 OS ユーザーや管理者による読み取りまでは防がないため、端末のアクセス制御とディスク暗号化を前提に運用する。端末紛失時に 1Password から秘密鍵を復元する仕組みはなく、新端末で新しい鍵を生成して再登録する。

公開リポジトリにはマシン一覧、IP、ユーザー名、公開鍵と端末の対応、1Password アイテム ID を含めない。一覧は 1Password の Secure Note `Tailnet SSH inventory` の個別フィールドに保存し、同一アイテム内で接続先と承認済み公開鍵を別セクションに分ける。各端末の設定は Git 管理外の `~/.config/tailnet-ssh/settings.json`（ファイル `600`、ディレクトリ `700`）に保存する。ヘルパーは TypeScript の ES Modules（`.mts`）で Node.js 24.12 以降を使用し、型チェックはリポジトリの `pnpm typecheck` で行う。

## 信頼するデータと変更の確認

配布対象にできる鍵は、非公開一覧に公開鍵本体と SHA256 指紋が登録されている鍵のみとする。取得した公開鍵の指紋が登録値と一致しない場合は反映前に中止する。管理対象の接続先では端末自身の秘密鍵から導出した公開鍵も照合し、秘密鍵不在・指紋不一致・権限が `600` 以外の場合は中止する。端末から取得した公開鍵は登録済みの現行鍵・旧鍵との照合のみに使用し、配布対象へは追加しない。端末の公開鍵が未登録鍵へ置き換わっていた場合は全端末への反映を中止し、該当端末をローカルで確認する。

`plan` は各接続先の受信設定を取得し、追加・削除する鍵の指紋、接続元鍵の変更、旧鍵の一時保持、配布するヘルパーのハッシュを表示する。スマートフォン等の接続元専用端末には接続せず、登録済み公開鍵の配布のみ行う。`plan` および確認ハッシュを指定しない `sync` は SSH 設定を変更しない。

```sh
dotfiles tailnet-ssh plan
# 表示された変更を確認し、出力されたコマンドを実行する
dotfiles tailnet-ssh sync --approve <表示されたハッシュ>
```

確認ハッシュは登録内容・取得公開鍵・端末設定・`known_hosts`・ヘルパー内容に対応する。反映時に再読み込みした内容が異なる場合は書き込まず新しい `plan` の確認を要求する。各受信端末でも書き込み直前に設定ハッシュを比較する。配布途中で一部端末に変更や障害が発生した場合はそこで中止する（反映済み端末の自動ロールバックは行わない）。

SSH 接続には既存の `known_hosts` を使用し、未知または変更されたホスト鍵は接続時に自動承認しない。未知のホスト鍵は `trust-hosts` が Tailscale の認証を根拠に登録する（「ホスト鍵を Tailscale で確かめる」参照）。エージェント転送と SSH 転送設定は無効にし、登録済みの接続元鍵を明示指定する。受信側で管理する公開鍵は Tailscale の IPv4・IPv6 アドレス範囲からの接続に制限する。

本機構は、1Password 一覧の編集権限者と、ヘルパー・端末上の同一ユーザー権限を信頼する前提である。指紋登録や確認ハッシュは独立した電子署名ではなく変更照合・確認のための仕組みであり、同一ユーザー権限の奪取や改ざん済みヘルパー実行までは防御しない。`authorized_keys` の管理ブロック外にある既存鍵は保持するため、既存の許可鍵は別途管理する。

## 非公開一覧の形式

一覧の各フィールドは 1Password のテキスト型（`STRING`）で作成する。セクション外の共通フィールドに `version`（`4`）と `vault`（保管庫名）を登録する。接続先と承認済み公開鍵にはそれぞれ独立した `name` を付与する（同種別内での重複は不可、接続先と公開鍵の間での同名は可）。セクション見出しは表示用のため分かりやすい名前に変更してよい。ヘルパーはセクション ID と内部の `type`・`name` から登録内容を読み取る。実データは公開リポジトリへ追加しない。

### 接続先のセクション

| フィールド      | 内容                                          |
| --------------- | --------------------------------------------- |
| `type`          | `host`                                        |
| `name`          | SSH 接続先の別名                              |
| `hostname`      | MagicDNS 名または Tailscale IP                |
| `user`          | 接続先の OS ユーザー                          |
| `platform`      | `darwin` または `linux`（WSL は `linux`）     |
| `localHostname` | 接続先の OS ホスト名                          |
| `keyName`       | その端末が発信に使う公開鍵セクションの `name` |

`localHostname` は大文字・小文字および末尾の `.local` を区別しない。同一の接続先ユーザー、および同一の OS・ローカルホスト名は重複登録できない。`keyName` は登録済み公開鍵を参照し、複数接続先から同一鍵を参照することはできない。接続先には SSH サーバー、Node、ヘルパー、およびその端末で生成した秘密鍵が必要である。

### 承認済み公開鍵のセクション

| フィールド       | 内容                                                                   |
| ---------------- | ---------------------------------------------------------------------- |
| `type`           | `key`                                                                  |
| `name`           | 鍵の識別名                                                             |
| `publicKey`      | コメントを除いた公開鍵本体（Ed25519。接続元専用なら ECDSA P-256 も可） |
| `keyFingerprint` | 公開鍵の `SHA256:...` 指紋                                             |

接続元専用端末はこのセクションのみを登録する（スマートフォンのホスト名・OS・秘密鍵は不要）。登録した全現行鍵は全接続先の指定ユーザーに許可される。公開鍵と指紋を照合し、不一致や重複登録は中止する。管理対象端末では `keygen` の出力と照合する。

鍵更新中に旧鍵を一時登録する場合は、同じ公開鍵セクションへ以下のフィールドを追加する：

| フィールド                | 内容                                      |
| ------------------------- | ----------------------------------------- |
| `previousPublicKey1`      | 旧公開鍵本体                              |
| `previousKeyFingerprint1` | 旧公開鍵の SHA256 指紋                    |
| `previousLegacyAgent1`    | 旧エージェント利用中のみ `true`（省略可） |

公開鍵と指紋は対で登録し、2 本目以降は末尾を `2`、`3` とする（1 からの連番とし、途中削除時は後ろの番号を詰める）。接続元専用鍵には `previousLegacyAgent1: true` を指定できない。旧鍵も公開鍵・指紋のみ登録し秘密鍵は転送しない。

項目不足、同一セクション内の重複フィールド、不明な参照・フィールドがある場合は中止する（別セクション間での同名フィールドは可）。新形式フィールドが存在する場合、メモ欄の旧 JSON へフォールバックして読み直すことはない。

### メモ欄の JSON から移行する

旧形式の `version: 3`・`vault`・`machines` を持つ JSON も引き続き読み取れる（指紋なし登録やそれ以前の形式は不可）。`inventory-template` は旧一覧を検証し、接続先と同名の公開鍵セクションへ分割したテンプレートを出力する（アイテム ID・タイトル・保管庫・タグを保持し元のメモ JSON は空にする）。既に新形式であれば検証済み内容をそのまま返し、1Password への書き込みは行わない。

```sh
umask 077
dotfiles tailnet-ssh inventory-template > /path/to/inventory-fields.json
op item edit 'Tailnet SSH inventory' --template /path/to/inventory-fields.json --dry-run
# プレビューを確認した後に実行する
op item edit 'Tailnet SSH inventory' --template /path/to/inventory-fields.json
```

テンプレートは端末情報を含むため Git 管理外の非公開ファイルとして扱う。対象アイテム名が重複する場合は編集コマンドでアイテム ID と `--vault` を指定する。移行中は同一アイテムを他所で編集しないこと。一覧を読む端末のヘルパーを更新してから移行する（旧ヘルパーは新形式を読めないが、保存済み設定を使う SSH 接続とローカルの `apply` は継続可能）。

## 一覧へ鍵を登録する

`register-key` は依頼ファイルを読み込み、1Password の一覧へ公開鍵セクションと接続先セクションを追加する。新しい macOS・Linux の端末は `enroll` が同じ処理を行うので、この節の手順は接続元専用の端末と手作業の追加で使う。1Password を参照できる端末で、事前に `op` へサインインした状態で実行する。

依頼ファイルは拡張子 `.json` の JSON ファイルとする（それ以外のファイル名は開かずに停止するため、誤って秘密鍵パスを渡しても中身は読まない）。

```json
{
  "name": "<公開鍵セクションのname>",
  "publicKey": "<公開鍵。末尾コメント付きでも可>",
  "keyFingerprint": "<任意。記載時は公開鍵の指紋と一致すること>",
  "host": {
    "name": "<接続先の別名>",
    "hostname": "<MagicDNS名またはTailscale IP>",
    "user": "<接続先のOSユーザー>",
    "platform": "darwin | linux",
    "localHostname": "<接続先のOSホスト名>"
  }
}
```

`keygen` の出力に `name` を追加すればそのまま依頼ファイルになる。`host` は接続先も兼ねる端末の場合のみ 5 キーすべてを記載する（接続先セクションの `keyName` には `name` の値が入る）。依頼ファイルは端末情報を含むため Git 管理外の非公開ファイルとして扱う。

```sh
umask 077
dotfiles tailnet-ssh register-key /path/to/request.json
```

`register-key` は以下の順序で処理する：

1. 依頼ファイルの内容を検証し、公開鍵からコメントを除去して指紋を算出する。
2. 現在の一覧を読み込み、追加後の一覧を `plan` と同一ルールで検証する（`name` 重複、同一鍵の重複登録、未対応鍵種別、接続先重複があれば停止）。
3. 追加するセクションの見出しとフィールドを表示する。
4. `op item edit --dry-run` の結果で、既存フィールドが一切変わらず追加セクションのみ増えることを検証する。
5. 書き込み確認プロンプトを表示し、`y` または `yes` の場合のみ `op item edit` で書き込む。
6. 書き込み後に一覧を再読み込みし、既存フィールドと追加値を検証する。

非対話端末では手順 5 の前で書き込まずに停止する。手順 1〜5 で停止した場合、1Password は未変更である。手順 6 の再読み込みで停止した場合は、表示された見出しとフィールドを 1Password 上で確認して修正方針を判断する（他者の並行編集を消さないよう、セクション削除を自動手順にはしない）。

同一端末では `register-key` を並行実行できない（2 つ目は `~/.config/tailnet-ssh/register-key.lock` により停止する）。前回実行が強制終了してロックが残った場合は、他に `register-key` が動いていないことを確認してから案内されたロックファイルを削除して再実行する。

別端末から同時実行すると先行登録が上書き消失し得るため、`register-key` は 1 件ずつ実行する。完了後に `plan` を実行して追加鍵の指紋一覧に今回の指紋が含まれることを確認してから依頼ファイルを削除する（含まれていなければ同一依頼ファイルで `register-key` を再実行する）。

## 新しい端末の追加

macOS と Linux（WSL を含む）の端末は、新端末で `enroll` を 1 回実行して追加する。機械の間でファイルを運ぶ必要はない。受け渡しは 1Password の一覧と Tailscale が担う。

1. 新端末で Tailscale、SSH サーバー、Node、1Password CLI（`op`）、dotfiles をセットアップし、`op` にサインインする。
   - macOS では、私用の機械（`is_private_machine`）に `chezmoi apply` が Tailscale のスタンドアロン版（Homebrew cask `tailscale-app`）を入れる。apply の後に Tailscale を開いてサインインし、tailnet に参加する。
   - macOS では「一般 → 共有 → リモートログイン」で対象ユーザーの接続を許可する。WSL では WSL 内の Tailscale と OpenSSH サーバーを起動する。
2. 新端末のローカルターミナルで `enroll` を実行する。
3. 配布元端末で `trust-hosts` と `plan` を実行する。`enroll` が表示した指紋が追加鍵に含まれることを確認してから、表示された `sync --approve` を実行する。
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

`enroll` は次を順に行い、最後に配布元と新端末で実行するコマンドを表示する。別名を省略すると OS ホスト名を小文字にした名前を使う。

1. 鍵を生成し、指紋を表示する（`keygen` と同じく秘密鍵は端末から出さない）。
2. `register-key` と同じ検証と確認を経て、公開鍵セクションと接続先セクションを一覧へ書き込む。接続先の `hostname` は Tailscale の MagicDNS 名、`user` は実行ユーザー、`platform` と `localHostname` はこの端末の値を使う。
3. 一覧から自端末の設定を作って `import` する（`bootstrap` と `import` を合わせた処理）。
4. 他の登録端末のホスト鍵を Tailscale 経由で `known_hosts` へ登録する（`trust-hosts` と同じ処理）。

途中で止まったときは、同じコマンドを再実行すれば止まった箇所から続く。

- 書き込みの前に止まった場合は、生成済みの鍵（`~/.config/tailnet-ssh/enroll-key.pub` が指す鍵）を使い回す。
- 公開鍵セクションだけが一覧にあり、その秘密鍵がこの端末にある場合は、接続先セクションだけを追加する。
- 登録済みの場合は登録を飛ばし、取り込みとホスト鍵の登録だけを行う。

配布元の `plan` で新端末のホスト鍵が未登録のために接続に失敗した場合は、`trust-hosts` の実行を促す。`sync` を終えるまで、新端末へは他の端末から接続できない。Tailscale に参加しただけで SSH 許可を得たり一覧へ自動追加されたりはしない。

### ホスト鍵を Tailscale で確かめる

`trust-hosts` は、1Password の一覧にある端末のうち `known_hosts` に無いものについて、`tailscale status` がその MagicDNS 名を割り当てている相手を 1 つに特定し、その Tailscale アドレスへ `ssh-keyscan` して得た Ed25519 ホスト鍵を登録する。Tailscale は相手をノード鍵で認証しているので、そのアドレスに応答するのはその端末だけである。この照合は tailnet の制御サーバーとノード承認を信頼する前提に立つ（Tailnet Lock を有効にすると、制御サーバーが偽のノードを足すことも防げる）。

`known_hosts` に既にある鍵は置き換えない。ホスト鍵が変わった端末への接続は従来どおり失敗するので、その場合はローカルで確認してから古い行を消す。相手が見つからない、Tailscale のアドレスでない、SSH が応答しない端末は登録せずに一覧にして失敗する。

### 手作業で追加する

`op` を使えない端末では、従来の手順で追加する。

1. 新端末で `keygen` を実行する。秘密鍵・公開鍵をその端末に生成し、公開鍵と指紋の JSON のみを出力する。
2. 出力に `name` と `host` を追加して依頼ファイルを作り、`op` を使える端末で `register-key` を実行する（「一覧へ鍵を登録する」参照）。
3. `op` を使える端末で `bootstrap <別名>` を実行し、出力を新端末へ渡して `import` する。
4. 配布元端末で `trust-hosts`・`plan`・`sync --approve` を実行する。
5. 新端末で他の端末のホスト鍵を登録し、`check` を実行する。`trust-hosts` は一覧を `op` で読むため、`op` の無い端末では `ssh-keyscan -t ed25519 <MagicDNS 名> >> ~/.ssh/known_hosts` を端末ごとに実行する。
6. 依頼ファイルと設定 JSON を削除する。

```sh
dotfiles tailnet-ssh keygen
umask 077
dotfiles tailnet-ssh bootstrap <登録した端末の別名> > /path/to/private-settings.json
dotfiles tailnet-ssh import < /path/to/private-settings.json
```

設定 JSON は現行鍵と一覧に明示された更新中旧鍵を許可する。Tailscale 用 SSH は macOS・WSL ともに端末内の鍵ファイルを使用し、Windows の 1Password SSH Agent や `wsl2-ssh-agent` には依存しない（それらは別用途の既存設定として保持する）。WSL 停止中は接続できない。

## スマホなど接続元専用の端末を追加する

1. 端末の SSH クライアントで Ed25519 または ECDSA P-256 鍵を生成し、秘密鍵はその端末に保持する。
2. 公開鍵の 1 行（`.pub` の内容）を配布元端末へ渡し、`publicKey` に設定した依頼ファイルを作成する（`host` は記載しない）。
3. 配布元端末で `register-key` を実行し、内容を確認して書き込む（「一覧へ鍵を登録する」参照）。
4. 配布元端末で `plan` を確認し、追加鍵に今回の指紋があることを確認してから `sync --approve` を実行する。
5. 追加端末の SSH クライアントでその鍵を指定して接続を確認する。
6. 依頼ファイルを削除する。

接続先セクションおよびその端末での `bootstrap`・`import` は不要である。`register-key` が公開鍵から指紋を算出するため手動転記も不要である。`plan` と `sync` はこの端末へ接続せず、管理対象接続先へ公開鍵を配布する。

## Windows から接続する

Windows（WSL ではなく Windows の OpenSSH）は接続元専用の端末として扱う。Windows で作った鍵を接続元専用の鍵として一覧に登録し、WSL の鍵は Windows へ複製しない。Windows には Tailscale を入れる（WSL 内の Tailscale には Windows の通信は乗らない）。ヘルパーは Windows でも `chezmoi apply` が `~\.local\bin\tailnet-ssh.mts` に配置するが、`dotfiles` コマンドは無いため PowerShell から `node` で直接実行する。

1. Windows の PowerShell で `node $HOME\.local\bin\tailnet-ssh.mts keygen` を実行し、出力された公開鍵を依頼ファイルにする（`host` は記載しない）。既に作った鍵を使う場合は、その公開鍵 1 行を依頼ファイルに書く。
2. 配布元端末で `register-key` から `sync --approve` までを、スマホと同じ手順で実行する（前節の手順 3・4）。
3. 配布元端末で `bootstrap-client` を実行し、出力を信頼できる経路で Windows へ渡す。
4. Windows の PowerShell で `import` を実行する。
5. Windows の PowerShell で `ssh <接続先の別名>` を実行して接続を確認する。

```sh
umask 077
dotfiles tailnet-ssh bootstrap-client <公開鍵セクションのname> > /path/to/private-settings.json
```

```powershell
Get-Content C:\path\to\private-settings.json -Raw | node $HOME\.local\bin\tailnet-ssh.mts import
```

`bootstrap-client` の設定は接続先の一覧と接続元の鍵のみを持ち、受け入れる鍵を持たない。`import` と `apply` は Windows では `~\.ssh\config` の管理ブロックと `tailnet-login.pub` だけを書き、`authorized_keys` は変更しない。以後は `chezmoi apply` が保存済み設定から再反映する。`sync` は接続元専用の端末へ接続しないため、接続先を追加・変更した後は手順 3・4 をやり直す。

秘密鍵は `~\.ssh\tailnet-keys\<公開鍵の SHA256 指紋を 16 進にした名前>` に置く。既存の鍵を使う場合は、`import` が停止時に表示するパスへ移す。Windows の OpenSSH は POSIX のパーミッションではなく ACL を確認するため、ヘルパーは `600` を検査せず、`ssh-keygen -y` の読み取り可否で判定する。他のユーザーやグループが読める鍵は拒否されるので、PowerShell で `icacls <鍵のパス> /inheritance:r /grant:r "$($env:USERNAME):F"` を実行して自分だけの権限にする。`\\wsl$\` 越しの鍵ファイルはこの検査を通らないため使用しない。

## 通常の鍵更新

1. 更新対象端末で `keygen` を実行する（旧秘密鍵はそのまま残す）。
2. 公開鍵セクションの旧鍵を `previousPublicKey1`・`previousKeyFingerprint1` へ移し、`publicKey`・`keyFingerprint` を新しい出力へ更新する。
3. 配布元端末で `plan` を確認して `sync --approve` を実行する。
4. 更新した端末で `check` を実行し、新鍵で接続できることを確認する。
5. 旧鍵フィールドを削除し、再度 `plan` を確認して `sync --approve` を実行する。
6. 最後に旧秘密鍵と旧公開鍵ファイルを生成元端末から削除する。

一括反映は以下の順序で行う：

1. 全端末へ登録済みの新旧鍵を許可する（各端末の接続元鍵は維持）。
2. 配布元の新しい秘密鍵ファイルのみを指定し、各受信端末へ接続できることを確認する。
3. 管理対象端末から旧鍵の許可を削除し、接続元鍵も新鍵へ切り替える。
4. 最後に配布元端末自身を切り替える。

新鍵の接続確認に失敗した場合は、旧鍵と旧接続元設定を維持したまま中止する。一部端末が最終反映まで進んだ場合でも、配布元は登録済みの新旧鍵で再接続できる。復旧後は新しく `plan` を確認して再実行する。

```sh
dotfiles tailnet-ssh check
```

`check` はその端末の選択済み公開鍵に対応するローカル秘密鍵のみを使用し、他の登録端末への認証を確認する。配布元の `sync` では全端末の秘密鍵存在までは確認するが、受信端末からのネットワーク到達性までは検証できないため、新端末・更新端末自身での確認を省略しないこと。

接続元専用端末では SSH クライアント側で鍵を更新して公開鍵セクションを編集する。ヘルパーから切り替えを確認できないため、旧鍵は明示削除するまで最終反映後も許可を維持する。端末自身で新鍵の接続を確認した後、旧鍵フィールドを削除して再反映する。

旧鍵を紛失し他の許可鍵でも接続できない場合はローカル操作での復旧が必要となる。鍵漏えい時は通常更新の旧鍵保持を使わず、対象端末の隔離やローカル操作を含めて旧鍵の許可を即時除去する。1Password からの削除だけでは接続先に残る公開鍵は失効しない。接続先セクションのみ削除しても公開鍵セクションが残っていれば鍵は引き続き許可されるため、失効させるには公開鍵セクションも削除し `plan`・`sync --approve` を実行する。接続先が参照中の鍵を削除する場合は同一編集で接続先も削除するか `keyName` を別鍵へ変更する（未解決の `keyName` が残ると反映前に中止する）。削除済み接続先自体は更新されないため、その端末に残った許可鍵はローカル操作等で別途削除する。

## ローカルの再反映

`chezmoi apply` は保存済み設定を再反映する（1Password 取得や他端末への一括配布は行わない）。

```sh
dotfiles tailnet-ssh apply
```

`~/.ssh/config` と `authorized_keys` では `BEGIN/END chezmoi tailnet-ssh` で囲まれたブロックのみを更新し、既存の鍵や OrbStack の `Include` は保持する（管理ブロックのマーカーが不正な場合は更新を中止）。Tailscale 用管理ブロックは既存 `Include`・共通設定より前に配置して `IdentityAgent none` 等が先に適用されるようにし、ブロック末尾で `Host *` へ戻して後続設定の適用範囲を維持する。実効設定は `ssh -G <別名>` で確認する。

macOS では、管理ブロックの先頭（最初の `Host` より前）に `KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512` を置き、耐量子の鍵交換を全接続先で先頭にする。macOS 標準の `/etc/ssh/crypto/apple.conf` が `KexAlgorithms ^ecdh-sha2-nistp256` で耐量子でない方式を先頭へ足すためである。ssh は最初に読んだ値を採用し、`~/.ssh/config` はシステムの設定より先に読まれるので、こちらが優先される。Linux と Windows では OpenSSH の既定が耐量子の方式を先頭に置くため、何も足さない。

一括配布・接続確認では通常の SSH 設定を読み込まず、エージェント無効化・接続先・秘密鍵ファイル・`known_hosts` を明示指定する。保存済み設定を先に書き込み、受信設定・接続設定・接続元鍵の順に反映する。途中失敗時はエラー終了し、保存済み設定から再反映できる。

## `legacyAgent`

旧エージェントによる接続を維持する必要がある間のみ、公開鍵セクションの `previousLegacyAgent1` に `true` を設定する（旧 JSON 形式では `previousKeys` 要素の `legacyAgent: true` に相当）。現行鍵（`publicKey`）には指定できない。旧鍵は新端末へコピーせず、各端末で生成した鍵を現行公開鍵として登録する。
