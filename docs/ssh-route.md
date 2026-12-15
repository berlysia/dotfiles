# git の SSH 認証と署名の振り分け（ssh-route）

WSL の `git` では SSH 認証を Linux の `ssh-agent`（固定ソケット）で行い、コミット署名のみ人間承認のエージェントへ振り分ける。認証鍵は `keys ssh unlock` で 1Password から期限付きロードし、署名鍵は固定ソケットに載せない（経緯は `docs/decisions/0083-ssh-route.md`）。

サーバとして使う私用の Mac では、GitHub への SSH 認証のみ launchd の `ssh-agent` へ向ける（詳細は「サーバとして使う私用の Mac」節）。その他の節は WSL を対象とし、ほかの Mac・Windows・非 WSL Linux は変更しない。

## 仕組みの要点

- **認証**: `git-ssh-route` が振り分ける。SSH 接続中で転送エージェントが一覧の鍵を保持していればそちらを使い、それ以外は固定ソケットを使う（Windows の 1Password ブリッジは使わない）。
- **署名**: `git-sign-route` が振り分ける。非 SSH 接続時は Windows の `op-ssh-sign-wsl.exe` を使う。SSH 接続時は転送エージェントが署名鍵を持つ場合のみ署名し、なければ終了コード 1 で停止する（署名以外の `ssh-keygen` は素通し）。
- **固定ソケット**: `$XDG_RUNTIME_DIR/ssh-route/agent.sock` に配置する（`XDG_RUNTIME_DIR` 未設定時は作成せず `/tmp` も使わない）。`GIT_SSH_COMMAND` やリポジトリ個別の `core.sshCommand` は対象外。

## 初回設定

1. WSL で `chezmoi apply` を実行する（`ssh-route-agent` の systemd unit が有効化され、スクリプトを配置）。初回は `gitconfig` 未切替のまま再実行案内が出る。
2. 再度 `chezmoi apply` を実行する。`core.sshCommand` が `git-ssh-route`、`gpg.ssh.program` が `git-sign-route` へ切り替わったことを確認する。
3. `~/.config/ssh-route/keys` に Git 認証用の公開鍵を 1 行 1 本で記載し、`keys ssh unlock` を実行する。

systemd のユーザーインスタンスが無効な WSL では、`/etc/wsl.conf` の `[boot]` に `systemd=true` を追加する。Windows 側から `wsl.exe --shutdown` を実行したうえでやり直す。

### 鍵の一覧

`~/.config/ssh-route/keys` は Git 管理外のマシン固有ファイル（`XDG_CONFIG_HOME` 非依存）である。

- `ssh-add -L` 形式（`ssh-ed25519 AAAA... コメント`）で 1 行 1 本記述する（空行と `#` 行は無視。鍵種別と本体のみで照合）。
- WSL では `ssh-add -L` の出力から認証鍵行を転記する。
- 署名鍵（`user.signingkey`）は記載しない（含まれると `keys ssh unlock` が停止する）。追加・削除後は `keys ssh unlock` を再実行する。

## `keys ssh` の使い方

`~/.local/bin/keys` から呼ぶ人間操作用コマンドである（対象外ホストでは終了コード 2 で停止）。

- `keys ssh unlock [--lifetime <分>]`: 一覧の鍵を 1Password から固定ソケットへロードする（要 TTY）。有効期限は `~/.config/gh-auth/config.json` の `agentLifetimeMinutes`（現在 450 分）、`--lifetime` は 1〜1440 分で一時上書き。
- `keys ssh lock`: 固定ソケットの鍵を全削除する（エージェント停止中でも終了コード 0）。
- `keys ssh status`: エージェント状態とロード済み鍵（一覧コメント名）を表示する（常に終了コード 0）。
- `keys ssh wait [--timeout <分>]`: 固定ソケットに鍵が載るまで待機する（既定 1440 分、タイムアウトは終了コード 10）。AI セッションが人間の `unlock` を待つ用途に使う。

