# agent-vm: claude / codex を OrbStack の隔離マシンで動かす

## 1. 概要

`agent-vm` は、macOS 上で `vclaude` / `vcodex` を実行した際に、そのリポジトリ専用の OrbStack 隔離マシン（isolated machine）内でツールを起動する仕組みである。素の `claude` / `codex` は `agent-vm` を経由せずホスト上でそのまま動作する。VM 内で動かすかどうかは実行するコマンド名で選択する（`docs/decisions/0034-agent-vm-opt-in.md` 参照）。

隔離マシンは `--isolated --isolate-network --forward-ssh-agent` で作成されるため、ホストのホームディレクトリ全体や `mac` コマンドによるホスト操作には到達できない。dotfiles（設定・hooks・skills）は VM 内から読み取れるが、ホスト側の原本は VM から書き換えられない。VM に渡すのはリポジトリの追跡対象ファイル（tracked files）を毎回コピーした専用複製であり、VM が何を書き込んでもホスト原本には影響しない。

1Password のシークレットと SSH 署名は macOS 側で完結したまま利用できる。シークレットは起動のたびに macOS 側の `op` で解決してから VM へ渡し、SSH の署名・認証は 1Password の SSH agent を agent forwarding で利用する。いずれも認証情報自体は VM に保存しない。

VM に配置されるのは `.chezmoiignore` の VM ブロックに記載されたファイルのみである。VM 用ツールの導入と VM 向け設定の絞り込み（Claude / Codex の MCP、音声通知 hook）は bootstrap が実行する。

## 2. 初回セットアップ

1. `chezmoi apply` を実行する（Homebrew cask で OrbStack が導入される）。
2. OrbStack を一度起動し、初回セットアップを完了する。
3. `chezmoi init` を実行し、設定に `agent_vm` キーを追加する（未実行でもテンプレート側が `dig "agent_vm" false .` で参照するため既定値 `false` のホスト扱いとして動作する）。
4. 1Password の SSH agent 設定で、承認を毎回アプリごとに要求する設定を選択する。agent forwarding は承認期間中エージェントの全鍵を VM から利用可能にするため、承認済みの VM が任意のタイミングで鍵を使えないようにする（`private-skills` の clone もこの経路で行う）。

## 3. 普段の使い方

VM で動かしたい場合はリポジトリ内で `vclaude` または `vcodex` を実行する（引数はそのまま `claude` / `codex` へ渡される）。`agent-vm claude` / `agent-vm codex` も同一動作である。素の `claude` / `codex` はホストで動作し、VM には入らない。

そのリポジトリで初回起動する場合のみマシン作成を待つ（進捗は段階ごとに 1 行ずつ表示）。リポジトリごとのマシンは bootstrap 済みの golden machine（`agent-vm-golden`）の clone で作成する。待ち時間の目安は以下のとおりである：

- **最初の 1 台**: golden machine の作成を待つ（数分。Ubuntu ミラーが遅い場合は延びる）
- **2 台目以降**: golden machine の clone から起動する（数秒）
- **dotfiles 変更後の最初の新規作成**: golden machine の差分更新時間だけ待つ（変更量に応じて変動）

`agent-vm golden refresh` を実行すればこれらの待ち時間を事前に済ませられるため、初回セットアップの最後に一度実行しておくとよい。`agent-vm prewarm` はマシン作成と dotfiles 適用までをツール起動なしで実行する。

マシン設定は起動ごとに照合され、差分がある場合は内容を表示して起動を停止する。既存マシンを作り直すには、ホスト側で `agent-vm rm <repo>` を実行した後、同じリポジトリで `agent-vm claude` または `agent-vm codex` を起動する。

Claude と Codex はマシンごとに初回のみログインが必要である。表示された URL を macOS のブラウザで開いて承認し、認証コードを VM 側へ貼り付ける。2 回目以降はマシン内に保存された認証情報でそのまま起動する。

### VM でブラウザを使う

VM 内の Claude は `playwright` と `chrome-devtools` の MCP を通じて VM 内のヘッドレスブラウザを操作できるため、dev server の画面確認（スクリーンショット、DOM スナップショット、パフォーマンストレース）を VM 内で完結できる（`drawio` MCP は VM では使用しない）。

- **Codex では利用不可**: VM の Codex にはブラウザ系 MCP を載せていないため、ブラウザ操作が必要な場合は同じ VM の Claude を使用する。
- **dev server は `portless` で起動する**:
  - VM 内で `portless run <dev コマンド>` を実行する（例：`portless run pnpm dev`）。
  - linked worktree ではブランチ名が付与され `http://<branch>.<app>.localhost:<port>` となる。
  - アプリ名は `package.json` の `name`、存在しない場合は Git ルートディレクトリ名から決まる。`portless <name> <cmd>` 形式はブランチ名を付与しないため worktree では使用しない。
  - スコープ付き `name` はスコープ部分が除かれる（`@berlysia-dotfiles/root` → `root`）。ブランチ名は最後の `/` より後ろが付く（`fix/workflow-identity` → `workflow-identity`）。
