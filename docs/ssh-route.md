# git の SSH 認証と署名の振り分け（ssh-route）

WSL の `git` では、SSH 認証を Linux の `ssh-agent`（固定ソケット）で行い、コミット署名のみ人間が承認するエージェントへ振り分ける。認証鍵は `keys ssh unlock` で 1Password から期限付きでロードし、署名鍵は Linux の `ssh-agent` に載せない。設計判断の経緯は `docs/decisions/0083-ssh-route.md` を参照する。

サーバとして使う私用の Mac では、GitHub への SSH 認証だけを、launchd で動く `ssh-agent` へ向ける。違いと手順は「サーバとして使う私用の Mac」の節に記載する。それ以外の節は WSL について述べる。

本文書は運用および切り戻しの手順を記載する。ほかの Mac・Windows・非 WSL Linux の設定は変更しない。

## 仕組みの要点

- **認証**: `git-ssh-route` が振り分ける。SSH 接続中で、接続元から転送されたエージェントが鍵一覧の鍵を保持していればそれを使用し、それ以外は固定ソケットの `ssh-agent` を使用する（Windows の 1Password ブリッジは使用しない）。
- **署名**: `git-sign-route` が振り分ける。SSH 接続中でなければ Windows の `op-ssh-sign-wsl.exe` へ渡し、SSH 接続中は転送エージェントが署名鍵を保持している場合のみ署名する（保持していなければ停止）。
- **固定ソケット**: `$XDG_RUNTIME_DIR/ssh-route/agent.sock` に配置する。`XDG_RUNTIME_DIR` が未設定の場合は固定ソケットを持たず、`/tmp` には配置しない。
- `GIT_SSH_COMMAND` を指定した呼び出しや、リポジトリ個別の `core.sshCommand` は本振り分けの対象外である。

## 初回設定

1. WSL で `chezmoi apply` を実行する。`ssh-agent` の systemd unit（`ssh-route-agent`）が有効化され、振り分けスクリプトが配置される。この時点では `gitconfig` は旧設定のままで `run chezmoi apply once more` と表示される。
2. 再度 `chezmoi apply` を実行する。配置先スクリプトが実行可能になったことを確認して `gitconfig` が切り替わり、`core.sshCommand` が `git-ssh-route`、`gpg.ssh.program` が `git-sign-route` を指す（スクリプト不在のまま `gitconfig` のみ切り替わることはない）。
3. `~/.config/ssh-route/keys` に Git 認証用の公開鍵を 1 行 1 本で記載する（未作成時のみ chezmoi が雛形を配置する。形式は次節参照）。
4. `keys ssh unlock` を実行する。

systemd のユーザーインスタンスが無効な WSL では手順 1 で警告が出て `ssh-agent` が起動しない。`/etc/wsl.conf` の `[boot]` に `systemd=true` を追加し、Windows 側から `wsl.exe --shutdown` を実行したうえで `chezmoi apply` をやり直す。

### 鍵の一覧

`~/.config/ssh-route/keys` は Git 管理外のマシン固有ファイルである。

- 1 行に公開鍵 1 本を `ssh-add -L` の出力形式（`ssh-ed25519 AAAA... コメント`）で記述する。
- 空行と `#` で始まる行はスキップする。
- 鍵の同一性は鍵種別と本体のみで判定し、コメントは無視する。
- 署名鍵（`user.signingkey`）は記載しない（記載すると `keys ssh unlock` が停止する）。
- 配置先は `XDG_CONFIG_HOME` を参照せず `~/.config/ssh-route/` に固定している。
- 鍵を追加・削除した場合は `keys ssh unlock` を再実行する。

WSL では `ssh-add -L` が Windows 側エージェントの鍵一覧を出力するため、Git 認証用の鍵行をそこから転記する。

## `keys ssh` の使い方

`keys ssh` は人間が実行するコマンドであり、`keys gh` と同じ操作体系で設計している。本体は `~/.local/share/ssh-route/keys-ssh.sh` にあり、`~/.local/bin/keys` が `bash` で起動する。ssh-route を配布していないホスト（WSL とサーバとして使う私用の Mac 以外）では、`keys ssh` は終了コード 2 で停止する。

