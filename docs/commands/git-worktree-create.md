# git-worktree-create

Create a new git worktree in `~/worktrees/<repo>/`

## 概要

`git-worktree-create` は、gitリポジトリ内で複数のブランチを同時に作業できるworktreeを簡単に作成するコマンドです。worktree は `~/worktrees/<repo>/<branch-name>` に作成されます。

## Codex で作業するとき

作成と、その Codex セッションからの編集可否は別です。
登録済み worktree の絶対パスを `git worktree list --porcelain` と `realpath` で確認し、通常は次の形で起動します。

```bash
codex -C <対象worktreeの絶対パス>
```

本体 checkout を作業ルートにする必要がある場合は、対象だけを追加します。

```bash
codex -C <本体checkoutの絶対パス> --add-dir <対象worktreeの絶対パス>
```

この指定は新しく起動するセッションに適用されます。
すでに動いているセッションで許可外なら、必要な操作だけ昇格するか、対象を指定した新しいセッションを起動します。
`~/worktrees` 全体への常設許可や、別 repo の内側への移設で対処しません。
Git の管理領域への書き込み許可は別に確認します。

## 使用方法

```bash
git-worktree-create [--no-install] <branch-name> [<base>]
git-worktree-create --help
```

## 引数

- `<branch-name>`: worktreeで使用するブランチ名
- `<base>`: 新しいブランチを切る起点（コミットを指すものなら何でもよい）。省略すると、fetch した origin の既定ブランチから切る。origin が無いときは現在の HEAD から切る。積み重ねる作業は `HEAD` を渡す。新しいブランチを作るときだけ使う

## オプション

- `--no-install`: 依存をインストールせず、実行するコマンドの表示だけにする。ブランチ名の前後どちらに置いてもよい
- `--help`, `-h`: ヘルプメッセージを表示。どの位置にあっても、worktree を作らずに help を出して終了コード 0 で終わる

## 動作

コマンドは以下の優先順位でブランチを処理します：

1. **ローカルブランチが存在する場合**: 既存のローカルブランチからworktreeを作成
2. **リモートブランチが存在する場合**: リモートブランチをトラッキングするローカルブランチを作成し、worktreeを作成
3. **ブランチが存在しない場合**: `<base>` を渡したときはそこから、渡さないときは fetch した origin の既定ブランチから新しいブランチを作成する。origin が無ければ現在のHEADから作る。その後 worktree を作成する

`<base>` の扱いは次のとおりである。

- ローカルか origin に同名のブランチがあるときに `<base>` を渡すと、worktree を作らずに終了コード 1 で終わる。エラーには一致した ref（`refs/heads/<b>` か `refs/remotes/origin/<b>`）を出す。既存のブランチを `<base>` へ動かしたり、`<base>` を黙って捨てたりしないためである。
- 3 つ目以降の位置引数は、`Too many arguments` で終了コード 1 になる。以前は黙って捨てていた。
- 2 つ目の位置にある `help` は `<base>` として扱う。以前は help を出して終了コード 0 で終わった。先頭の `help` と `--help`、`-h` は今までどおり help である。
- `<base>` を渡して作った新しいブランチには upstream が付かない。`git worktree add` に解決した SHA を渡すためである。最初の push には `git push -u` か `push.autoSetupRemote` が要る。`<base>` を渡さなければ、upstream の扱いは変わらない。
- 検査はどれも worktree の保存先を作る前に行う。ブランチ名が ref として不正（`a/../x`、`@{-1}`、`HEAD` など）なら、`Not a valid branch name` で終了コード 1 になる。`<base>` をコミットに解決できないときも、`Not a commit` で終了コード 1 になる。

### fetch と既定の起点

ローカルに同名のブランチが無く、origin があるときは、作る前に `git fetch --quiet origin` を 1 回実行する。ローカルにブランチがあるときと、origin が無いときは fetch しない。

