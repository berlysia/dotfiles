# git-worktree-create

Create a new git worktree in `~/worktrees/<repo>/`

## 概要

`git-worktree-create` は、Git リポジトリ内で複数ブランチを並行作業するための worktree を作成するコマンドである。worktree は `~/worktrees/<repo>/<branch-name>` に作成される。

## Codex で作業するとき

worktree の作成と、実行中の Codex セッションからの編集可否は別問題である。登録済み worktree の絶対パスを `git worktree list --porcelain` と `realpath` で確認し、通常は以下の形式で起動する。

```bash
codex -C <対象worktreeの絶対パス>
```

本体 checkout を作業ルートにする必要がある場合は、対象 worktree のみを追加許可する。

```bash
codex -C <本体checkoutの絶対パス> --add-dir <対象worktreeの絶対パス>
```

この指定は新規起動するセッションに適用される。既存セッションで許可外となった場合は、必要な操作のみ昇格するか、対象を指定して新しいセッションを起動する。`~/worktrees` 全体の常設許可や別リポジトリ内側への移設では対処しない。Git 管理領域への書き込み許可は別途確認する。

## 使用方法

```bash
git-worktree-create [--no-install] <branch-name> [<base>]
git-worktree-create --help
```

## 引数

- `<branch-name>`: worktree で使用するブランチ名
- `<base>`: 新規ブランチを切る起点（コミットへ解決できる指定であれば任意）。省略時は fetch した `origin` の既定ブランチ、origin がない場合は現在の `HEAD` から切る。積み重ね作業では `HEAD` を渡す。新規ブランチ作成時のみ有効である。

## オプション

- `--no-install`: 依存関係をインストールせず、実行すべきコマンドの表示のみ行う（ブランチ名の前後どちらにも配置可）。
- `--help`, `-h`: ヘルプを表示する（どの位置にあっても worktree を作成せずヘルプを出して終了コード 0 で終了）。

## 動作

以下の優先順位でブランチを処理する：

1. **ローカルブランチが存在する場合**: 既存ローカルブランチから worktree を作成する。
2. **リモートブランチが存在する場合**: リモートブランチを追跡するローカルブランチを作成し、worktree を作成する。
3. **ブランチが存在しない場合**: `<base>` 指定時はそこから、未指定時は fetch した `origin` の既定ブランチ（origin がなければ現在 `HEAD`）から新規ブランチを作成し、worktree を作成する。

新規ブランチの起点がローカルブランチまたは `origin` のブランチであれば、そのブランチ名を `branch.<name>.integrate` に記録する。`HEAD` がブランチを指す場合もその名前を記録する。detached HEAD、コミット、タグを起点とする場合や既存ブランチから作成する場合は記録しない。記録に失敗した場合は警告を出し、worktree の作成は続ける。

`<base>` の扱いは以下のとおりである：

- ローカルまたは origin に同名ブランチが存在する状態で `<base>` を渡した場合、worktree を作成せず終了コード 1 で終了し、一致した ref（`refs/heads/<b>` または `refs/remotes/origin/<b>`）をエラー出力する（既存ブランチの移動や `<base>` の暗黙破棄を防ぐため）。
- 3 つ目以降の位置引数は `Too many arguments` で終了コード 1 とする（以前は暗黙に無視していた）。
- 2 つ目の位置引数にある `help` は `<base>` として扱う（先頭の `help` および `--help` / `-h` は従来どおりヘルプ表示）。
- `<base>` を指定して作成した新規ブランチには upstream が付かない（`git worktree add` へ解決済み SHA を渡すため）。初回 push には `git push -u` または `push.autoSetupRemote` が必要である（`<base>` 未指定時の upstream の扱いは変わらない）。
- すべての検証は worktree ディレクトリ作成前に実施する。ブランチ名が ref として不正（`a/../x`、`@{-1}`、`HEAD` 等）なら `Not a valid branch name`、`<base>` がコミットに解決できない場合は `Not a commit` で終了コード 1 とする。

### fetch と既定の起点