- `keys ssh unlock [--lifetime <分>]`: 一覧の鍵を 1Password から固定ソケットへロードする（人間操作が必要）。
- `keys ssh lock`: 固定ソケットの鍵をすべて削除する（人間操作不要）。
- `keys ssh status`: エージェントの稼働状態とロード済み鍵を表示する（人間操作不要）。
- `keys ssh wait [--timeout <分>]`: 固定ソケットにいずれかの鍵がロードされるまで待機する（人間操作不要）。

SSH 鍵と gh の資格情報を一度に開く場合は `keys unlock [--lifetime <分>]` を使う。ssh-route の無いホストでは ssh を飛ばし、gh だけを開く。すでに開いている鍵とトークンも入れ直すため、実行するたびにすべての期限が延びる。`keys lock` と `keys status` も同じ順で両方を扱う。`keys ssh unlock` を実行してから `keys gh unlock` を実行し、`--lifetime` は `keys ssh` にだけ渡す。`keys ssh` が失敗しても `keys gh` は実行する。ただし `keys ssh` が引数不正（64）または中断（128 以上）で終わった場合は `keys gh` を実行しない。終了コードは最初に失敗したものとし、最後の行に `keys: ssh ok; gh exit 4` の形で結果を要約する。

`op`（Linux と macOS の `op signin`）のサインインは `keys unlock` 1 回につき 1 回で済む。各段は別プロセスのため、最初にサインインした段がセッションを `keys` の実行中だけ存在する一時ディレクトリ（0700、Linux では `XDG_RUNTIME_DIR` 配下）のファイルへ書き、後の段はそれを使う。`keys` の終了時（`Ctrl+C` を含む）にディレクトリを削除する。`keys gh unlock` を単独で実行した場合も、mine と org で同じように引き継ぐ。`op.exe`（Windows Hello）はセッションを発行しないため対象外である。

### `unlock`

