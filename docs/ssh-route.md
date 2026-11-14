# WSL の git の SSH 認証と署名（ssh-route）

WSL の git は、SSH の認証を Linux の ssh-agent（固定ソケット）で行い、commit の署名を人が承認するエージェントにだけ出す。
認証用の鍵は、`sshk unlock` で 1Password から期限つきで載せる。
署名の鍵は Linux の ssh-agent に載せない。
決めたことと理由は `docs/decisions/0083-ssh-route.md` にある。
この文書は、使う人と、戻す人のための手順を書く。
振り分けるのは WSL の gitconfig だけで、macOS、Windows、WSL でない Linux は変えない。

## 仕組みの要点

- 認証は `git-ssh-route` が振り分ける。SSH 接続中で、接続元から転送されたエージェントが鍵の一覧の鍵を持てば、それを使う。それ以外は固定ソケットの ssh-agent を使い、Windows の 1Password への橋は使わない
- 署名は `git-sign-route` が振り分ける。SSH 接続中でなければ、Windows の `op-ssh-sign-wsl.exe` に渡す。SSH 接続中は、転送されたエージェントが署名の鍵を持つときだけ署名し、持たなければ止まる
- 固定ソケットの場所は `$XDG_RUNTIME_DIR/ssh-route/agent.sock` である。`XDG_RUNTIME_DIR` が無ければ固定ソケットは無く、`/tmp` には置かない
- `GIT_SSH_COMMAND` を設定した呼び出しと、リポジトリごとの `core.sshCommand` は、この振り分けの対象にならない

## 初回の設定

1. WSL で `chezmoi apply` を実行する。ssh-agent の unit（`ssh-route-agent`）が有効になり、振り分けスクリプトが配置される。この時点では gitconfig は前の値のままで、`run chezmoi apply once more` と出る
2. もう一度 `chezmoi apply` を実行する。配置先のスクリプトが実行可能になったので、gitconfig が切り替わる。`core.sshCommand` は `git-ssh-route` を、`gpg.ssh.program` は `git-sign-route` を指す。スクリプトが無いまま gitconfig だけが切り替わることはない
3. `~/.config/ssh-route/keys` に、git の認証に使う鍵の公開鍵を 1 行に 1 本ずつ書く。雛形は無いときだけ chezmoi が置く。書き方は次の節にある
4. `sshk unlock` を実行する

systemd のユーザーインスタンスが無い WSL では、手順 1 で警告が出て、ssh-agent は動かない。`/etc/wsl.conf` の `[boot]` に `systemd=true` を加える。その後、Windows から `wsl.exe --shutdown` を実行し、`chezmoi apply` をやり直す。

### 鍵の一覧

`~/.config/ssh-route/keys` は追跡しないファイルで、マシンごとに持つ。

- 1 行に公開鍵 1 本を、`ssh-add -L` が出す形（`ssh-ed25519 AAAA... コメント`）で書く
- 空行と `#` で始まる行は読み飛ばす
- 鍵の同一性は、種類と本体だけで決める。コメントは見ない
- 署名の鍵（`user.signingkey`）は書かない。書くと `sshk unlock` が止まる
- 一覧の置き場は、`XDG_CONFIG_HOME` を見ず `~/.config/ssh-route/` に固定している
- 鍵を追加したり消したりしたら、`sshk unlock` を実行し直す

WSL では、`ssh-add -L` が Windows 側のエージェントの鍵を出す。git で認証に使う鍵の行を、そこから写す。

## sshk の使い方

`sshk` は人が打つコマンドで、ghk と同じ作法で作ってある。

- `sshk unlock [--lifetime <分>]`: 一覧の鍵を 1Password から固定ソケットに載せる。人の操作が要る
- `sshk lock`: 固定ソケットの鍵をすべて消す。人の操作は要らない
- `sshk status`: エージェントが動いているかと、載っている鍵を表示する。人の操作は要らない
- `sshk wait [--timeout <分>]`: 固定ソケットに何かの鍵が載るまで待つ。人の操作は要らない

### unlock

