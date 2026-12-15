# git-worktree-create

`~/worktrees/<repo>/<branch-name>` に新しい Git worktree を作成するコマンドである。linked worktree 内から実行しても、`git rev-parse --git-common-dir` で本体 checkout 側のリポジトリを基準に解決する。

## 使用方法

```bash
git-worktree-create [--no-install] <branch-name> [<base>]
git-worktree-create --migrate-tmp
git-worktree-create --help
```

### 引数とオプション

- `<branch-name>`: worktree で使用するブランチ名。
- `<base>`: 新規ブランチを切る起点（コミットに解決できる任意の指定）。省略時は fetch した `origin` の既定ブランチ、なければ現在の `HEAD` から切る。積み重ね作業では `HEAD` を渡す。
- `--no-install`: 依存関係をインストールせず、実行すべきコマンドのみ表示する（ブランチ名の前後どちらでも指定可）。
- `--migrate-tmp`: 本体 checkout でブランチ引数なしに実行する。本体の `.tmp` を共有ストアへ移し、symlink に置き換える。
- `--help`, `-h`: 位置を問わずヘルプを表示して終了コード 0 で終わる。先頭引数に `help` を渡した場合も同様だが、2 つ目の位置引数にある `help` は `<base>` として扱う。

## ブランチ解決と起点

以下の優先順位でブランチを処理する。

1. **ローカルブランチがある**: 既存ローカルブランチから worktree を作成する。
2. **リモートブランチがある**: `origin/<branch>` を追跡するローカルブランチと worktree を作成する。
3. **どちらもない**: `<base>`、未指定なら fetch した `origin/HEAD`（未解決時は現在の `HEAD`）から新規ブランチを作成する。

### 検証と fetch

- ローカルまたは `origin` に同名ブランチがある状態で `<base>` を渡すと、作成前に終了コード 1 で止める。
- 3 つ目以降の位置引数、不正なブランチ名、コミットに解決できない `<base>`、未知の `-` オプション、既存ディレクトリも同様に終了コード 1 で止める。
- `<base>` 指定や `origin/HEAD` 起点の新規ブランチには upstream が付かない。初回 push には `git push -u` または `push.autoSetupRemote` が必要である。
- 新規ブランチの起点がローカルブランチまたは `origin` のブランチなら、そのブランチ名を `branch.<name>.integrate` に記録する。detached HEAD・コミット・タグ起点や既存ブランチでは記録しない。
- ローカルに同名ブランチがない状態で `origin` を持つときは、作成前に `git fetch --quiet origin` を 1 回実行する。`timeout` がある環境では既定 30 秒（`GIT_WORKTREE_CREATE_FETCH_TIMEOUT` で変更可）で打ち切る。
- fetch に失敗しても前回 fetch 時点の ref で続行し警告を出す。`origin/HEAD` が未設定で fetch に成功した場合は `git remote set-head origin --auto` を 1 回試す。
- 新規ブランチの起点がローカルブランチで upstream より遅れているか分岐している場合、警告を出す（作成自体は終了コード 0）。

## 共有 `.tmp` と依存関係

### 共有 `.tmp` リンク

`.tmp/` が ignore されているリポジトリでは、作成後に `<worktree>/.tmp` を共有ストアへの symlink として張る。共有ストアの配置先は `${XDG_STATE_HOME:-~/.local/state}/shared-tmp/<repo>-<hash12>`（権限 `700`）である。

- 未移行なら本体 `.tmp` の移行を試み、失敗時は本体の `.tmp` へ張る。
- `.tmp` 自体が untracked 扱いになる場合は `<common>/info/exclude` に `/.tmp` を追記する。
- 既に `.tmp` がある場合や `.tmp/` が ignore 対象外の場合は警告を出してスキップする。

### 依存関係と agent-vm

作成後に [git-worktree-deps](./git-worktree-deps.md) を呼び、依存インストールと agent-vm 連携を実行する。VM 内では `attach` 後にインストールし、ホスト側ではインストール後に `node-modules-sync` を呼ぶ。判定ルールと省略条件は [git-worktree-deps](./git-worktree-deps.md) を参照する。

## Codex で作業するとき

worktree の作成と、実行中の Codex セッションからの編集可否は別問題である。`git worktree list --porcelain` と `realpath` で対象 worktree の絶対パスを確認し、新規セッションを起動する。

```bash
# 通常
codex -C <対象worktreeの絶対パス>

# 本体 checkout を作業ルートにしつつ対象 worktree のみ許可する場合
codex -C <本体checkoutの絶対パス> --add-dir <対象worktreeの絶対パス>
```

既存セッションで許可外となった場合は、必要な操作のみ昇格するか、対象を指定して新規セッションを起動する。`~/worktrees` 全体の常設許可や別リポジトリ内側への移設では対処しない。

## 使用例

```bash
git-worktree-create feature-login              # 既存ブランチまたはリモートブランチ
git-worktree-create new-feature                # fetch した origin の既定ブランチから新規作成
git-worktree-create new-feature origin/release # 起点を指定して新規作成
git-worktree-create stacked-feature HEAD       # 現在の HEAD から積み重ねる
git-worktree-create --migrate-tmp              # 本体 checkout の .tmp を共有ストアへ移行
```

## 関連コマンドと実装

- 関連コマンド: [git-worktree-deps](./git-worktree-deps.md)、[git-worktree-cleanup](./git-worktree-cleanup.md)、`git worktree list`、`git worktree remove`
- 配置先: `~/.local/bin/git-worktree-create`
- ソースコード: `home/dot_local/bin/executable_git-worktree-create`
- テスト: `tests/git-worktree-create/run.sh`