- 確認の順は、引数、ブランチ名、`Worktree already exists`、fetch、既存ブランチに `<base>` を渡していないか、`<base>` がコミットか、の順である。失敗が決まっている呼び出しでは通信しない。fetch は既存ブランチの確認より前なので、前回の fetch の後に origin へ push されたブランチも見つかる。
- fetch は入力待ちで止まらないようにしてある。標準入力は `/dev/null`、`GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=true` を渡す。`GIT_SSH_COMMAND` と `core.sshCommand` がどちらも未設定のときだけ、`ssh -o BatchMode=yes -o ConnectTimeout=10` を使う。自分の ssh 設定は上書きしない。
- `timeout` コマンドがあれば、30 秒で打ち切る（`GIT_WORKTREE_CREATE_FETCH_TIMEOUT` で秒数を変えられる。TERM に応じない場合は 5 秒後に KILL する）。`timeout` が無い環境では打ち切らない。自分の ssh 設定があるときの入力待ちは、この打ち切りだけが止める。
- fetch が失敗しても作成は止めない。手元の ref で続ける。stderr には次の警告を出す（打ち切りは status 124）。

  ```text
  Could not fetch origin (status N); using the refs from the last fetch
  ```

  stdout の `Creating new branch` の行の末尾にも `, not fetched` を付ける。git 自身の stderr は出さない。

`<base>` が無く新しいブランチを作るときの起点は、`refs/remotes/origin/HEAD` の指す先である。

- `origin/HEAD` が無く、fetch が成功していれば、先に `git remote set-head origin --auto` を 1 回試す。`git remote add` の後の fetch は `origin/HEAD` を作らないためである。失敗しても作成は続く。fetch と set-head の両方が止まると、待ち時間は打ち切りの秒数の約 2 倍になる。
- 起点にするのは、`refs/remotes/origin/` の下を指し、コミットに解決できるものだけである。解決した SHA を `git worktree add` に渡すので、upstream は付かない。
- 決まらないとき（`origin/HEAD` が無い、指す先が無効、`refs/remotes/origin/` の外を指す）は、今の HEAD から切る。stderr には次の警告を出す。origin が無いときは今の HEAD から切り、警告は出さない。

  ```text
  origin's default branch is unknown (origin/HEAD is missing or invalid); starting from the current HEAD (to fix: git remote set-head origin --auto)
  ```

- origin が既定ブランチの名前を変えても、古い `origin/HEAD` は有効なまま残るので、古いブランチから切られる。直すには `git remote set-head origin --auto` を実行する（通信が 1 回増えるので、毎回は実行しない）。
- 起点が `origin/<default>` のときは、upstream との遅れを比べない。今の HEAD に戻ったときは、下の規則で比べる。
- 今の HEAD から切りたいとき（積み重ねる作業）は `git-worktree-create <branch> HEAD` と書く。
- この既定の起点で作った新しいブランチも、新しいブランチとして install を実行する。`git pull` してから install するのと同じ扱いである。他人の repo を clone しただけの場合は、fetch した、まだ読んでいないコードで install を実行する。lifecycle scripts を初期設定で実行する npm では、この影響が大きい。避けるには `--no-install` を付ける。

### 起点の表示と遅れの警告

新しいブランチを作るときは、起点の名前と短い SHA を stdout に出す。例: `📝 Creating new branch 'feat' from 'main' (abc1234)`。

- 起点の名前は、`<base>` を渡したときはその文字列、渡さなければ `origin/<既定ブランチ>` である。origin の既定ブランチが決まらないときは今のブランチ名になる。detached HEAD で `<base>` が無いときは `detached HEAD` と出す（以前は空の `''` だった）。
- 起点がローカルのブランチで、upstream より遅れているとする。このときは上の行の末尾に `, N behind <upstream>` を付け、stderr にも警告を出す。
  - 警告は `✓ Worktree created` の直後に出る。`To switch` の行と install より前である。
  - 例:

    ```text
    'main' is 1 commit(s) behind origin/main (as of the last fetch); to catch up: git -C <wt> merge --ff-only <upstream>
    ```

  - 作成は成功のままで、終了コードは 0 である。