ローカルに同名ブランチがなく `origin` が存在する場合、作成前に `git fetch --quiet origin` を 1 回実行する（ローカルブランチが存在する場合および `origin` がない場合は fetch しない）。

- 検証順序は、引数 → ブランチ名 → `Worktree already exists` → fetch → 既存ブランチへの `<base>` 指定有無 → `<base>` のコミット解決、の順である。失敗確定の呼び出しでは通信せず、かつ fetch を既存ブランチ確認より先に行うことで直前に origin へ push されたブランチも検出できる。
- fetch が入力待ちで停止しないよう、stdin は `/dev/null`、`GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=true` を設定する。`GIT_SSH_COMMAND` と `core.sshCommand` がともに未設定の場合のみ `ssh -o BatchMode=yes -o ConnectTimeout=10` を使用し、ユーザー独自の SSH 設定は上書きしない。
- `timeout` コマンドが利用可能であれば 30 秒で打ち切る（`GIT_WORKTREE_CREATE_FETCH_TIMEOUT` で秒数変更可。SIGTERM に応じなければ 5 秒後に SIGKILL）。`timeout` がない環境では打ち切らない。独自 SSH 設定時の入力待ちはこのタイムアウトのみで停止させる。
- fetch が失敗しても作成は中断せず手元の ref で続行し、stderr に以下の警告を出力する（タイムアウト時は status 124）：

  ```text
  Could not fetch origin (status N); using the refs from the last fetch
  ```

  stdout の `Creating new branch` 行末尾にも `, not fetched` を付与し、`git` 自体の stderr は出力しない。

`<base>` 未指定で新規ブランチを作成する場合の起点は `refs/remotes/origin/HEAD` の参照先とする。

- `origin/HEAD` がなく fetch に成功している場合は、先に `git remote set-head origin --auto` を 1 回試行する（`git remote add` 後の fetch では `origin/HEAD` が生成されないため）。失敗しても作成は続行する（fetch と set-head の両方がハングすると待ち時間はタイムアウト秒数の約 2 倍になる）。
- 起点として採用するのは `refs/remotes/origin/` 配下を指しコミットに解決できるもののみである。解決済み SHA を `git worktree add` へ渡すため upstream は付かない。
- 起点が決まらない場合（`origin/HEAD` 不在、参照先無効、`refs/remotes/origin/` 外を参照）は現在 `HEAD` から切り、stderr に以下の警告を出す（`origin` 自体がない場合は警告なしで現在 `HEAD` から切る）：

  ```text
  origin's default branch is unknown (origin/HEAD is missing or invalid); starting from the current HEAD (to fix: git remote set-head origin --auto)
  ```

- origin 側で既定ブランチ名が変わっても古い `origin/HEAD` は有効なまま残るため旧ブランチから切られる。更新するには `git remote set-head origin --auto` を実行する（通信が 1 回増えるため毎回は実行しない）。
- 起点が `origin/<default>` の場合は upstream との遅れを比較しない。現在 `HEAD` へフォールバックした場合は下記ルールで比較する。
- 現在 `HEAD` から切りたい場合（積み重ね作業）は `git-worktree-create <branch> HEAD` を指定する。
- この既定起点で作成した新規ブランチも新規ブランチ扱いとして依存インストールを実行する（`git pull` 後のインストールと同等）。他者リポジトリを clone した直後は未確認コード上でインストールが走るため、lifecycle scripts を既定実行する npm 等で避けたい場合は `--no-install` を付ける。

### 起点の表示と遅れの警告

新規ブランチ作成時は起点名と短縮 SHA を stdout へ出力する（例：`📝 Creating new branch 'feat' from 'main' (abc1234)`）。