- **開くべき URL の確認**:
  - macOS のブラウザで `http://<app>.localhost:<port>` を開く。
  - `<port>` はマシンごとの proxy ポートであり、launcher が起動時に 1 行で表示する。後から確認する場合は macOS で `agent-vm list` を実行し 4 列目を参照する。
  - `<app>` は VM の `portless run` が起動時に表示する。後から確認する場合は VM で `portless list` を実行する。
  - ポートはマシンが存在する間は固定だが、`agent-vm rm` で作り直すと別ポートになり得る。
  - `portless list` に表示されない dev server は portless を経由していない。
- **portless を通さない場合**:
  - 既定の loopback bind（`127.0.0.1`）のまま macOS の `http://localhost:<port>` で開ける（`<machine>.orb.local` は `0.0.0.0` に bind した場合のみ到達可能）。
  - ただし複数マシンが同じポートを使うと、`localhost` は先に bind したマシンへ到達する。先に bind した側のサーバーを停止しても転送は後発マシンへ切り替わらず応答不能になる。
  - portless を経由すれば人間が開くのはマシンごとの proxy ポートのみとなり、launcher の割り当てがマシン間で衝突しない（VM 内プロセスが別マシンのポートへ直接 bind するケースは防げない。「気をつけること」参照）。
- **開けない場合の対処**:
  - launcher が `proxy port for <machine> changed ...` を表示した場合、または表示ポートで開けない場合は、VM 内で `portless proxy stop` を実行してから dev server を起動し直す（以前の proxy が旧ポートで残存していることがある）。
  - `portless proxy stop` は停止に成功していても `Failed to stop proxy: ENOENT ... proxy.pid` を出力することがある。停止確認は VM 内で `ss -ltn | grep <port>` を実行し待ち受けがないことで行う。
  - macOS の `127.0.0.1:<port>` のみ接続拒否になる場合も同手順で復旧する（他マシンがそのポートを bind して終了した後に発生する）。
  - `17300〜17399` の枠がすべて埋まっている場合、launcher が起動のたびに警告を出す。そのマシンでは portless を使用せず（手動起動も不可）、不要マシンを `agent-vm rm <repo>` で削除して枠を空ける。
  - macOS 側で同ポートを別プログラムが使用している場合は、該当マシンを `agent-vm rm` で作り直す。
- **セキュリティ・衝突上の注意点**:
  - cookie はホスト名単位で分離され、ポート単位では分離されない。2 台のマシンでアプリ名が同じ（`app.localhost`）だと同一ブラウザプロファイル上で cookie を共有し、片方の VM の dev server がもう片方の認証 cookie を受信し得る。VM エージェントを信頼しない前提では認証 cookie の漏えいにつながるため、認証付き dev server を複数マシンで開く場合はブラウザプロファイルを分けるか、`package.json` の `name` をマシン間で重複させないこと。
  - VM 内プロセスは他マシンの proxy ポートへ直接 bind できる。相手の proxy が停止中に bind されると macOS のそのポートは bind した VM へ到達し、元のマシンからは検知できない。検証できない dev server の URL に認証情報を入力しないこと。
  - 奪取先は IPv4 と IPv6 で独立に決まる。`127.0.0.1` のみ bind されると macOS の `127.0.0.1:<port>` は bind した VM へ、`[::1]:<port>` は元のマシン proxy へ届く。`<app>.localhost` は `::1` へ優先解決されるため、ホスト名指定と `127.0.0.1` 直接指定で到達先が異なる。bind した側が終了しても macOS の `127.0.0.1:<port>` は元のマシンに戻らず接続拒否になるため、元のマシンの proxy を再起動して復旧する。
  - `agent-vm list` と VM の `portless list` を照合してもポート奪取は検知できない（どちらも元の正しい情報を返すため一致する）。
  - 到達先が想定マシンか確認するには、存在しないホスト名への応答を比較する（portless は未知の名前に自身の経路一覧を含む 404 を返す）。macOS で `curl -sS -H 'Host: nosuch.localhost' http://127.0.0.1:<port>/` と `curl -sS -H 'Host: nosuch.localhost' 'http://[::1]:<port>/'` を実行し、`orb -m <machine> curl -sS -H 'Host: nosuch.localhost' http://127.0.0.1:<port>/` の応答と比較する。異なれば別マシンへ届いている（一致しても相手が同じ応答を返せば差は出ないため、非奪取の完全な証明にはならない）。