- 鍵の期限は、`~/.config/gh-auth/config.json` の `agentLifetimeMinutes`（今は 450 分）である。その回だけ変えるときは `--lifetime` に 1〜480 の整数（分）を渡す
- 標準入力が端末のときだけ動く。端末でなければ、何もせずに終了コード 5 で止まる
- 1Password を開く前に、一覧の各行の指紋とコメントを表示する。見覚えのない鍵が増えていないかを、ここで見る。止めるときは Ctrl+C を押す
- 使う CLI は、SSH 接続中なら `op`、それ以外では `op.exe` が動けば `op.exe` である。`SSHK_OP=op` か `SSHK_OP=op.exe` で指定できる。指定した側が動かなければ、もう一方へ切り替えず、エラーで止まる。1Password を開く前に、どちらの承認を待っているかを 1 行表示する
- Linux の `op` は、`OP_` で始まる環境変数をすべて除いて呼ぶ
- 載せた後、エージェントが一覧と同じ鍵だけを持ち、署名の鍵を持たないことを確かめる。違えば全部消す。確かめた後に、載った鍵と、元の 1Password の項目の題を表示する
- 秘密鍵は、1Password の出力を `ssh-add` に pipe で渡す。`sshk` 自身は保持せず、引数とファイルのどちらにも残さない
- `unlock` は待たない。別の `sshk` が動いていれば、終了コード 9 で止まる

### unlock が鍵を載せずに止まる条件

終了コード 2（設定の不備）になるもの:

- 一覧が無い、読めない、公開鍵が 0 本、読めない行がある
- 一覧に `user.signingkey` と同じ鍵がある
- `gpg.ssh.defaultKeyCommand` が設定されている
- `user.signingkey` が読めない
- `agentLifetimeMinutes` が読めない、または正の整数でない
- `XDG_RUNTIME_DIR` が未設定、または core dump を無効にできていない
- `SSHK_OP` が `op` と `op.exe` 以外、または指定した側が動かない

終了コード 4（エージェントか 1Password の失敗）になるもの:

- ssh-agent が動いていない。`systemctl --user start ssh-route-agent` を実行してから、`sshk unlock` を打つ
- 1Password のサインインや読み取りに失敗した
- 一覧の鍵に一致する 1Password の項目が 0 件か 2 件以上ある
- 載せる途中で失敗した、または載せた後に一覧と一致しなかった。固定ソケットの鍵はすべて消える

そのほかの終了コード:

- 5: 標準入力が端末でない
- 9: ほかの `sshk` が動いている
- 64: 引数が不正である。`--lifetime` は、1〜480 の整数を 1 回だけ指定できる

`gpg.ssh.defaultKeyCommand` があると止まるのは、どの鍵で署名されるかを一覧と照らせず、署名の鍵を載せないことを確かめられないからである。

### lock と status

- `lock` は鍵をすべて消す。エージェントが動いていなくても、鍵は載っていないので終了コード 0 で終わる。ほかの `sshk` が動いていれば、最大 5 秒待つ
- `status` は常に終了コード 0 で終わる。載っている鍵は、一覧に書いたコメントを鍵の名前にして表示する。標準入力から載せた鍵は、`ssh-add -l` では名前が `(stdin)` になるからである

### wait

- 固定ソケットに何かの鍵が載れば、終了コード 0 で終わる。載った鍵が一覧の鍵とは限らない
- `--timeout` は 1〜480 の整数（分）で、既定は 60 分である。時間切れは終了コード 10 になる
- Ctrl+C で止めると 130、SIGTERM で止めると 143 になる。`XDG_RUNTIME_DIR` が未設定なら 2、引数が不正なら 64 になる
- 鍵の値は読まず、`op` も呼ばない。Claude のアプリから AI が操作しているとき、人が別の Linux 端末で `sshk unlock` を打つのを AI が待つために使う

## git が失敗したときの案内

`git-ssh-route` は、`ssh` が終了コード 255 で終わったときだけ、固定ソケットの状態を見て、案内を stderr に 1 行出す。終了コードは `ssh` のものを返す。