- 鍵の有効期限は `~/.config/gh-auth/config.json` の `agentLifetimeMinutes`（現在 450 分）に従う。その回のみ変更する場合は `--lifetime` に 1〜1440 の整数（分）を指定する。
- stdin が TTY の場合のみ実行可能であり、非 TTY では何もせず終了コード 5 で停止する。
- 1Password を開く前に一覧各行の指紋とコメントを表示する。見覚えのない鍵が紛れていないか確認し、中止する場合は `Ctrl+C` を押す。
- 使用する CLI は SSH 接続中なら `op`、それ以外では `op.exe` が動作すれば `op.exe` である。ただし同じ PC の Windows からの SSH 接続（WSL で、接続元がループバックかこのホスト自身のアドレス。mirrored ネットワークでの Windows からの接続がこれにあたる）は SSH 接続でない場合と同じに扱い、`op.exe` が動作すれば `op.exe` を使う。NAT 構成の既定ゲートウェイからの接続は、Windows のポートプロキシ経由で別の PC から来た接続と区別できないため対象外とする。Herdr や `herdr-core` のペインでは、サーバー起動時の環境が残る。そのため、ペインの `SSH_CONNECTION` や `WSL_INTEROP` は今つないでいるクライアントと食い違う。`HERDR_ENV=1` または `HC_TERMINAL_SOCKET` / `HC_TERMINAL_ID` があるときは、`herdr-client-ssh`（WSL のみ配置）を使う。このコマンドが返す今のクライアントの `SSH_CONNECTION` で CLI を判定する。`herdr-client-ssh` は、ペインのソケットにつないでいるクライアントを `ss -xp` で探す。`herdr-core` では `HC_TERMINAL_SOCKET` を、旧 `herdr` では `HERDR_SOCKET_PATH` 由来の `*-client.sock` を見る。見つからなければ `/proc` を全走査し、各プロセスの `/proc/<pid>/environ` を読む。複数のクライアントがいる場合は、標準入力の端末の最終入力時刻（`w` の IDLE と同じ値）が最新のものを採る。端末を持たないローカルクライアント（Windows の `herdr-core connect` など）が混じるときは、その `WSL_INTEROP` を経由する。`OpenInputDesktop` と `GetLastInputInfo` で Windows のロック状態と最終入力経過時間を調べる。リモート側が新しくない限りローカルを採り、ロック中や取得失敗のときは SSH 側を採る。リモート側も非端末かつ Windows が一定時間以上無操作のときも SSH 側を採る。端末を持たないリモートクライアントのみ（`herdr --remote` の中継など）や時刻が同じときは SSH 側を採る。クライアントが見つからなければ、ペインの `SSH_CONNECTION` をそのまま使う。SSH で入った WSL のシェルは `wsl.exe` を経由しないため、`WSL_INTEROP` が空で Windows の PATH も付かず、そのままでは `op.exe` を起動できない。そこで `init.sh` は、`WSL_DISTRO_NAME` が空の WSL シェルで `wsl_restore_interop`（`~/.shell_common/wsl_interop.sh`）を呼ぶ。この関数は、プロセスが生きている最新の `/run/WSL/<pid>_interop` を `WSL_INTEROP` に設定し、`op.exe` を持つ WinGet の Links ディレクトリが Windows ユーザー 1 人分だけ見つかれば、そのディレクトリを PATH の末尾に足す。さらに `op.exe` の呼び出し時は、Session 0（非対話）の `WSL_INTEROP` を引き継ぐ Herdr ペインにも対応する。呼び出し環境のみ `herdr-client-ssh --interop` が返す生きているローカル側 `WSL_INTEROP` へ切り替える。未取得時や非対話ソケットのときは、`/run/WSL` にある最新の生きているソケットを使う。`SSHK_OP=op` または `SSHK_OP=op.exe` で明示指定できる（指定側が動作しない場合は他方へフォールバックせずエラー終了する）。1Password を開く前に、使う CLI とその理由を 1 行表示する。
- Linux 版 `op` は `OP_` で始まる環境変数をすべて除外して呼び出す。`keys unlock` が渡すセッションのファイル（`KEYS_OP_SESSION_FILE`）は例外とし、`OP_SESSION_` で始まる 1 行のみを受け付ける。
- ロード後、エージェントが一覧と一致する鍵のみを保持し署名鍵を含まないことを検証する（不一致なら全鍵削除）。検証後にロードされた鍵と元の 1Password アイテムタイトルを表示する。
- 秘密鍵は 1Password の出力をパイプで `ssh-add` へ渡し、`keys ssh` 自身は保持せず引数・ファイルのいずれにも残さない。
- `unlock` はロック待機せず、別の `keys ssh` が実行中であれば終了コード 9 で停止する。

### `unlock` が鍵をロードせず停止する条件

終了コード 2（設定不備）：

- 鍵一覧が存在しない、読めない、公開鍵が 0 本、または不正行を含む
- 鍵一覧に `user.signingkey` と同一の鍵が含まれる
- `gpg.ssh.defaultKeyCommand` が設定されている
- `user.signingkey` が読めない
- `agentLifetimeMinutes` が読めない、または正の整数でない
- `XDG_RUNTIME_DIR` が未設定、または core dump 無効化に失敗した
- `SSHK_OP` が `op` / `op.exe` 以外、または指定側が動作しない

終了コード 4（エージェントまたは 1Password 失敗）：

- `ssh-agent` が停止している（`systemctl --user start ssh-route-agent` 後に `keys ssh unlock` を再実行）
- 1Password のサインインまたは読み取りに失敗した
- 一覧の鍵に一致する 1Password アイテムが 0 件または 2 件以上ある
- ロード途中で失敗した、またはロード後の検証で一覧と一致しなかった（固定ソケットの鍵は全削除される）

その他の終了コード：

- `5`: stdin が端末でない
- `9`: 別の `keys ssh` が実行中
- `64`: 引数不正（`--lifetime` は 1〜1440 の整数を 1 回のみ指定可）

`gpg.ssh.defaultKeyCommand` 設定時に停止するのは、どの鍵で署名されるかを鍵一覧と照合できず、署名鍵をロードしていないことを保証できないためである。

### `lock` と `status`