- **`localhost` に関する注意**: `localhost` オリジンはポートを跨いで cookie を共有する。VM の dev server は `localhost` にログイン済みセッションを持つ通常プロファイルではなくシークレットウィンドウ等で開き、ホスト側で使うポート（OAuth コールバック等）とも重複させないこと。
- **ブラウザの配置**: ブラウザ本体（linux-arm64 の headless shell）はホストに 1 部のみ配置し、マシンごとに APFS の clonefile で複製して VM に見せる。マシンごとの増分は apt の依存ライブラリとフォントの約 35 MB である。
- **取得**: `chezmoi apply` が自動取得する。手動実行は `agent-vm fetch-browsers`、ストア破損時の再取得は `--force` を指定する。ブラウザ本体は `cdn.playwright.dev` から取得し、ハッシュはリポジトリに固定していない。取得直後のハッシュを記録して複製前に照合するため、検知できるのは取得後の改変のみである（取得元の侵害は防がない）。
- **バージョン**: ブラウザバージョンは `package.json` の `@playwright/mcp` のバージョンで決まる。`chrome-devtools-mcp` と headless shell の組み合わせは公式サポート外のため、どちらかを更新した場合は `playwright` と `chrome-devtools` の双方でスクリーンショットとパフォーマンストレースの動作を再検証する。

警告は実害が出る場面でのみ表示される。いずれも起動自体は失敗させず、ブラウザ系 MCP のみ利用不可の状態になる。

| 場面            | 条件                                                             | 回復手順                                                     |
| --------------- | ---------------------------------------------------------------- | ------------------------------------------------------------ |
| `chezmoi apply` | ブラウザ取得の失敗（同一理由が続く場合は 1 行に集約）            | `agent-vm fetch-browsers`                                    |
| 起動            | ストアに要求バージョンが存在しない                               | `agent-vm fetch-browsers`                                    |
| 起動            | ストア内容が取得時の記録と一致しない                             | `agent-vm fetch-browsers --force`                            |
| 起動            | clonefile の失敗、または別ボリューム                             | `$AGENT_VM_STATE_DIR` が APFS 単一ボリュームにあるか確認する |
| bootstrap       | マシンにブラウザマウントが存在しない                             | `agent-vm rm` で作り直す                                     |
| bootstrap       | ブラウザ実行ファイルがない、または依存ライブラリが不足           | `agent-vm fetch-browsers` 実行後に再起動する                 |
| bootstrap       | VM の MCP バージョンと複製ブラウザのバージョン不一致（助言のみ） | `chezmoi apply` と `agent-vm fetch-browsers`                 |

マシンにブラウザマウントがない場合、後から追加する手段はないため `agent-vm rm` で作り直す。作り直しで失われるのは VM 内のログイン状態（Claude / Codex）と VM 内へ手動導入したツールのみであり、リポジトリ、セッションログ（outbox 経由で取り込み済み）、ホストの env ファイルは保持される。

### `node_modules` はホストと VM で分離される

VM 内ではリポジトリ内の各パッケージ（`package.json` を持つディレクトリ）の `node_modules` が VM ローカルディスクへの bind mount に差し替わる（`docs/decisions/0022-agent-vm-node-modules.md` 参照）。これにより macOS と VM が互いのインストールでプラットフォーム固有パッケージ（TS7、oxc 系等）を破壊し合うのを防ぐ。

- **VM 内で一度インストールする**: 起動ごとに launcher が差し替えを同期する。VM の `node_modules` が空でホスト側に存在する worktree では、起動時に 1 行でインストールを促す。
- **worktree の作成・削除は `git-worktree-create` / `git-worktree-cleanup` を使う**: VM 内・ホスト側のいずれから実行しても差し替えを追従させる。`git-worktree-create` は差し替え後に依存インストールも実行する（`docs/commands/git-worktree-create.md` 参照）。`git worktree add` / `git worktree remove` を直接実行すると追従しない（下表最終行参照）。
- **ホストに空の `node_modules` が現れることがある**: VM が bind mount 先として作成したディレクトリである。Node のモジュール解決は空の `node_modules` を素通りするためホスト動作への影響はなく、Git も空ディレクトリを追跡しない。
- **VM の Claude は mount を手動で張り直せない**（保護フックで制限）。復旧は下表の手順に従う。

警告は VM の `node_modules` がホストと共有され得る場面、またはインストールが必要な場面で出力される（起動や worktree 作成自体は停止しない）。