- 起点名は `<base>` 指定時はその文字列、未指定時は `origin/<既定ブランチ>`（未解決時は現在ブランチ名、detached HEAD かつ `<base>` 未指定時は `detached HEAD`）となる。
- 起点がローカルブランチで upstream より遅れている場合、上記行の末尾に `, N behind <upstream>` を付与し stderr にも警告を出す：
  - 警告は `✓ Worktree created` の直後（`To switch` 行およびインストールより前）に出力する。
  - 例：

    ```text
    'main' is 1 commit(s) behind origin/main (as of the last fetch); to catch up: git -C <wt> merge --ff-only <upstream>
    ```

  - 作成自体は成功扱いとなり終了コードは 0 である。
- 起点が upstream から分岐している場合は末尾に `, diverged from <upstream>` を付け、警告は `'main' has diverged from origin/main (as of the last fetch)` のみ出力する（追いつき手順は出さない）。
- 比較対象の起点は `<base>` が `HEAD` / `@` / ブランチ名の場合、または `<base>` 未指定で現在 `HEAD` がブランチ上にある場合のローカルブランチのみである。remote-tracking ref・タグ・SHA・detached HEAD・upstream 未設定ブランチは比較しない（`origin/<name>` が存在しても推測しない）。
- 比較対象は fetch 後（fetch 失敗時は前回 fetch 時点）の upstream である。ローカルブランチ起点で警告が出なくても origin が最新である保証にはならない。
- feature ブランチからの積み重ね作業で遅れが意図どおりであれば警告は無視してよい。
- 追いつき手順が更新するのは新しい worktree のブランチのみであり、本体 checkout のブランチは動かない。`--ff-only` は分岐時に失敗して何も変更しない。なおこの merge は reflog に記録されるため、`git-worktree-cleanup` はそのブランチを「作業開始直後」とみなさなくなる。
- 警告用の `git` 呼び出し（upstream 解決等）が失敗した場合は警告なしで作成を続行する（同名タグ・ブランチの衝突や upstream ref 消失時等）。
- 表示する値（ブランチ名、`<base>`、ref 名）は制御文字を除去してから出力する。

## 依存のインストール

worktree 作成直後にそのルートで依存関係をインストールし、そのままテストや lint を実行できる状態にする。実処理は [git-worktree-deps](./git-worktree-deps.md) が担う。

### パッケージマネージャーの判定

worktree ルートの `package.json` のみを参照する（`package.json` がなければ何もしない）。

1. `packageManager` フィールドが `pnpm@` / `bun@` / `npm@` / `yarn@` で始まればそのパッケージマネージャー（PM）を採用する。
2. 該当しない場合は lockfile を数える（pnpm: `pnpm-lock.yaml`、bun: `bun.lock` / `bun.lockb`、npm: `package-lock.json` / `npm-shrinkwrap.json`、yarn: `yarn.lock`）。
   - lockfile を持つ PM が 1 つならそれを採用する。
   - 2 つ以上なら実行せず、検出した lockfile 名を警告する。
   - 0 個なら何も出力しない（PM を特定できず提示コマンドを作れないため）。

PM の取り違えは `node_modules` を壊すため、既定 PM も lockfile 間の優先順位も設けない。`packageManager` は `"packageManager"` を含む先頭行のみを読み、読めなければ宣言なしとして lockfile 判定へ進む。

### 実行するコマンド

実行するのは lockfile を書き換えないインストールのみである（作成したばかりの worktree に差分を出さないため）。

| PM   | コマンド                           |
| ---- | ---------------------------------- |
| pnpm | `pnpm install --frozen-lockfile`   |
| bun  | `bun install --frozen-lockfile`    |
| npm  | `npm ci`                           |
| yarn | 自動実行せず `yarn install` を提示 |

- 実行するのは判定した PM 自身の lockfile が存在する場合のみである。
- yarn は lockfile 固定フラグが v1（`--frozen-lockfile`）と v2 以降（`--immutable`）で異なり、さらに v2 以降の既定（PnP）は `node_modules` ではなく `.pnp.cjs` と `.yarn/` を生成するため `agent-vm` の差し替え対象外になる。
- PM 実行ファイルは worktree へ `cd` する前に絶対パスで解決する（`PATH` の相対エントリ経由で checkout 先ブランチ内のファイルを実行するのを防ぐため。PM が起動する `node` / `sh` 等の子プロセス解決までは保証しない）。
- インストール中は作成完了まで待機する。確認プロンプトでハングしないよう stdin は `/dev/null` に閉じており、確認が必要な場合は失敗・警告扱いとなる。