- `ssh-route: no key in the agent; run: sshk unlock ...` と出たら、鍵が無い（期限切れを含む）。`sshk unlock` を打つ。`sshk wait` で待つこともできる
- `ssh-route: the agent is not running; ...` と出たら、エージェントに繋がらない。案内の `systemctl --user start ssh-route-agent` を打ってから、`sshk unlock` を打つ
- 何も出ないのは、鍵が載っているか、転送されたエージェントを使ったときである

255 は認証以外の失敗（ネットワーク断など）でも出る。鍵が無いときは、無関係な失敗にも案内が付く。

鍵が無いときの失敗は 1 秒ほどで起き、待たない。Windows の前でも、エージェントの鍵が要る接続先では、認証の前に `sshk unlock` が要る。dotfiles の remote は SSH なので、`chezmoi update` も unlock まで失敗する。

## シェルの起動時の案内

人が開いたシェルは、起動時に固定ソケットの状態を見る。鍵が載っていれば何も出さない。次のときだけ、stderr に 1 行出す。

- `ssh-route: agent=no-key (unlock: sshk unlock)`: 鍵が無い（期限切れを含む）
- `ssh-route: agent=stopped (systemctl --user start ssh-route-agent) (unlock: sshk unlock)`: エージェントに繋がらない
- `ssh-route: agent=no-answer (unlock: sshk unlock)`: エージェントが 1 秒以内に答えない

案内を出す条件は ghk の案内と同じで、`~/.config/gh-auth/config.json` の `promptOnShellStart` が true のときである。AI のセッションと、端末につながっていないシェルでは出さない。SSH で入ったシェルでは、転送されたエージェントが一覧の鍵を持っていれば出さない。そのとき git は固定ソケットを使わないからである。

## 外部スキルの導入（APM）

`chezmoi apply` が実行する `apm install -g` は、git を自前の `GIT_SSH_COMMAND` で動かすので、`git-ssh-route` を通らない。そのままでは認証が Windows の 1Password への橋に出て、`Permission denied (publickey)` で失敗する。

WSL の導入スクリプトは、固定ソケットに鍵が載っているときだけ、`apm install -g` の `SSH_AUTH_SOCK` を固定ソケットに向ける。鍵が載っていないときは `SSH_AUTH_SOCK` を変えない。その状態で導入に失敗すると、`sshk unlock` を打ってから `chezmoi apply` をやり直す案内を出す。

`apm install -g` を手で打つときは、この切り替えが効かない。`sshk unlock` の後に `chezmoi apply` を使う。

## SSH 接続中の署名

- SSH 接続中（`SSH_CONNECTION` がある）の署名は、転送されたエージェントが署名の鍵を持つときだけ成功する。持たなければ、終了コード 1 で止まる。Windows へは回さない。止まったときは、`ssh -A` などで転送つきで再接続するか、Windows の前で開いたシェルから署名する
- SSH で始めた tmux などを、接続が切れた後に Windows の前から使うと、`SSH_CONNECTION` が残るので止まる。この場合は Windows の前で開いたシェルから署名する
- 署名の承認が出るのは、署名のたびとは限らない。署名を 2 回続けたとき、Windows の承認は 1 回目だけ出た。承認を毎回求めるかは、1Password と接続元のエージェントの設定で決まる
- 署名でない `ssh-keygen` の呼び出し（検証など）は、そのまま `ssh-keygen` に渡る

「転送されたエージェント」は、`SSH_AUTH_SOCK` が指すソケットのうち、2 秒以内に答えるものを指す。次のソケットは除く。固定ソケット、Windows への橋、`wsl2-ssh-agent` の既定のソケットは除く。パスの文字列ではなく、解決した実体（device と inode）で比べる。2 秒の待ちは `SSH_ROUTE_AGENT_TIMEOUT` で変えられる。

## Mac から転送つきで入る

接続元が Mac で、接続先の platform が linux のとき、1Password のエージェントを接続先へ転送する。設定は `dotfiles tailnet-ssh` が生成する。