| 場面                                                   | 表示                                                                                                                                      | 回復手順                                                                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 起動、ホストでの `git-worktree-create`（マシン稼働中） | `node_modules in the VM is empty for <dir> (the host has one)`                                                                            | VM 内で該当ディレクトリのインストールを実行する                                                                     |
| 起動、`agent-vm node-modules-sync`                     | `kept VM-local node_modules that may be stale in <machine> (a worktree or package list could not be trusted)`                             | `cd <repo> && agent-vm shell` 後に `agent-vm-node-modules sync <repo>` を実行して詳細警告を確認する                 |
| 起動、`agent-vm node-modules-sync`                     | `node_modules may be shared with the host in the VM (the helper is missing)` または `(the helper does not speak contract <n>)`            | `agent-vm rm <repo>` 実行後に再起動する                                                                             |
| 起動、`agent-vm node-modules-sync`                     | `node_modules may be shared with the host in the VM (<その他の理由>)`                                                                     | `cd <repo> && agent-vm shell` 後に `agent-vm-node-modules sync <repo>` を実行する                                   |
| VM での `git-worktree-create`                          | `node_modules of <wt> may be shared with the host (agent-vm-node-modules attach: status <n>)`                                             | 表示どおり `agent-vm-node-modules attach <wt>` を実行し、成功するまでその worktree でインストールしない             |
| VM での `git-worktree-create`                          | `dependencies are not installed in <wt> (agent-vm-node-modules is missing, so node_modules here is shared with the host)`                 | `agent-vm rm <repo>` 実行後に再起動する                                                                             |
| ホストでの `git-worktree-create`                       | `the running agent-vm machine may not have VM-local node_modules for <wt> yet`                                                            | 次回起動時に同期される。即時同期する場合は `agent-vm node-modules-sync <repo>`                                      |
| VM での `git-worktree-cleanup`                         | `could not detach its VM-local node_modules`、`another node_modules sync held the lock (try again)`、`the node_modules helper refused it` | worktree は残る。lock 競合なら時間を置いて再実行し、それ以外は表示されたヘルパー理由に従う                          |
| （警告なし）                                           | ホストの worktree で `tsc` が `Unable to resolve @typescript/typescript-darwin-arm64` で失敗する                                          | 規約外の `git worktree add` 後に VM でインストールした状態。`agent-vm` を再起動してからホスト側で再インストールする |

## 4. シークレットの渡し方

シークレットは以下の 2 ファイルのみに記載する。

- `~/.config/agent-vm/env.1password`: 全リポジトリ共通（`agent-vm env edit` ではなく直接編集する）。
- リポジトリ別ファイル: `agent-vm env edit` で編集する（`$EDITOR` が起動し、未作成ならパーミッション `600` で新規作成）。

いずれのファイルにも `op://` 参照のみを記述し、平文の値を書いてはならない。起動ごとに macOS 側の `op inject` が参照を解決し、結果を VM の tmpfs にのみ渡す。

**リポジトリ内の `.env` / `.env.local` は解決しない。** リポジトリは VM から書き換え可能な領域であるため、そこに書かれた `op://` 参照をホスト側の認証済み `op` で解決すると、VM から任意のシークレットを抽出する経路になってしまう。

### `gh` のトークン

VM 内の `gh` はリポジトリごとに発行した fine-grained PAT で認証する。トークンは `GH_TOKEN` としてツール（`claude` / `codex` / `agent-vm shell` の bash）起動時にのみ注入される。権限は `pull_requests`・`issues` の write および `contents`・`actions` の read に限定しており、push はできない。

使い方：

```bash
cd <repo>
agent-vm env gh [--repo OWNER/REPO] [--vault Personal|Formal]
```

- 初回はホスト側で確認したリポジトリ名（`OWNER/REPO`）の入力と保存先 vault の選択を求める（`origin` は VM から改ざんされ得るため手動で確認して入力する）。
- 有効期限は vault に応じて自動決定される（Personal は 90 日、Formal は 30 日。`--vault` で変更可能）。
- 表示される URL で PAT 作成画面が開く（macOS では自動で開く）。名前・期限・権限は入力済みのため、Repository access で**対象リポジトリのみ**を選択し、期限を変更せず Generate してトークンを貼り付ける。
- 2 回目以降は記録済みのリポジトリと vault を使用する。`origin` が記録と異なる場合は停止するため、リポジトリ移転時はホストで `origin` を修正し `--repo OWNER/REPO` を指定して実行する。
- 有効期限の 7 日前から起動ごとに更新を促す案内が出る。更新は同一コマンドを再実行するだけで完了する。
- `op` は既定のアカウントを使用する。保存先アカウントが PAT 作成前に表示されるため意図どおりか確認する（`OP_ACCOUNT` と `OP_SERVICE_ACCOUNT_TOKEN` は未設定の前提）。

