# git-worktree-deps

作成した Git worktree でテストや lint をすぐ実行できるよう依存関係を準備するコマンドである。`git-worktree-create` と Claude Code の `WorktreeCreate` hook の双方から呼ばれ、同一条件で処理する。

agent-vm のマシン内では VM ローカルの `node_modules` を `attach` してからインストールし、`attach` 失敗時は実行しない。ホスト側ではインストール後に稼働中マシンへ `node-modules-sync` を要求する（詳細は `docs/decisions/0022-agent-vm-node-modules.md`）。

## 使用方法

```bash
git-worktree-deps [--no-install] [--source new|local|remote] [--timeout <秒>] <worktree>
git-worktree-deps --help
```

- `--no-install`: パッケージマネージャーの実行のみ省き、実行すべきコマンドを表示する（`attach` と `sync` は実行する）。
- `--source`: コードの出どころを指定する。`new`（省略時）と `local` はインストールする。`remote` は `origin/<branch>` から初取得したコードであり `package.json` のスクリプトを確認していないため、実行せずコマンドのみ表示する。
- `--timeout`: 本 CLI 開始からの経過秒数でインストールを打ち切る（`attach` の所要時間を差し引く）。`timeout` または `gtimeout` がなければ実行しない。

インストールの失敗やタイムアウト時は警告を出して終了コード 0 で終わる（worktree 自体は使えるため）。引数の誤りのみ終了コード 1 とする。

## パッケージマネージャーの判定とコマンド

worktree ルートの `package.json` のみを対象とし、workspace 外の独立パッケージは扱わない。`package.json` がなければ何もしない。

1. `packageManager` フィールドの先頭一致（`pnpm@` / `bun@` / `npm@` / `yarn@`）があればその PM を採用する。
2. 該当しない場合は lockfile を数える。対象は `pnpm-lock.yaml`、`bun.lock`、`bun.lockb`、`package-lock.json`、`npm-shrinkwrap.json`、`yarn.lock` である。
3. lockfile を持つ PM が 1 つなら採用し、2 つ以上なら警告して実行しない。0 個なら何も出力しない。
4. 採用した PM 自身の lockfile がない場合は lockfile を書かないよう実行せず、`<pm> install` を案内する。

| PM   | 実行コマンド                     | 自動実行 |
| ---- | -------------------------------- | -------- |
| pnpm | `pnpm install --frozen-lockfile` | 実行する |
| bun  | `bun install --frozen-lockfile`  | 実行する |
| npm  | `npm ci`                         | 実行する |
| yarn | `yarn install`                   | 提示のみ |

yarn を自動実行しないのは、lockfile 固定フラグが v1 と v2 以降で異なり、v2 以降の既定（PnP）は `node_modules` 外へ生成するためである。PM 実行ファイルは worktree 移動前に絶対パスへ解決し、stdin は `/dev/null` に閉じる。

## 途中で中断したインストール

インストールが失敗またはタイムアウトした場合、開始前に `node_modules` が存在しないか空だったときのみ中身を削除する。`node_modules` ディレクトリ自体は VM のマウント先のため残す。開始前から中身があった場合と symlink には触れない。

削除処理中は `node_modules/.git-worktree-deps-incomplete` を置き、完了後に消す。このファイルが残っている場合は途中停止とみなし、再実行時に中身を再削除してからインストールする。

## Claude Code の worktree

`WorktreeCreate` hook は新規 worktree に `--source new --timeout <残り時間>` で呼び出す。名前が `agent-` または `wf_` で始まる worktree と再利用 worktree には `--no-install` を渡す。理由と計算方法は `docs/decisions/0033-claude-worktrees-under-git-dir.md` を参照する。未導入の worktree には `SessionStart` と `SubagentStart` で `[deps]` 案内が届く。

## 実装

- 配置先: `~/.local/bin/git-worktree-deps`
- ソースコード: `home/dot_local/bin/executable_git-worktree-deps`
- テスト: `tests/git-worktree-deps/run.sh`