1. 接続元の Mac で、`dotfiles tailnet-ssh plan` を実行し、表示された変更を確かめる
2. 表示されたハッシュを指定して、`dotfiles tailnet-ssh sync --approve <ハッシュ>` を実行する

接続先の platform は、inventory から書き込まれる。書き込み先は、`~/.config/tailnet-ssh/settings.json` のホストごとの欄である。この欄が無い settings.json では、作り直すまで転送しない。作り直しの手順は `docs/tailnet-ssh.md` にある。

- 転送するのは、接続元が Mac で、接続先の platform が linux のブロックだけである。`ForwardAgent` に 1Password のエージェントのソケットのパスを書き、`IdentityAgent` にも同じソケットを書く
- ログインに使う鍵は、これまでどおり端末ごとの秘密鍵ファイルである
- ほかのブロックは `IdentityAgent none` と `ForwardAgent no` のままである
- `tailnet-ssh` が鍵の登録に使う内部の ssh 呼び出しは、`ForwardAgent=no` のままである

転送されたエージェントが一覧の鍵を持てば、`git-ssh-route` はそちらを先に使い、承認は接続元に出る。接続先の WSL のシェルは、`SSH_AUTH_SOCK` を Windows への橋で上書きしない。転送されたエージェントが 2 秒以内に `ssh-add -l` へ答えるときである。

## ope 系の関数と `OPE_OP`

`ope`、`opr`、`opl` などの 1Password 経由の関数は、`OPE_OP` で使う CLI を選べる。

- 未設定と空文字は、自動で選ぶ。sshk の規則に、AI のセッションの条件と 15 秒の上限を加えたものである。`op.exe` が使えなければ、エラーにせず `op` を使う。場面ごとの既定は次のとおりである
  - Windows のターミナルから開いた WSL のシェル: `op.exe --version` が 15 秒以内に成功すれば `op.exe`。Windows の承認が出る
  - SSH で入ったシェル（`SSH_CONNECTION` がある）: `op`。`op.exe` は起動しない
  - AI のセッション: `op`。次の環境変数のどれかがあれば該当する。`CLAUDECODE`、`CODEX_SANDBOX`、`GEMINI_CLI`、`CURSOR_AGENT`、`AI_AGENT`。誰も見ていない Windows に承認を出さないためである。端末の有無は見ないので、AI の出力を pipe で受ける人のシェルは、自動の選び方のままになる
  - `op.exe` が無い、または動かない環境（macOS、WSL でない Linux を含む）: `op`。何も表示しない
- `OPE_OP=op` にすると、`op.exe` を確かめずに `op` を使う。出力のマスクが要るときや、CI やログに残る実行では、これを付ける。自動で `op.exe` を選んだ警告は stderr にしか出ない
- `OPE_OP=op.exe` にすると、場面にかかわらず `op.exe` を使う。Windows の前で、Windows の承認が出る
- `op` と `op.exe` 以外の値や、動かない `op.exe` は、エラーで終了コード 2 になる。もう一方へは切り替えない
- `op.exe` は Linux のコマンドを起動できない。そのため、`op run` を使う操作は、`op.exe inject` の出力を環境変数にして、Linux 側でコマンドを起動する。この方式では、`op run` が行う出力のマスクが無い。起動のたびに `ope: op.exe mode: secrets in the command output are not masked` と出る。自動で選んだときは、続けて次の行も出る: `ope: op.exe was chosen automatically; set OPE_OP=op to use the Linux CLI`
- 1Password の参照を展開して値が複数行になっても、空行と末尾の改行を含めてコマンドに渡す。入力の代入行に付けた目印で、出力のどこから次の値が始まるかを判定する。
- 起動用の env ファイルには `名前=値` を 1 行ずつ書く。キーと値の前後の空白、値全体を囲む引用符、空行、行頭のコメントは取り除く。引用符の内側にある空白と空の値は保つ。
- 入力ファイル内で改行を含む値、変数展開、バックスラッシュ、値の後ろのコメント、`export` 接頭辞を使う場合は `OPE_OP=op` を付ける。Windows の CLI を選んだ場合は、ファイルの番号と入力行の番号を表示し、終了コード 2 で止まる。
- load の操作（`ope -l`、`opl`、`oplg`）は、`op` でも `op.exe` でも、`inject` の出力をシェルに読み込ませる。値に `$(...)` があると実行される。これは以前からの動きである。sh と bash では、パイプの先のサブシェルで読み込むので、読み込んだ変数が呼び出したシェルに残らない。zsh では残る
- agent-vm が呼ぶ `op` の選択は、この設定の対象外である
- 自動の選び方の守備範囲の外に、PATH の先頭にある別の `op.exe` と、`SSH_CONNECTION` を引き継がなかった tmux のペインがある