注意点：

- トークンは 1Password アイテム（タイトル `agent-vm-gh <PAT 名>`）に保存されるため、その vault を閲覧できる人はトークンも閲覧できる。
- `GH_TOKEN` は VM 内の `claude` / `codex` / `bash` の環境変数となり、そこから起動される全プロセスから参照できる。
- public リポジトリの選択漏れと全リポジトリ対象トークンは事前検証で止められない。前者は最初の書き込み系 `gh` 操作の 403 で発覚するが、後者は検知できないため作成画面で選択リポジトリを必ず確認する。
- `gh pr merge` はホスト側で実行する（`contents: write` がないため VM から直接マージ不可。他者 PR の auto-merge 有効化も branch protection 設定により拒否され得る）。
- `agent-vm env gh` を並行実行しないこと（後勝ちで env が上書きされ、先行分のアイテムと PAT が未使用のまま残る）。
- `agent-vm rm` は PAT・1Password アイテム・状態ファイルを削除しない。状態ファイル（`~/.config/agent-vm/repos/<machine>.gh`）のみ残った場合は手動削除してよく、次回の `env gh` で再度リポジトリ名と vault を確認する。
- `agent-vm env adopt` は env ファイルと併せて状態ファイルも移行する。

更新後の後片付け：

- 更新完了時に旧 PAT 削除と旧アイテムアーカイブの手順が表示される。実行しないと旧トークンが期限まで有効なまま残る。
- 表示を見逃した場合は、`https://github.com/settings/personal-access-tokens` で名前が `<base>-<hash>-` で始まる PAT を、1Password でタイトルが `agent-vm-gh ` で始まるアイテムを探す（adopt したリポジトリでは adopt 前のマシン名の PAT も確認）。
- アーカイブ済みアイテムにもトークンは残り、期限切れまで有効である。

侵害が疑われる場合の失効手順：

1. `https://github.com/settings/personal-access-tokens` で状態ファイルの `pat_name` に該当する PAT を削除する。
2. 状態ファイルがない場合は、env ファイルの `GH_TOKEN=op://<vault>/<id>/credential` の `<id>` に該当するアイテムを開き、タイトル（`agent-vm-gh <PAT 名>`）から PAT 名を特定する。

## 5. VM 実行とホスト実行の切り替え

入口は以下の 3 つの契約で決まる。

- (a) 素の `claude` / `codex` は常にホスト実行ファイルであり、`agent-vm` を経由しない。ホストで動かしたい場合はそのまま実行する。
- (b) `vclaude` / `vcodex` と `agent-vm claude|codex` は同一契約であり、`agent-vm` の判定に従う。通常は VM で起動し、リポジトリ外および (c) の一覧に載るリポジトリではホストで起動する。異常時は停止する（6 節参照）。
- (c) `~/.config/agent-vm/config` は (b) で起動してもホスト実行とするリポジトリの一覧である（(b) にのみ効き、素の `claude` / `codex` には影響しない）。

(c) にはリポジトリの絶対パスを 1 行 1 パスで記載する（`#` 以降はコメント）。VM が書き込める場所へ隔離解除設定を置かせないため、このファイルはホストにのみ配置する。

exclude 一覧に載せたリポジトリでは、隔離だけでなく 6 節の Git 面検査とログ取り込みもスキップされ、ホストでそのまま `git` や `claude` を動かすのと同一状態になる。

VM 経由の入口を `vclaude` / `vcodex` に切り替えた後は、`chezmoi apply` 後に新しいシェルを開くこと（既存のシェルには旧 `claude()` 関数が残る）。

## 6. 終了時の表示と復旧

### 終了コード

| コード | 意味                                                                                                                                                                                                                                                           |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1      | 起動を停止した（OrbStack 無応答、`.git` 破損、以前 VM で使用したリポジトリの `.git` 消失、リポジトリ外での `agent-vm shell` 実行等）。ホストへは自動フォールバックしない。ホストで実行するかは `agent-vm` を通さず `claude` / `codex` を直接実行して判断する。 |
| 3      | セッション中に `.git/hooks` や `.git/config` の実行系設定など、ホスト側で `git` を実行した際に影響する領域が変更された。                                                                                                                                       |
| 4      | セッションログの一部がホスト側記録と食い違い、取り込めなかった。                                                                                                                                                                                               |
| 5      | 終了処理ロックを取得できず、ログ取り込みと Git 面検査をスキップした。                                                                                                                                                                                          |