- `lock` は鍵を全削除する。エージェント停止中でも鍵は未ロードのため終了コード 0 で終了する。別の `keys ssh` が実行中であれば最大 5 秒待機する。
- `status` は常に終了コード 0 で終了する。ロード済みの鍵は一覧に書いたコメントを鍵名として表示する（stdin からロードした鍵は `ssh-add -l` 上で `(stdin)` になるため）。

### `wait`

- 固定ソケットに何らかの鍵がロードされれば終了コード 0 で終了する（ロードされた鍵が一覧の鍵とは限らない）。
- `--timeout` は 1〜1440 の整数（分、既定 1440 分）であり、タイムアウト時は終了コード 10 となる。
- `Ctrl+C` で 130、`SIGTERM` で 143、`XDG_RUNTIME_DIR` 未設定で 2、引数不正で 64 を返す。
- 鍵値は読まず `op` も呼ばない。Claude アプリ等から AI が操作している際に、人間が別 Linux 端末で `keys ssh unlock` を実行するのを AI が待機する用途に使う。

## `git` 失敗時の案内

`git-ssh-route` は `ssh` が終了コード 255 で終了した場合のみ固定ソケットの状態を確認し、stderr に 1 行の案内を出力する（終了コードは `ssh` の値をそのまま返す）。

- `ssh-route: no key in the agent; run: keys ssh unlock ...`: 鍵がない（期限切れ含む）。`keys ssh unlock` を実行する（`keys ssh wait` で待機も可能）。
- `ssh-route: the agent is not running; ...`: エージェントに接続できない。案内に従い `systemctl --user start ssh-route-agent` を実行してから `keys ssh unlock` を実行する。
- 何も出力されない場合：鍵がロード済みか、転送エージェントを使用したケースである。

終了コード 255 はネットワーク断など認証以外の失敗でも返るため、鍵がない状態では無関係な失敗にも案内が付く。鍵不在時の失敗は約 1 秒で返り待機しない。Windows の前にいる場合でも、エージェント鍵が必要な接続先では事前に `keys ssh unlock` が必要である（dotfiles のリモートも SSH のため `chezmoi update` も unlock まで失敗する）。

## シェル起動時の案内

人間が開いたシェルは起動時に固定ソケットの状態を確認し、鍵がロード済みなら何も出さず、以下の状態のみ stderr へ 1 行出力する：

- `ssh-route: agent=no-key (unlock: keys ssh unlock)`: 鍵がない（期限切れ含む）
- `ssh-route: agent=stopped (systemctl --user start ssh-route-agent) (unlock: keys ssh unlock)`: エージェントに接続できない
- `ssh-route: agent=no-answer (unlock: keys ssh unlock)`: エージェントが 1 秒以内に応答しない

表示条件は `keys gh` と同じく `~/.config/gh-auth/config.json` の `promptOnShellStart` が `true` の場合である。AI セッションおよび非 TTY シェルでは出力しない。SSH 接続シェルでも転送エージェントが一覧の鍵を保持していれば出力しない（その場合 `git` は固定ソケットを使わないため）。

## 外部スキルの導入（APM）

`chezmoi apply` が実行する `apm install -g` は独自の `GIT_SSH_COMMAND` で `git` を起動するため `git-ssh-route` を経由せず、そのままでは Windows の 1Password ブリッジへ出て `Permission denied (publickey)` で失敗する。

WSL の導入スクリプトは、固定ソケットに鍵がロードされている場合のみ `apm install -g` の `SSH_AUTH_SOCK` を固定ソケットへ向ける。未ロード時は `SSH_AUTH_SOCK` を変更せず、導入失敗時に `keys ssh unlock` 後の `chezmoi apply` 再実行を案内する。手動で `apm install -g` を実行する場合はこの切り替えが効かないため、`keys ssh unlock` 後に `chezmoi apply` を実行する。

## SSH 接続中の署名

- SSH 接続中（`SSH_CONNECTION` が存在）の署名は、転送エージェントが署名鍵を保持している場合のみ成功し、保持していなければ Windows へ回さず終了コード 1 で停止する。停止した場合は `ssh -A` 等で転送付き再接続するか、Windows 側のシェルから署名する。
- SSH 経由で開始した `tmux` 等を切断後に Windows 側から再利用すると `SSH_CONNECTION` が残存するため停止する。この場合は Windows 側で開いたシェルから署名する。
- 署名承認ダイアログが毎回出るとは限らない（2 回連続署名で 1 回目のみ承認が出た実例あり）。承認頻度は 1Password と接続元エージェントの設定に依存する。
- 署名以外の `ssh-keygen` 呼び出し（検証等）はそのまま `ssh-keygen` へ素通しする。