SSH 鍵と gh 資格情報をまとめて開く場合は `keys unlock [--lifetime <分>]` を使う（`keys lock` / `keys status` も同様）。`op signin` のセッションは実行中一時ディレクトリ（`0700`）経由で 1 回分を共有し、終了時に削除する。

### `unlock` の挙動と終了コード

- 1Password を開く前に一覧の指紋・コメントと使用 CLI・理由を表示する。
- 秘密鍵はパイプで `ssh-add` へ渡し、ファイルや引数に残さない。ロード後に一覧との一致と署名鍵不在を検証し、不一致なら全削除する。
- 使用 CLI は SSH 接続中なら `op`、ローカル（同一 PC の Windows からの SSH 含む）では `op.exe` を自動選択する。Herdr ペインでは現在接続中のクライアントから判定し、`WSL_INTEROP` も補完する。
- `SSHK_OP=op` または `SSHK_OP=op.exe` で明示指定できる（動作しなければフォールバックせず終了）。
- 主な終了コードは以下のとおりである。
  - `2`: 設定不備・一覧不正・署名鍵混入・`gpg.ssh.defaultKeyCommand` 設定あり
  - `4`: エージェント停止・1Password や一致検証の失敗
  - `5`: 非 TTY、`9`: 別の `keys ssh` 実行中、`64`: 引数不正

### 案内・APM・SSH 接続中の注意

- **`git` 失敗時・シェル起動時の案内**: `ssh` が終了コード 255 のとき、鍵不在やエージェント停止を stderr へ 1 行案内する。対話シェル起動時も `promptOnShellStart` が `true` なら未ロード・停止・無応答を 1 行案内する（AI セッション・非 TTY・転送エージェント利用時は抑止）。
- **APM**: `chezmoi apply` の `apm install -g` は `git-ssh-route` を通らない。固定ソケットに鍵があるときのみ導入スクリプトが `SSH_AUTH_SOCK` を切り替える。手動実行時は `keys ssh unlock` 後に `chezmoi apply` する。
- **Mac からの転送接続と署名**: Mac から Linux への転送設定は `docs/tailnet-ssh.md` を参照する。転送エージェント（固定ソケット・Windows ブリッジ等を除き 2 秒以内に応答するソケット）が一覧の鍵を持つ場合、`git-ssh-route` はそちらを優先する。
- SSH 開始の `tmux` に `SSH_CONNECTION` が残ると署名が停止するため、Windows 側シェルから署名する。

## `ope` 系関数と `OPE_OP`

`ope`・`opr`・`opl` 等は `OPE_OP` で CLI を選べる（未設定時は自動選択、不正値や動作不能時は終了コード 2 で停止）。

- 自動選択は `keys ssh` の判定に加え、AI セッション（`CLAUDECODE` 等）では `op` を選ぶ。`op.exe` が 15 秒以内に応答しなければ `op` へフォールバックする。
- `op.exe` モードでは `op run` 相当を `op.exe inject` で代替するため出力マスクが働かない（毎回警告表示）。出力マスクや CI 実行、env ファイル内の複数行値・変数展開・`export` 等を使う場合は `OPE_OP=op` を指定する。

## サーバとして使う私用の Mac

`is_private_machine = true` かつ `mac_role = "server"` の Mac が対象である。GitHub への SSH 認証のみ launchd の `ssh-agent` へ向ける（経緯は `docs/decisions/0107-ssh-route-mac-server.md`）。

| 項目             | WSL                                     | サーバとして使う私用の Mac                           |
| ---------------- | --------------------------------------- | ---------------------------------------------------- |
| 固定ソケット     | `$XDG_RUNTIME_DIR/ssh-route/agent.sock` | `~/.cache/ssh-route/run/agent.sock`                  |
| agent の起動     | systemd の `ssh-route-agent`            | launchd の `user/<uid>/com.berlysia.ssh-route.agent` |
| 対象の接続先     | すべて                                  | `github.com` のみ                                    |
| 鍵の用途         | 制限なし                                | `github.com` への接続のみ                            |
| 転送エージェント | 一覧の鍵があれば優先                    | 使わない                                             |
| commit の署名    | `git-sign-route` が振り分け             | 変更しない（画面前で 1Password 署名）                |