終了コード 3・4 では作業内容自体は失われておらず、ツールの起動・終了は正常に完了している。

### 復旧コマンド

- `agent-vm restore-git [repo]`: Git 面検査が報告した変更を復元する。`.git/hooks` 配下の変更と削除された実行系設定を取り消し、`.envrc` 等の untracked ファイルは削除せず `*.agent-vm-quarantine` へリネームする。
- `agent-vm accept-git [repo]`: ホスト側で自身が行った `.git/hooks` の変更（例：`pnpm install` の `prepare` による hook 再インストール）を diff 確認のうえ新しい基準として取り込む（ホスト端末で実行）。
  - 変更された hook ごとに要約（size / lines / mode / sha 先頭 8 桁）と diff を表示し、`y` で確定する（確定内容が `restore-git` の書き戻し元になる）。確認は `/dev/tty` から読むため `printf y |` のようなパイプ承認はできない。
  - 心当たりのない変更には使用せず `restore-git` を実行する。
  - hook 以外の項目（実行系 config、`.envrc` 等）と全文確認できない hook（64 KiB 超、1000 行超、400 バイト超の行、NUL 含有、読み取り不可、名前が `[A-Za-z0-9][A-Za-z0-9._-]*` に不適合、サブディレクトリ内）は受理せず理由付きで `not accepted` と表示する（引き続き報告されるが仕様どおり）。
  - 受理対象は hook ファイルのバイト列のみであり、hook が呼び出すリポジトリ内スクリプトは承認しない（`git diff` で確認する）。受理後に実行ビットのみ変更された場合は検知されない。
  - 1 回の受理上限は 16 件・表示 3000 行まで（既存 hook の変更を新規 hook より優先）。見覚えのない hook が大量にある場合は先に `restore-git` で削除してから受理する。
  - 確認後に hook やベースラインが変化していた場合は何も書き込まず終了コード 3 で停止する。VM セッションを止めてから再実行すること（起動準備中はロック待ちで失敗するため起動完了後に実行）。
  - 終了コード：`0` は受理して残りなし／無操作（`n`・EOF 含む）、`3` は受理後も報告残存または中止、`1` は拒否。
- `agent-vm sync [--inspect]`: ログ取り込みと Git 面検査をその場で実行する（`--inspect` は書き換えなしで差分のみ表示）。
- 初回準備が途中停止したマシンは `agent-vm rm` で削除し、次回起動で作り直す。
- VM 内で手動 `chezmoi apply` を実行すると、次回 bootstrap まで音声通知 hook と除外済み MCP が復活する。戻したくない場合は `agent-vm rm` で作り直す。
- VM 内でユーザーまたは codex 設定へ追加した MCP は、dotfiles 変更後の bootstrap で除外される（Claude の project スコープは残る）。

`agent-vm` 自体が想定外エラー（OrbStack 不調を含む）で停止した場合、その場は `agent-vm` を通さず `claude` / `codex` を直接実行してホストで作業を継続できる。マシンを作り直したい場合は `agent-vm rm` で削除し、次回起動時に再作成する。

`.git` が破損したリポジトリ、または以前 VM で使用したリポジトリの `.git` が消失している場合のみ、ホストへ切り替えず停止する。`git` 失敗や `.git` 消失は「リポジトリ外にいる証拠」にならず、VM が `.git` を壊した可能性を排除できないためである。この状態でホスト実行するには `claude` / `codex` を直接実行する。

## 7. 注意事項

- **VM セッション中はそのリポジトリでホストの `git` を実行しない**: Git 面検査は起動時と終了時にのみ走るため、セッション中にホストで `git` を実行すると検査前の改変設定が実行され得る。ターミナルタイトルが `[vm:<machine>] <repo>` の間は VM セッション中である。
- **VM で使用したリポジトリをホストで開く際は変更ファイルを自ら確認する**: 素の `claude` / `codex` や `git` をホストで実行すると、VM が書き換えたファイルを検査なしで読み込み・実行し得る。確認は以下の 2 段階に分かれる：
  - **`.git/hooks` と `.git/config` の実行系設定**: VM セッション終了時の報告（終了コード 3）を確認してからホストで使用する（終了コード 3 が保護するのはこの `.git` 面のみ）。
  - **リポジトリ内でホストが読み込み・実行し得るファイル**（`.claude/` 配下全体、`.mcp.json`、`CLAUDE.md`、`.envrc`、`.vscode/tasks.json` 等）: launcher は検査しない。VM セッション終了後、ホストで素の `claude` / `codex` を開く前に `git status --ignored` と `git diff` で確認する（`.claude/settings.local.json` のような gitignore 対象は `git diff` に出ないため `--ignored` を併用する）。
  - 後者の自動検知機構はなく、確認漏れは残余リスクである。