「転送エージェント」とは、`SSH_AUTH_SOCK` が指すソケットのうち 2 秒以内に応答するもので、固定ソケット・Windows ブリッジ・`wsl2-ssh-agent` 既定ソケットを除いたものを指す（パス文字列ではなく実体の device / inode で比較する。2 秒のタイムアウトは `SSH_ROUTE_AGENT_TIMEOUT` で変更可能）。

## Mac から転送付きで接続する

接続元が Mac、接続先プラットフォームが `linux` の場合、1Password エージェントを接続先へ転送する設定を `dotfiles tailnet-ssh` が生成する。

1. 接続元 Mac で `dotfiles tailnet-ssh plan` を実行し、変更内容を確認する。
2. 表示されたハッシュを指定して `dotfiles tailnet-ssh sync --approve <ハッシュ>` を実行する。

接続先の `platform` は inventory から `~/.config/tailnet-ssh/settings.json` のホスト欄へ書き込まれる。この欄がない `settings.json` では再生成するまで転送されない（再生成手順は `docs/tailnet-ssh.md` 参照）。

- 転送対象は接続元が Mac かつ接続先 `platform` が `linux` のブロックのみであり、`ForwardAgent` と `IdentityAgent` の双方に 1Password エージェントのソケットパスを記載する。
- ログイン鍵は従来どおり端末ごとの秘密鍵ファイルを使用する。
- その他のブロックは `IdentityAgent none`・`ForwardAgent no` のまま維持する。
- `tailnet-ssh` が鍵登録に使う内部 SSH 呼び出しも `ForwardAgent=no` のままとする。

転送エージェントが一覧の鍵を保持していれば `git-ssh-route` はそちらを優先使用し、承認は接続元に出る。接続先 WSL のシェルは、転送エージェントが 2 秒以内に `ssh-add -l` へ応答する場合、`SSH_AUTH_SOCK` を Windows ブリッジで上書きしない。

## `ope` 系関数と `OPE_OP`

`ope`・`opr`・`opl` などの 1Password 経由関数は `OPE_OP` で使用する CLI を選択できる。

- **未設定または空文字（自動選択）**: `keys ssh` のルールに AI セッション条件と 15 秒上限を加えた判定を行う。`op.exe` が使えない場合はエラーにせず `op` へフォールバックする。
  - Windows ターミナルから開いた WSL シェル：`op.exe --version` が 15 秒以内に成功すれば `op.exe`（Windows 承認が出る）。
  - SSH 接続シェル（`SSH_CONNECTION` あり。Herdr のペインでは今つないでいるクライアントの値）：`op`（`op.exe` は起動しない）。同じ PC の Windows からの SSH 接続は除き、Windows ターミナルから開いた WSL シェルと同じ判定にする（`keys ssh` と同じ規則）。
  - AI セッション（`CLAUDECODE` / `CODEX_SANDBOX` / `GEMINI_CLI` / `CURSOR_AGENT` / `AI_AGENT` のいずれかが設定）：`op`（誰も見ていない Windows 画面へ承認を出さないため。TTY 有無は見ないため、AI 出力をパイプで受ける人間のシェルは自動選択のままになる）。
  - `op.exe` が存在しない／動作しない環境（macOS、非 WSL Linux 含む）：`op`。`op.exe` が PATH に無ければ何も表示しない。
  - `op.exe` が PATH にあるときは、どちらを使うかと理由を 1 行表示する。理由は `not over SSH`、`SSH from <接続元>`、`SSH from this PC's Windows`、`AI session`、`op.exe does not start` のいずれか。Herdr のペインでは `SSH` を `Herdr client over SSH` と、`not over SSH` を `Herdr client on this PC` と表示する。