### 初回設定と使い方

1. `chezmoi apply` を実行する（agent 登録・スクリプト配置のみで `git` 未切替）。
2. `~/.config/ssh-route/keys` に GitHub 認証用の公開鍵を書き、`keys ssh unlock` を実行する。
3. `~/.local/bin/git-ssh-route -T git@github.com` を実行し、画面承認なしに GitHub 利用者名が返ることを確認する（終了コード 1 で正常）。失敗時は次へ進まず切り戻す。
4. 再度 `chezmoi apply` を実行し、`core.sshCommand` を `git-ssh-route` へ切り替える。

日常は `keys ssh unlock`（または `keys unlock`）で開き、終了時は `keys ssh lock` で閉じる（期限はスリープ中も進む）。

鍵のロード後、`keys ssh unlock` は agent へ署名を試す。agent が `agent refused operation` で拒否すれば GitHub 限定の制約が有効である。署名成功や別理由失敗・中断時は全鍵削除して終了コード 4 で止まる。

- **直接の `ssh` でも使う**: `~/.ssh/config` の `IdentityAgent` より前に `Include ~/.config/ssh-route/ssh_config` を書く。`tailnet-ssh` ブロックがある場合は直後に置く。確認は `ssh -G github.com | grep -i identityagent` で行う。
- **鍵がないとき**: 画面前と判定した場合は 1Password agent へ任せる。それ以外は承認を出さず stderr へ案内を出して失敗する。
- **制約**: `ssh.github.com`（443 番）は対象外。`apm.yml` には GitHub 以外の SSH 取得先を書かない。SSH のみの接続で commit 署名する手段はない。

### GitHub のホスト鍵を更新する

鍵の用途制限には `home/dot_local/share/ssh-route/github_known_hosts` に固定した 3 種類のホスト鍵を使う。`github.com` の 3 行以外があると終了コード 2 で停止する。

1. 公開ホスト鍵を取得する。
   ```bash
   curl -fsS https://api.github.com/meta | jq -r '.ssh_keys[] | "github.com " + .' > /tmp/github_known_hosts
   ```
2. `ssh-keygen -lf /tmp/github_known_hosts` の指紋を GitHub Docs「GitHub's SSH key fingerprints」と照合する。
3. 3 種類とも一致した場合のみ repo のファイルと `tests/ssh-route-hostkeys.test.ts` の指紋を更新する。
4. レビュー後に `chezmoi apply` を実行し、`keys ssh unlock` をやり直す。

### 対象の Mac を元に戻す

一時回避は `git -c core.sshCommand=ssh <コマンド>` を使う。完全に戻す場合は次の手順に従う（変更の単純 revert は片付けスクリプトまで消えるため不可）。

1. `home/.chezmoitemplates/ssh-route-mode` が macOS で `none` を返すように変更して `chezmoi apply` を実行する。
2. `git config --global --includes --get core.sshCommand` が `ssh` であることを確認する。

`mac_role` を `desktop` へ戻しても同様に片付く。片付け後も `keys`・ログ・`Include` 行は残る。

## WSL の切り戻し手順

必ず先に `gitconfig` を戻してからファイルを削除する。

1. `home/dot_gitconfig.tmpl` と `home/dot_gitconfig_gpg_ssh.tmpl` の振り分け指定を取り消す。
2. `chezmoi apply` を実行し、`core.sshCommand` を `ssh`、`gpg.ssh.program` を `op-ssh-sign-wsl.exe` に戻す。
3. `git config --global --includes --get core.sshCommand` と `gpg.ssh.program` が戻ったことを確認する。
4. `systemctl --user disable --now ssh-route-agent` を実行する。
5. `~/.local/bin` の `git-ssh-route` と `git-sign-route` を削除する（`keys` は残す）。あわせて `~/.local/share/ssh-route` と `~/.config/ssh-route` も削除する。