## 戻し方

先に gitconfig を戻し、その後でファイルを消す。順序を逆にすると、次の apply まで WSL の git の通信が止まる。

1. この repo で、2 つのテンプレートが振り分けスクリプトを指す変更を取り消してから、`chezmoi apply` を行う
   - `core.sshCommand` は `ssh` に戻す
   - `gpg.ssh.program` は Windows の `op-ssh-sign-wsl.exe` に戻す
   - 元になるテンプレートは `home/dot_gitconfig.tmpl` と `home/dot_gitconfig_gpg_ssh.tmpl` である。WSL では、配置先のスクリプトが実行可能なときだけ振り分けスクリプトを指す
2. 値が戻ったことを、次の 2 つで確かめる
   - `git config --global --includes --get core.sshCommand`
   - `git config --global --includes --get gpg.ssh.program`
3. ssh-agent の unit を止めて無効にする。`systemctl --user disable --now ssh-route-agent`
4. 配置先のスクリプトを消す。対象は次のとおり
   - `~/.local/bin` の `git-ssh-route`、`git-sign-route`、`sshk`
   - `~/.local/share/ssh-route`
5. `~/.config/ssh-route` を消す

## 実機で確かめたことと、確かめていないこと

確かめたのは、WSL の端末と接続元の Mac である。

- `chezmoi apply` を 2 回実行すると、gitconfig が両方の振り分けスクリプトに切り替わる
- `sshk unlock` は、Windows の前の端末（Windows の承認）と、転送なしの SSH で入った端末（Linux の `op`）の両方で成功した。`lock`、`status`、`wait` も成功した
- 起動済みの AI のセッション（再起動なし）から `git fetch` が成功した。`ssh -v` で、Linux の ssh-agent の鍵を使ったと確かめた
- `sshk lock` の状態の `git fetch` は 1 秒で失敗し、案内が出る
- Windows の前の端末で、署名つき commit が Windows の承認で作れる
- ssh-agent の unit は active で、ソケットのディレクトリは 0700 である
- Mac から転送つきで入った端末では、`sshk lock` の状態で `git fetch` が成功し、署名つき commit が作れる
- `op.exe` は、Windows のターミナルから開いた WSL でだけ呼べ、SSH で入った端末では見つからない。承認は使い回されず、別のタブの `op.exe` に承認がもう一度出た
- Linux の `op` の出力は `ssh-add` で載り、行末の CR を除いた `op.exe` の出力も載った
- `op.exe inject` は標準入力の雛形を受けて値を返す。出力の末尾は LF で、複数行の値（秘密鍵の欄）は複数行で返る
- 以前ディスクの鍵で通っていた GitHub の認証は、その鍵を GitHub から外した。外した後、この鍵だけでは GitHub に認証できないことを確かめた

偽の `ssh` と `ssh-add` を使うテストだけで確かめたものは、転送エージェントの見分けの各分岐と、一覧が読めないときの動きである。

実機で確かめていないものは、次のとおりである。確かめる予定は `docs/plans/ssh-route-followups.md` にある。

- 転送されたエージェントでの署名の承認が、接続元にどう出るか
- 承認を押さないときの、失敗までの時間
- 承認の記憶の期限を超えた後の署名で、承認が再び出るか
- `OPE_OP` を付けない関数の、Windows の前での通し