- **`OPE_OP=op`**: `op.exe` を検証せず `op` を使用する。出力マスクが必要な場合や CI・ログ記録実行時に指定する（自動で `op.exe` を選んだ際の警告は stderr のみに出る）。
- **`OPE_OP=op.exe`**: 環境にかかわらず `op.exe` を使用する（Windows 承認が出る）。
- `op`・`op.exe` 以外の値や動作しない `op.exe` を指定した場合は終了コード 2 でエラー終了し、他方へ切り替えない。
- `op.exe` は Linux コマンドを直接起動できないため、`op run` 相当の操作は `op.exe inject` の出力を環境変数へ展開して Linux 側でコマンドを起動する。この方式では `op run` の出力マスクが効かない。そのため起動ごとに `ope: op.exe mode: secrets in the command output are not masked` を表示する。
- 1Password 参照の展開結果が複数行であっても、空行・末尾改行を含めてコマンドへ渡す（入力代入行に付けたマーカーで境界を判定）。
- 起動用 env ファイルは `名前=値` を 1 行ずつ記述する。キー・値前後の空白、値全体を囲む引用符、空行、行頭コメントは除去し、引用符内の空白と空値は保持する。
- 入力ファイル内で改行を含む値、変数展開、バックスラッシュ、行末コメント、`export` 接頭辞を使う場合は `OPE_OP=op` を指定する（Windows CLI 選択時はファイル番号と行番号を表示して終了コード 2 で停止する）。
- load 系操作（`ope -l`、`opl`、`oplg`）は `op`・`op.exe` ともに `inject` 出力をシェルへ読み込ませるため、値に `$(...)` があると実行される（従来挙動）。sh / bash ではパイプ先サブシェルで読み込むため呼び出し元シェルへ変数が残らないが、zsh では残る。
- `agent-vm` が呼び出す `op` の選択は本設定の対象外である。
- 自動選択の対象外として、`PATH` 先頭の別 `op.exe` や `SSH_CONNECTION` を引き継がない tmux ペインがある（Herdr のペインは対象）。

## サーバとして使う私用の Mac

対象は、chezmoi のデータで `is_private_machine` が `true`、`mac_role` が `server` の Mac である。GitHub への SSH 認証だけを、launchd で動く `ssh-agent` に向ける。GUI にログインしていなくても、SSH の端末から使える。決定の内容は `docs/decisions/0107-ssh-route-mac-server.md` を参照する。

### WSL との違い

| 項目             | WSL                                     | サーバとして使う私用の Mac                           |
| ---------------- | --------------------------------------- | ---------------------------------------------------- |
| 固定ソケット     | `$XDG_RUNTIME_DIR/ssh-route/agent.sock` | `~/.cache/ssh-route/run/agent.sock`                  |
| agent の起動     | systemd の `ssh-route-agent`            | launchd の `user/<uid>/com.berlysia.ssh-route.agent` |
| 対象の接続先     | すべて                                  | `github.com` だけ                                    |
| 鍵の用途         | 制限なし                                | `github.com` への接続だけ                            |
| 転送エージェント | 一覧の鍵を持っていれば優先する          | 使わない                                             |
| commit の署名    | `git-sign-route` が振り分ける           | 変更しない。画面の前で 1Password が署名する          |

### 初回設定

1. `chezmoi apply` を実行する。agent が launchd に登録され、スクリプトが配置される。`git` の接続方法はまだ変わらない。
2. `~/.config/ssh-route/keys` に、GitHub の認証用の公開鍵を書く。形式は「鍵の一覧」と同じである。画面にログインして 1Password のアプリを起動した状態なら、Mac の端末で `ssh-add -L` を実行すると公開鍵を確かめられる。
3. `keys ssh unlock` を実行する。
4. `~/.local/bin/git-ssh-route -T git@github.com` を実行する。画面の承認なしで、GitHub が利用者名を返せば成功である。GitHub はシェルを提供しないため、成功しても終了コードは 1 になる。
5. もう一度 `chezmoi apply` を実行する。`core.sshCommand` が `git-ssh-route` になり、`git` が固定ソケットの agent を使い始める。

手順 4 が失敗したら、手順 5 へ進まず「対象の Mac を元に戻す」に従う。

### 使い方