### 出力

`<wt>` はクォート済み worktree パス、`<cmd>` は上表のコマンドであり、終了コードはいずれも 0 である。`💡 To switch to this worktree: cd <path>` は `✓ Worktree created` の直後（インストール前）に出力する（パスは `printf '%q'` でクォート）。

| 条件                                                    | 出力先 | 行                                                                                                                                                                                    |
| ------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json` がない、または PM 宣言も lockfile もない | —      | なし                                                                                                                                                                                  |
| インストールを実行する                                  | stdout | `📦 Installing dependencies: <cmd>`                                                                                                                                                   |
| インストールが終了コード 0                              | stdout | `✓ Dependencies installed`                                                                                                                                                            |
| インストールが終了コード N（N≠0）                       | stderr | `⚠️  dependencies are not installed in <wt> (<cmd>: status N); the worktree itself is created. To retry: cd <wt> && <cmd>`                                                            |
| 実行しない（下記 4 理由のいずれか）                     | stdout | `💡 Dependencies are not installed (<reason>). To install them: cd <wt> && <cmd>`                                                                                                     |
| PM コマンドが `PATH` にない（絶対パス解決不可）         | stderr | `⚠️  dependencies are not installed in <wt> (<pm> is not on PATH). Once it is: cd <wt> && <cmd>`                                                                                      |
| lockfile を持つ PM が 2 つ以上で `packageManager` なし  | stderr | `⚠️  dependencies are not installed in <wt> (found <lockfile>, <lockfile> and no packageManager field in package.json); install with the project's package manager`                   |
| VM で `attach` が失敗                                   | —      | 追加行なし（既存の警告のみ）                                                                                                                                                          |
| VM でヘルパーがなく PM または lockfile を検出           | stderr | `⚠️  dependencies are not installed in <wt> (agent-vm-node-modules is missing, so node_modules here is shared with the host); recreate the machine from the host: agent-vm rm <repo>` |

`<repo>` はクォート済みの本体 checkout パスである。

実行しない場合の `<reason>` は上から最初に一致したものを採用する：

| 条件                             | `<reason>`                                                                                                                          | `<cmd>`        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `--no-install`                   | `--no-install`                                                                                                                      | 上表コマンド   |
| origin ブランチから作成          | `not run automatically because the branch comes from origin; an install runs the scripts of its package.json, so review them first` | 上表コマンド   |
| 判定した PM の lockfile がない   | `<pm> has no lockfile here, and an install would write one`                                                                         | `<pm> install` |
| PM が yarn かつ `yarn.lock` あり | `yarn is not run automatically`                                                                                                     | `yarn install` |

VM の 2 条件（`attach` 失敗、ヘルパー不在）は上表のいずれよりも優先する。

### 呼び出し側の読み方

インストール失敗は worktree 作成自体を失敗させない。終了コード 0 は「worktree 作成完了」を意味し、依存導入完了を意味しない。ルートインストール成功の合図は成功時のみ出力される `✓ Dependencies installed` 行であり、失敗・スキップ・Bash タイムアウト打ち切り時は出力されない。

出力行から次の行動を決める際は、上から最初に一致した行に従う（`dependencies are not installed` は大文字・小文字を区別せず検索）。