- `agent-vm env adopt <machine>` は、孤立した env ファイルが「移動前の同一リポジトリ」のものかは検証しない（記録されたパスが存在しないことのみで孤立判定する）。引き継ぐかは自身で判断する。
- macOS クリップボードの画像は VM へ貼り付けられない。リポジトリ内へ保存してパスで渡す（リポジトリはホストと同パスでマウントされているため VM からもそのまま参照できる）。
- VM の `~/.gitconfig` は GitHub の取得 URL を SSH へ書き換えない。`https://github.com/` の取得は匿名 HTTPS のままとし、push のみ `pushInsteadOf` で SSH（転送エージェント）へ向ける。取得まで SSH にすると毎回エージェント承認が要求され APM 等の取得が失敗・停止するためである。したがって VM 内で private リポジトリを `https://github.com/` URL で取得することはできず、`git@github.com:` URL を直接指定する必要がある（`private-skills` はこの形式）。
- 現状 VM では APM のスキルが導入されない。lockfile のない VM は `mizchi/explainer` の最新版を取得し、その `SKILL.md` の frontmatter がパースできないため `apm install` 全体が中断される。private の `berlysia/shiori` もトークンなし HTTPS では取得できない。VM では APM 失敗は WARNING にとどまり `apply` は停止しない（成否は VM 内の `~/.apm/.install-state` の有無で判別可能）。
- **golden machine（`agent-vm-golden`）へ手動で入らない**: golden machine の内容は全 clone に配布され、手動ログインして停止し直した変更は dotfiles が同じ間は自動検知されない。`orb -m agent-vm-golden` 等で入ってしまった場合は `agent-vm golden rm` で作り直す。
- golden machine の作成・更新時に出る「no headless shell」警告は想定どおりである（ブラウザは golden machine ではなくリポジトリごとのマシンへ配布する）。
- apt・mise・APM の上流更新は dotfiles を変更しない限り golden machine へ取り込まれない。取り込むには `agent-vm golden refresh` を実行する。
- golden machine 内の `claude` 本体は作成時のバージョンのまま残る。clone 先の `claude` が古くて支障がある場合は `agent-vm golden rm` で作り直す。
- dotfiles を旧バージョンへ戻す場合は、事前に `~/.local/share/agent-vm/creating/` が空であることを確認する（旧 launcher は作成中マーカーを認識しない）。
- VM 内で `node_modules` を再構築するコマンド（`npm ci`、`pnpm install --force`、`yarn install`、`bun install --force`）は、`node_modules` がマウント先であってもマウントを維持したまま成功する。
- 1 つの worktree で差し替えるパッケージ数の上限は 500 件である。超過した worktree はルートパッケージのみ差し替えて警告を出す。

## 8. 後片付け

- `agent-vm list`: マシン名・リポジトリパス・リポジトリ存在有無を一覧表示する。
- `agent-vm gc`: リポジトリが消滅したマシンを一括削除する（確認あり）。
- `agent-vm rm [repo]`: 指定リポジトリのマシンを明示削除する（作り直し・不要時の削除）。
- `agent-vm golden refresh`: golden machine を即時更新する（dotfiles が同じでも bootstrap と seal を再実行）。
- `agent-vm golden rm`: golden machine を削除する（確認あり。既存のリポジトリマシンは影響を受けず、次回新規作成時に golden machine が再作成される）。

マシンの侵害が疑われる場合、または不要になったリポジトリの認証を失効させたい場合は以下の手順を実施する：

1. claude.ai および ChatGPT のセッション管理画面から該当マシンのログインセッションを取り消す。
2. `agent-vm rm <repo>` でマシンを削除する。

認証はマシンごとに独立しているため、1 台が侵害されても影響はそのマシンの認証範囲にとどまる。

## 9. macOS 実機での確認項目

WSL 上では検証できず、macOS 実機でのみ確認できる観点一覧である（仕様回帰は `tests/agent-vm/` が担保する）。ここでは検証対象のみを列挙する。