- 起点が upstream から分岐しているときは、末尾に `, diverged from <upstream>` を付ける。警告は `'main' has diverged from origin/main (as of the last fetch)` だけで、追いつく手順は出さない。
- 起点は `<base>` が `HEAD`、`@`、ブランチ名のとき、または `<base>` が無くて今の HEAD がブランチにあるときのローカルのブランチである。remote-tracking ref、タグ、SHA、detached HEAD は比べない。upstream を持たないブランチも比べない（`origin/<name>` があっても推測しない）。
- 比べるのは fetch 後（fetch に失敗したときは最後の fetch 時点）の upstream である。起点がローカルのブランチ（`HEAD` など）で警告が出ないことは、origin が最新であることの保証ではない。
- 積み重ねる作業（feature ブランチから派生させる場合）で、起点が upstream より遅れているのが意図どおりなら、警告は無視してよい。
- 追いつく手順が直すのは、新しい worktree のブランチだけである。本体の checkout のブランチは動かない。`--ff-only` は分岐していれば失敗して何も変えない。この merge は reflog に記録を付けるので、`git-worktree-cleanup` はそのブランチを「作ったばかり」と判定しなくなる。
- 警告に使う git の呼び出し（upstream の解決など）が失敗しても、警告を出さずに作成を続ける。同名のタグとブランチがある、upstream の ref が消えている、などの場合である。
- 表示する値（ブランチ名、`<base>`、ref 名）は、制御文字を取り除いてから出す。

## 依存のインストール

worktree を作った直後に、その worktree のルートで依存をインストールする。作った worktree で、そのままテストや lint を実行できるようにするためである。実際の処理は [git-worktree-deps](./git-worktree-deps.md) が行う。

### package manager の判定

worktree のルートの `package.json` だけを見る。`package.json` が無ければ、何もしない。

1. `packageManager` フィールドが `pnpm@` / `bun@` / `npm@` / `yarn@` で始まれば、その package manager（PM）を使う。
2. そうでなければ lockfile を数える。pnpm は `pnpm-lock.yaml`、bun は `bun.lock` / `bun.lockb`、npm は `package-lock.json` / `npm-shrinkwrap.json`、yarn は `yarn.lock`。
   - lockfile を持つ PM が 1 つなら、それを使う。
   - 2 つ以上なら、何も実行せず、見つけた lockfile の名前を警告する。
   - 0 なら、何も出さない。PM を決める手がかりが無く、提示するコマンドを作れない。

PM を取り違えると `node_modules` を壊すので、既定の PM も、lockfile どうしの優先順位も持たない。`packageManager` は `"packageManager"` を含む最初の行だけを読む。読めなければ、宣言なしとして lockfile の判定に進む。

### 実行するコマンド

実行するのは、lockfile を書き換えない install だけである。作ったばかりの worktree に差分を作らないためである。

| PM   | コマンド                              |
| ---- | ------------------------------------- |
| pnpm | `pnpm install --frozen-lockfile`      |
| bun  | `bun install --frozen-lockfile`       |
| npm  | `npm ci`                              |
| yarn | 実行しない。`yarn install` を提示する |

- 実行するのは、判定した PM 自身の lockfile があるときだけである。
- yarn は、lockfile を固定するフラグが v1（`--frozen-lockfile`）と v2 以降（`--immutable`）で違う。v2 以降の既定（PnP）は `node_modules` ではなく `.pnp.cjs` と `.yarn/` を書くので、agent-vm の差し替え（`node_modules` だけが対象）の外に出る。
- PM の実行ファイルは、worktree に `cd` する前に絶対パスで解決する。PATH の相対のエントリにある、checkout したブランチの中のファイルを実行しないためである。PM が起動する子プロセス（`node`、`sh`）の解決までは保証しない。
- install の間は、作成の完了が遅れる。install の標準入力は閉じてある（`/dev/null`）。確認を求める PM や corepack が、入力待ちで止まらないためである。確認が要る場合、install は失敗し、警告になる。