| 出力にある行                                                               | 意味                                                  | 取るべき行動                                                                                                                                               |
| -------------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `✓ Dependencies installed`                                                 | ルートのインストールが終了コード 0 で完了             | 作業を開始する                                                                                                                                             |
| `do not install there until this succeeds`                                 | VM の差し替えが未完了                                 | インストールせず、警告の回復手順（`agent-vm-node-modules attach <wt>`）を実行し、成功後にプロジェクトの PM でインストールする                              |
| `agent-vm-node-modules is missing`                                         | VM にヘルパーがなく `node_modules` がホストと共有状態 | インストールせず、ホストでマシンを作り直す必要がある旨をユーザーへ伝える                                                                                   |
| `dependencies are not installed` かつ理由が `the branch comes from origin` | origin ブランチのため自動実行しなかった               | 案内のとおり対象ブランチの `package.json` の `scripts`（および `.pnpmfile.cjs`）を確認してから表示コマンドを実行する。判断できない場合はユーザーに確認する |
| `dependencies are not installed`（上記 3 件以外）                          | 未インストール                                        | 該当行の手順に従う。コマンド記載がない場合（lockfile 2 種）は使用 PM をユーザーへ確認する                                                                  |
| `📦 Installing dependencies` があり上記いずれもなし                        | インストール途中で打ち切られた                        | `💡 To switch` 行のパスへ移動し、`📦` 行のコマンドをタイムアウト延長して実行する                                                                           |
| いずれもなし                                                               | インストールを開始していない                          | インストールしない（Node プロジェクトでないか PM の手がかりがない）                                                                                        |

- `✓ Dependencies installed` が保証するのはルートインストールの成功のみである（workspace 外の独立パッケージや、ホスト作成時の VM 側インストールは含まない）。
- プログラムからパスを読む際はクォートなしの `✓ Worktree created:` 行を参照し、最終行をパス扱いしないこと（`💡 To switch` 行はシェル貼り付け用にクォート済み）。
- ホスト側でインストールが打ち切られた場合、後続の `agent-vm node-modules-sync` も実行されない。稼働中マシンがある場合は次回起動または `agent-vm node-modules-sync <repo>` で同期する。
- インストールが Bash タイムアウト（既定 120 秒）を超えるリポジトリでは、`--no-install` で作成し表示コマンドをタイムアウト延長して実行する。

### スクリプト実行と origin ブランチ

インストール時は checkout したブランチのルート `package.json` のスクリプト（`preinstall` / `postinstall` / `prepare`）と `.pnpmfile.cjs` が実行される。依存パッケージのスクリプト可否は PM とリポジトリの設定（pnpm の `onlyBuiltDependencies`、bun の `trustedDependencies`、`.npmrc`）に従い、本スクリプトはフラグで上書きしない（手動インストールと同等）。

- 自身の checkout にあるコード（ローカルブランチおよび現在 `HEAD` からの新規ブランチ）では自動実行する（ローカルブランチが過去に origin から取り込んだ他者コードであっても実行されるため、避ける場合は `--no-install` を指定する）。
- ローカルになく `origin/<branch>` にあるブランチはこの checkout が初めて取り込むコードであり、他者コード（上流パッケージ経由で攻撃者影響を受け得る Renovate / Dependabot PR を含む）が混入し得るため自動実行せずコマンドのみ提示する。`package.json` のスクリプトを確認してから提示コマンドを実行する（判定は「ローカルに既存か」のみを見るため、`gh pr checkout` 等で事前取得済みのブランチでは自動実行される）。

### launcher との違い

`agent-vm` の launcher は起動時に自動インストールを行わない。作成時のみ実行するのは、launcher での自動インストールを却下した理由（作業中エージェントとの競合、PM の不確定さ等）が作成直後の worktree には当てはまらないためである（詳細は `docs/decisions/0022-agent-vm-node-modules.md` の Amendments 参照）。

### 制限

- ルート以外の独立パッケージ（workspace 外）はインストールしない。
- `completion-gate` の PM 判定とはルールが異なる（`completion-gate` は `packageManager` を読まず lockfile 優先順位 `bun → pnpm → yarn → npm` で判定する）。本コマンドは宣言を優先し、宣言なしで lockfile が 2 種類ある場合は実行しない。したがって `packageManager: pnpm@...` と pnpm/bun 両 lockfile を持つリポジトリでは、作成時は pnpm、`completion-gate` は bun を選ぶ。

## agent-vm との連携