1. `keys ssh unlock` を実行する。gh の資格情報も一緒に開くときは `keys unlock` を使う。SSH の端末では、1Password のパスワードをその端末で入力する。
2. 使い終わったら `keys ssh lock` を実行する。実行しなくても、期限が来れば鍵は消える。期限はスリープ中も進む。

`keys ssh unlock` は、agent が launchd に登録されていなければ登録し、応答を待ってから 1Password を開く。再起動した後も、SSH でつないで `keys ssh unlock` を実行すればよい。

鍵を載せた後、`keys ssh unlock` は agent に署名を求める。agent が `agent refused operation` で拒めば、GitHub 以外には使えない状態になっている。署名できた場合と、ほかの理由で失敗した場合は、すべての鍵を消して終了コード 4 で止まる。確認の途中で `Ctrl+C` を押したときと SSH が切れたときも、鍵を消す。

### 直接の `ssh` でも使う

`ssh git@github.com` のように `git` を通さない接続は、標準では対象にしない。対象にするには、`~/.ssh/config` に次の 1 行を書く。

```
Include ~/.config/ssh-route/ssh_config
```

この行は、`IdentityAgent` を書いたどの行よりも前に置く。`ssh` は、同じ設定が複数あると最初の値を使うためである。`tailnet-ssh` の管理ブロックがある場合は、その直後に置く。ブロックの中に書くと、次の同期で消える。

`github.com` への接続で、固定ソケットの agent に鍵があるときだけ効く。鍵がなければ、今の設定のまま接続する。`ssh -G github.com | grep -i identityagent` で、使われる agent を確かめられる。やめるときは、この行を消す。

### 鍵がないとき

`git-ssh-route` は、gh-auth がサインイン方法を決めるのと同じ規則で、画面の前で使っているかを判定する。

- 画面の前で使っていると判定した場合は、1Password の agent に任せる。今までどおり、画面で承認する。
- それ以外の場合は、画面に承認を出さずに失敗する。固定ソケットの agent が鍵を持っていないことと、`keys ssh unlock` を、stderr の 1 行で案内する。

鍵が載っているのに GitHub への接続が拒まれるときは、GitHub がホスト鍵を替えた可能性がある。次の手順で確かめる。

### GitHub のホスト鍵を更新する

鍵の用途の制限には、`home/dot_local/share/ssh-route/github_known_hosts` に固定した 3 種類のホスト鍵を使う。`keys ssh unlock` は、このファイルに `github.com` の 3 行以外が書かれていると、終了コード 2 で止まる。

1. 公開されているホスト鍵を取得する。

   ```bash
   curl -fsS https://api.github.com/meta | jq -r '.ssh_keys[] | "github.com " + .' > /tmp/github_known_hosts
   ```

2. `ssh-keygen -lf /tmp/github_known_hosts` で指紋を表示し、GitHub Docs の「GitHub's SSH key fingerprints」に書かれた値と照合する。
3. 3 種類とも一致した場合だけ、repo のファイルと、`tests/ssh-route-hostkeys.test.ts` にある指紋を書き換える。
4. レビューを経て `chezmoi apply` を実行し、`keys ssh unlock` をやり直す。

### 制約

- `ssh.github.com` の 443 番ポートを使う接続は対象にしない。引数と環境を変えずに `ssh` を実行する。
- `apm install -g` は `git-ssh-route` を経由しない。導入スクリプトが `SSH_AUTH_SOCK` を固定ソケットに向けるのは、鍵が載っているときだけである。`~/.ssh/config` に `IdentityAgent` があると、そちらが優先され、1Password の承認が要る。「直接の `ssh` でも使う」の `Include` を書けば、鍵があるときは承認なしで通る。
- 載せた鍵は GitHub でしか使えないため、`apm.yml` には GitHub 以外の SSH の取得先を書かない。
- SSH だけでつないでいるときに commit へ署名する手段は用意していない。

### 対象の Mac を元に戻す

動かないときは、`git -c core.sshCommand=ssh <コマンド>` で、切り替える前と同じ経路を使える。元に戻すときは、次の手順に従う。