### 出力

`<wt>` は引用した worktree のパス、`<cmd>` は上のコマンドである。終了コードはすべて 0 である。`💡 To switch to this worktree: cd <path>` は `✓ Worktree created` の直後（install より前）に出す。パスは `printf '%q'` で引用する。

| 条件                                                      | 出力先 | 行                                                                                                                                                                                    |
| --------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json` が無い、または PM の宣言も lockfile も無い | —      | なし                                                                                                                                                                                  |
| install を実行する                                        | stdout | `📦 Installing dependencies: <cmd>`                                                                                                                                                   |
| install が終了コード 0                                    | stdout | `✓ Dependencies installed`                                                                                                                                                            |
| install が終了コード N（N≠0）                             | stderr | `⚠️  dependencies are not installed in <wt> (<cmd>: status N); the worktree itself is created. To retry: cd <wt> && <cmd>`                                                            |
| 実行しない（下の 4 つの理由のどれか）                     | stdout | `💡 Dependencies are not installed (<reason>). To install them: cd <wt> && <cmd>`                                                                                                     |
| PM のコマンドが PATH に無い（絶対パスで解決できない）     | stderr | `⚠️  dependencies are not installed in <wt> (<pm> is not on PATH). Once it is: cd <wt> && <cmd>`                                                                                      |
| lockfile を持つ PM が 2 つ以上で、`packageManager` 無し   | stderr | `⚠️  dependencies are not installed in <wt> (found <lockfile>, <lockfile> and no packageManager field in package.json); install with the project's package manager`                   |
| VM で `attach` が失敗                                     | —      | 追加の行なし（既存の警告のみ）                                                                                                                                                        |
| VM でヘルパーが無く、PM か lockfile が見つかる            | stderr | `⚠️  dependencies are not installed in <wt> (agent-vm-node-modules is missing, so node_modules here is shared with the host); recreate the machine from the host: agent-vm rm <repo>` |

`<repo>` は引用した本体の checkout である。

実行しない場合の `<reason>` は、上から順に最初に当てはまるものを使う。

| 条件                              | `<reason>`                                                                                                                          | `<cmd>`        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `--no-install`                    | `--no-install`                                                                                                                      | 上のコマンド   |
| origin のブランチから作った       | `not run automatically because the branch comes from origin; an install runs the scripts of its package.json, so review them first` | 上のコマンド   |
| 判定した PM の lockfile が無い    | `<pm> has no lockfile here, and an install would write one`                                                                         | `<pm> install` |
| PM が yarn で、`yarn.lock` がある | `yarn is not run automatically`                                                                                                     | `yarn install` |

VM の 2 つの場合（`attach` の失敗、ヘルパーなし）は、上のどの行よりも優先する。

### 呼び出し側の読み方

install の失敗は、作成を失敗させない。作成の経路の終了コード 0 は「worktree を作った」を意味し、依存が入ったことは意味しない。ルートの install が成功した合図は、成功時だけに出る `✓ Dependencies installed` の行である。install の失敗、実行しない場合、Bash の制限時間による打ち切りのどれでも、この行は出ない。

出力の行から、取る行動を決める。上から順に、最初に当てはまる行に従う。`dependencies are not installed` は大文字と小文字を区別せずに探す。