- V1: isolated machine のマウント先へ VM から書き込んだ内容がホストへ反映されること（staging 方式が必要な理由）
- V2: VM ユーザーの UID とマウント上ファイルの所有者表示がホストと整合すること
- V3: `--forward-ssh-agent` と 1Password エージェントで `ssh -T git@github.com` と SSH 署名付き `git commit -S` が成功すること、および承認プロンプトの粒度
- V4: 新規マシン作成から初回 `claude` 起動までの所要時間と、warm 起動での launcher 追加時間（3 秒以内）
- V5: `--isolate-network` 下で外部 API へ到達でき、`host.orb.internal` へは到達できないこと
- V6: `orb -m <m> …` で TTY が割り当てられ、`claude` の対話 UI が崩れず動作すること
- V7: 未ログイン VM で macOS ブラウザ承認＋コード貼り付けによるログインが成功し、2 回目以降は再ログインなしで起動すること
- V8: VM 内サーバーへ macOS の `localhost:<port>` と `<machine>.orb.local` のどちらで到達できるか
- V9: Codex 内蔵 sandbox（Landlock + seccomp）が VM 内で動作するか
- V10: `XDG_RUNTIME_DIR` の書き込み先が tmpfs であること
- V11: 同一ターミナルで `claude` / `codex` を連続起動した際の `op inject` 生体認証プロンプトの頻度
- V12: `~/.codex/sessions` が jsonl のみで構成されるか、付随ファイルが存在するか
- V13: 非対話 bootstrap で `SSH_AUTH_SOCK` が有効になり、`private-skills` の SSH clone が成功すること
- V14: macOS 標準の bash 3.2 と perl で取得した fd 9 の flock が perl 終了後も保持され、launcher の `kill -9` で解放されること
- V15: dotfiles 変更後の bootstrap 再適用で VM の `~/.claude/.credentials.json` と `~/.codex/auth.json` が保持され再ログイン不要であること
- V16: 新規マシンの初回 bootstrap で `claude` が非対話導入され `bash -lc` から見つかること、2 回目は再導入されないこと、導入失敗時は bootstrap が非 0 終了して次回起動で再試行されること
- V17: cloud-init が書き込む GitHub のホスト鍵が公式 fingerprint と一致し、bootstrap の SSH clone が確認なしで通ること
- V18: golden machine がない状態の最初の 1 台で `agent-vm-golden`（stopped）とリポジトリマシン（running）が作成され `creating the golden machine` が出力されること
- V19: dotfiles 未変更時の 2 台目作成で `updating the golden machine` が出力されず 30 秒以内に完了すること
- V20: dotfiles の追跡対象ファイル変更後の新規作成で `updating the golden machine` が出力されること
- V21: `agent-vm golden rm` 後も既存 clone 先が起動して書き込み内容を保持し、`agent-vm golden refresh` で golden machine を再作成できること
- V22: clone 先の hostname、`/etc/machine-id`、cloud-init の instance、`CLAUDE_COMPUTER_NAME`、ブラウザ系 MCP、`headless_shell` が clone 先ごとに正しく設定されること
- V23: clone 先でログインしても `agent-vm golden refresh` 後に作成する別マシンへ認証痕跡（`~/.claude/.credentials.json`、`~/.codex/auth.json`、`~/.claude.json` の `oauthAccount`）が残らないこと
- V24: root の perl が fd 経由の bind mount（`mount --no-canonicalize --bind /proc/<pid>/fd/<src> /proc/<pid>/fd/<dst>`）に成功し、mountinfo の mountpoint が正規化パスになること
- V25: bind mount のマウント先と元の `device:inode` が一致し、mountinfo の root 欄が保存先の `data` で終わること
- V26: ホストで `node_modules` を再作成した直後および worktree 削除後の `agent-vm node-modules-sync` が失効を検知して張り直し、削除済み worktree のマウントを外して保存先を回収すること
- V27: 空白を含むパスの npm workspace をホストと VM 双方でインストールしても `tsc` と `oxlint` が両側で動作し互いに破壊しないこと、およびホストに現れた空 `node_modules` がホスト動作を変えないこと
- V28: VM の `npm ci`、`pnpm install --force`、`yarn install`、`bun install --force` がマウントを保ったまま成功すること
- V29: VM の Claude から `git-worktree-create` と `git-worktree-cleanup` を実行でき、保護フックに遮られずマウント着脱が完了すること
- V30: VM の `portless run` サーバーへ macOS の Chrome から `http://<app>.localhost:<port>/` で到達でき、macOS の待ち受けアドレスが loopback のみであること
- V31: 2 台のマシンの proxy ポートが衝突せず、同一ポートへの直接 bind や片方の proxy 停止が他方の URL に影響しないこと、proxy 停止中に別マシンが bind した場合の到達先、および同名アプリ間の cookie の扱い
- V32: linked worktree と main worktree の `portless run` が `http://<branch>.<app>.localhost:<port>` と `http://<app>.localhost:<port>` でそれぞれの内容を同時に返すこと
- V33: macOS と VM で `portless` が mise 設定どおりのバージョンで導入され、VM の proxy が `127.0.0.1` と `[::1]` のみで待ち受け、`portless list` が起動中 dev server 名を表示すること