1. `home/.chezmoitemplates/ssh-route-mode` を、macOS で `none` を返すように変える。この仕組みを入れた変更の取り消しは使わない。片付けのスクリプトも一緒に消え、agent とファイルが残るためである。
2. `chezmoi apply` を実行する。`core.sshCommand` が `ssh` に戻り、agent が止まり、配置したファイルが消える。
3. `git config --global --includes --get core.sshCommand` が `ssh` を返すことを確かめる。

`mac_role` を `desktop` に変えて `chezmoi init` と `chezmoi apply` を実行しても、同じように片付く。この場合は、gh の資格情報を扱う gh-auth も、画面へのログインを前提とする動かし方に変わる。

片付けの後も、`~/.config/ssh-route/keys` と `~/Library/Logs/ssh-route-agent.log` は残る。`~/.ssh/config` に書いた `Include` の行も残るが、`ssh` はないファイルを無視するので、接続には影響しない。

agent を止められなかったときと、`core.sshCommand` がまだ `git-ssh-route` を指しているときは、警告を出してファイルを消さない。原因を直してから `chezmoi apply` をやり直す。

## WSL の切り戻し手順

必ず先に `gitconfig` を戻してからファイルを削除する。順序が逆になると次回 `apply` まで WSL の `git` 通信が停止する。

1. 本リポジトリで 2 つのテンプレート（`home/dot_gitconfig.tmpl`、`home/dot_gitconfig_gpg_ssh.tmpl`）の振り分けスクリプト指定を取り消し、`chezmoi apply` を実行する（WSL では配置先スクリプトが実行可能な場合のみ振り分けスクリプトを指す）。
   - `core.sshCommand` を `ssh` に戻す。
   - `gpg.ssh.program` を Windows の `op-ssh-sign-wsl.exe` に戻す。
2. 値が戻ったことを以下で確認する：
   - `git config --global --includes --get core.sshCommand`
   - `git config --global --includes --get gpg.ssh.program`
3. `ssh-agent` の unit を停止・無効化する：`systemctl --user disable --now ssh-route-agent`
4. 配置先スクリプトを削除する：
   - `~/.local/bin` の `git-ssh-route`、`git-sign-route`（`keys` は gh-auth と共用のため残す）
   - `~/.local/share/ssh-route`
5. `~/.config/ssh-route` を削除する。

## 実機確認済み事項と未確認事項

確認環境は WSL 端末と接続元 Mac である。

- `chezmoi apply` の 2 回実行で `gitconfig` が両振り分けスクリプトへ切り替わること
- `keys ssh unlock` が Windows 側端末（Windows 承認）と非転送 SSH 端末（Linux `op`）の双方で成功すること（`lock`・`status`・`wait` も成功）
- 起動済み AI セッション（再起動なし）から `git fetch` が成功し、`ssh -v` で Linux `ssh-agent` 鍵の使用を確認したこと
- `keys ssh lock` 状態の `git fetch` が約 1 秒で失敗し案内が出ること
- Windows 側端末で署名付きコミットが Windows 承認で作成できること
- `ssh-agent` の unit が active でソケットディレクトリ権限が `0700` であること
- Mac から転送付き SSH 接続した端末で、`keys ssh lock` 状態のまま `git fetch` と署名付きコミットが成功すること
- `op.exe` は Windows ターミナルから開いた WSL でのみ呼べ、SSH 接続端末では見つからないこと、および承認が使い回されず別タブで再承認が出ること
- Linux `op` の出力および行末 CR を除いた `op.exe` の出力がいずれも `ssh-add` でロードできること
- `op.exe inject` が stdin の雛形から LF 末尾・複数行保持で値を返すこと
- 以前ディスク鍵で認証していた GitHub 鍵を削除後、その鍵単体では認証できないこと

モックの `ssh` / `ssh-add` テストのみで確認したのは、転送エージェント判別の各分岐と鍵一覧読み取り不可時の挙動である。

実機未確認の項目は以下のとおりである（確認予定は `docs/plans/ssh-route-followups.md` に記載）：

- 転送エージェント経由の署名承認が接続元にどう表示されるか
- 承認を押さない場合の失敗までの所要時間
- 承認キャッシュ期限切れ後の署名で再承認が出るか
- `OPE_OP` 未指定関数の Windows 側端末での通し動作