`agent-vm` を使用するリポジトリでは、作成した worktree の `node_modules` を VM ローカルへ差し替える（`docs/decisions/0022-agent-vm-node-modules.md` 参照）。

- **VM 内**（`/etc/agent-vm` と `agent-vm-node-modules` が存在）: 作成後に `agent-vm-node-modules attach <worktree>` を実行する。失敗時は警告と回復手順を 1 行出力する（作成自体は成功扱い）。警告中はその worktree でインストールしないこと（ホスト側 worktree に Linux 向けパッケージが入るため）。
  - `attach` 成功時（終了コード 0。ヘルパーは対象パッケージを 1 つでも取りこぼすと非 0 終了）に依存をインストールする。マウント済み `node_modules` に対する `npm ci`・`pnpm install --force`・`bun install --force` でマウントが維持されることは実機確認済み（`docs/agent-vm.md` の V28）。ここで実行する `--frozen-lockfile` 形式自体は VM 実機では未確認である。
  - `attach` 失敗時はインストールせず、追加の依存関連行や lockfile 重複警告も出さない（既存の警告が回復手順を出すため）。
  - `agent-vm-node-modules` がない場合はインストールせず、`package.json` から PM または lockfile を検出した worktree に限り理由と回復手順（ホストでの `agent-vm rm <repo>`）を警告する（`--no-install` 指定時もインストールは勧めない）。
- **ホスト**（`agent-vm` が存在）: 依存インストール後に `agent-vm node-modules-sync <repo>` を実行する。対象リポジトリのマシンが停止中なら何もしない。稼働中であれば起動処理ロック待ち（最大約 5 秒）と VM 側 sync の分だけ完了が遅れる。失敗時は `agent-vm` の警告に続けて 1 行出力し、次回 `agent-vm` 起動時に同期される（sync の成否はインストールに影響しない）。
  - インストールを先に実行するのは、sync がホスト共有ツリー内へマウント先の `node_modules` を VM へ作成させるためである。sync 後にホスト側で `node_modules` を削除・再作成すると VM マウントが失効し、次回 sync まで張り直されない。
  - 稼働中マシンがある場合、sync は `node_modules in the VM is empty for <wt> (the host has one)` を出力し、VM 側でのインストールが必要である旨を案内する。
- いずれもない環境では依存インストールのみ実行される。

## 使用例

### 既存ブランチの worktree を作成

```bash
git-worktree-create feature-login
```

### 新規ブランチの worktree を作成（fetch した origin の既定ブランチから）

```bash
git-worktree-create new-feature
```

### 起点を指定して新規ブランチの worktree を作成

```bash
git-worktree-create new-feature origin/release
```

### 現在の HEAD から積み重ねる

```bash
git-worktree-create stacked-feature HEAD
```

### リモートブランチから worktree を作成

```bash
git-worktree-create origin-feature
```

## worktree の場所

worktree は以下の場所に作成される：

```
<repo-root>/.git/worktree/<branch-name>
```

`<repo-root>` は本体の checkout である。linked worktree 内で実行しても、`git rev-parse --git-common-dir` で本体の `.git/worktree/` を解決してそこへ作成する。

例：

```
/home/user/myproject/.git/worktree/feature-login
```

## 注意事項

- 対象ディレクトリが既に存在する場合は worktree を作成しない。
- `-` で始まる未知の引数は worktree を作成せず usage を出力して終了コード 1 で終了する（`--no-instal` のようなタイプミスへ明確なエラーを返すため）。
- 2 つ目の位置引数は `<base>`、3 つ目以降はエラーとする。`help` は先頭引数の場合のみヘルプとして扱う。
- リポジトリルート内で `git` コマンドが実行可能である必要がある。

## 関連コマンド

- `git-worktree-cleanup`: 不要な worktree を削除する
- `git worktree list`: 既存の worktree を一覧表示する
- `git worktree remove`: 特定の worktree を削除する

## 実装

- スクリプト配置先: `~/.local/bin/git-worktree-create`
- ソースコード: `dot_local/bin/executable_git-worktree-create`