| 出力にある行                                                               | 意味                                                         | 取る行動                                                                                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `✓ Dependencies installed`                                                 | ルートの install が終了コード 0 で終わった                   | 作業を始める                                                                                                                                                         |
| `do not install there until this succeeds`                                 | VM で差し替えが済んでいない                                  | install しない。その警告の回復手順（`agent-vm-node-modules attach <wt>`）を実行し、成功してから project の PM で install する                                        |
| `agent-vm-node-modules is missing`                                         | VM にヘルパーが無く、`node_modules` が host と共有されている | install しない。host で machine を作り直す必要があることを、ユーザーに伝える                                                                                         |
| `dependencies are not installed` で、理由が `the branch comes from origin` | origin のブランチなので、自動では実行しなかった              | 行に書いてあるとおり、そのブランチの `package.json` の `scripts`（と `.pnpmfile.cjs`）を見てから、表示されたコマンドを実行する。判断がつかなければユーザーに確かめる |
| `dependencies are not installed`（上の 3 つ以外）                          | install していない                                           | その行の手順に従う。行にコマンドが無い場合（lockfile が 2 種類）は、どの PM を使うかをユーザーに確かめる                                                             |
| `📦 Installing dependencies` があり、上のどれも無い                        | install の途中で打ち切られた                                 | `💡 To switch` の行のパスに移り、`📦` の行のコマンドを、制限時間を延ばして実行する                                                                                   |
| どれも無い                                                                 | スクリプトは install を始めていない                          | install しない（Node の project ではないか、PM を決める手がかりが無い）                                                                                              |

- `✓ Dependencies installed` が意味するのは、ルートの install の成功だけである。ルート以外の独立したパッケージ（workspace でないもの）と、host で作ったときの VM 側の install は含まない。
- パスをプログラムとして使うときは、`✓ Worktree created:` の行の値（引用していない）を読む。出力の最後の行をパスとして読まない。`💡 To switch` の行はシェルに貼るための行で、パスは引用してある（空白は `\ ` になる）。
- host で install が打ち切られた場合は、後に続く `agent-vm node-modules-sync` も走っていない。動いている machine があれば、次の起動か `agent-vm node-modules-sync <repo>` で揃う。
- install が Bash の制限時間（既定で 120 秒）を超える repo では、`--no-install` を付けて作り、表示されたコマンドを制限時間を延ばして実行する。

### script の実行と、origin のブランチ

install は、checkout したブランチのルートの `package.json` の script（`preinstall` / `postinstall` / `prepare`）と `.pnpmfile.cjs` を実行する。依存パッケージの script の可否は、PM と repo の設定（pnpm の `onlyBuiltDependencies`、bun の `trustedDependencies`、`.npmrc`）に従い、このスクリプトは PM のフラグで上書きしない。これは手で install する場合と同じである。

- 自分の checkout にあるコード（ローカルのブランチと、今の HEAD から作る新しいブランチ）では、実行する。ローカルのブランチが、以前に origin から取り込んだ他人のコードである場合も実行される。避けるには `--no-install` を付ける。
- ローカルに無く `origin/<branch>` にあるブランチは、この checkout が初めて持ってくるコードである。origin のブランチには、自分以外が書いた内容が入りうる（Renovate / Dependabot の PR の中身も、上流パッケージ経由で部分的に攻撃者の影響下にある）。そのため install を実行せず、コマンドを提示する。`package.json` の script を確かめてから、表示された 1 行を実行する。この線引きは「ローカルに既にあるか」だけを見るので、`gh pr checkout` などで先に取り込んだブランチでは実行される。

### launcher との違い

agent-vm の launcher は、起動時に install を実行しない。作成時だけ実行するのは、launcher の自動 install を却下した理由が、作成直後の worktree には当てはまらないためである。作業している agent がいなくて競合せず、PM は一意に決まらなければ実行せず、script の方針は PM と repo の設定に従う。詳細は `docs/decisions/0022-agent-vm-node-modules.md` の Amendments にある。

### 制限

- ルート以外にある独立したパッケージ（workspace でないもの）は install しない。
- `completion-gate` の PM 判定とは規則が違う。`completion-gate` は `packageManager` を読まず、lockfile に優先順位（bun → pnpm → yarn → npm）を付ける。このコマンドは宣言を先に読み、lockfile が 2 種類で宣言が無ければ実行しない。`packageManager: pnpm@...` を宣言し、pnpm と bun の lockfile を持つ repo では、作成時は pnpm、`completion-gate` は bun を選ぶ。

## agent-vm との連携

agent-vm を使う repo では、作った worktree の `node_modules` を VM ローカルに差し替える（`docs/decisions/0022-agent-vm-node-modules.md`）。

- **VM の中**（`/etc/agent-vm` があり、`agent-vm-node-modules` がある）: 作成の後に `agent-vm-node-modules attach <worktree>` を実行する。失敗したら、警告と回復手順を 1 行出す。作成そのものは成功のままである。警告が出ている間は、その worktree で install しない（host の worktree に linux 用のパッケージが入る）。
  - `attach` が成功したら、依存をインストールする（終了コード 0。ヘルパーは、対象のパッケージを 1 つでも取りこぼすと 0 以外で終わる）。mount された `node_modules` に対する `npm ci`、`pnpm install --force`、`bun install --force` で mount が保たれることは、実機で確かめてある（`docs/agent-vm.md` の V28）。ここで実行する `--frozen-lockfile` の形そのものは、VM の実機では確かめていない。
  - `attach` が失敗したら、install しない。既存の警告が回復手順を出すので、依存に関する行は足さない。lockfile が 2 種類ある場合の警告も出さない。
  - `agent-vm-node-modules` が無ければ、install しない。`package.json` から PM か lockfile が見つかる worktree に限り、理由と回復手順（host での `agent-vm rm <repo>`）を警告する。`--no-install` を付けていても、install を勧めない。
- **host**（`agent-vm` がある）: 依存をインストールした後に、`agent-vm node-modules-sync <repo>` を実行する。この repo の machine が動いていなければ、何もしない。動いていれば、起動中の処理が repo の lock を持っている間（最大で約 5 秒）と VM での sync の間、作成の完了が遅れる。失敗したら、agent-vm の警告に続けて 1 行出す。次の agent-vm の起動で揃う。sync の成否は install に影響しない。
  - install を先にするのは、sync が VM に、host と共有するツリーの中へ mount 先の `node_modules` を作らせるためである。sync の後に host で `node_modules` を消して作り直すと、VM の mount は失効し、次の sync まで張り直されない。
  - 動いている machine があると、sync は `node_modules in the VM is empty for <wt> (the host has one)` の案内を出す。VM 側にも install が要る、という案内である。
- どちらも無い環境では、依存のインストールだけが動く。

## 使用例

### 既存ブランチのworktreeを作成

```bash
git-worktree-create feature-login
```

### 新規ブランチのworktreeを作成（fetch した origin の既定ブランチから）

```bash
git-worktree-create new-feature
```

### 起点を指定して新規ブランチのworktreeを作成

```bash
git-worktree-create new-feature origin/release
```

### 今の HEAD から積み重ねる

```bash
git-worktree-create stacked-feature HEAD
```

### リモートブランチからworktreeを作成

```bash
git-worktree-create origin-feature
```

## worktreeの場所

Worktreeは以下の場所に作成されます：

```
<repo-root>/.git/worktree/<branch-name>
```

`<repo-root>` は本体の checkout です。linked worktree の中で実行しても、`git rev-parse --git-common-dir` で本体の `.git/worktree/` を求めてそこに作ります。

例：

```
/home/user/myproject/.git/worktree/feature-login
```

## 注意事項

- worktreeは既にディレクトリが存在する場合は作成されません
- `-` で始まる未知の引数は、worktree を作らずに usage を出して終了コード 1 で終わる（`--no-instal` のような綴り違いに、原因の分かるエラーを返すため）
- 2 つ目の位置引数は `<base>` で、3 つ目以降はエラーになる。`help` という語は、先頭の引数のときだけ help として扱う
- リポジトリのルートディレクトリ内でgitコマンドが実行可能である必要があります

## 関連コマンド

- `git-worktree-cleanup`: 不要なworktreeを削除
- `git worktree list`: 既存のworktreeを一覧表示
- `git worktree remove`: 特定のworktreeを削除

## 実装

スクリプトの場所: `~/.local/bin/git-worktree-create`

ソースコード: `dot_local/bin/executable_git-worktree-create`
