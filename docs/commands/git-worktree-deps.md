# git-worktree-deps

Prepare the dependencies of a git worktree

## 概要

`git-worktree-deps` は、作成した worktree でテストや lint を実行できるよう依存関係を準備する。`git-worktree-create` と Claude Code の `WorktreeCreate` hook の双方から呼ばれるため、どちらの経路で作成しても同一条件でインストールされる。

agent-vm のマシン内では VM ローカルの `node_modules` を attach してからインストールする。ホスト側ではインストール後に稼働中のマシンへ sync を要求する。attach に失敗した場合はインストールを実行しない。

パッケージマネージャーの判定と実行コマンドは [git-worktree-create](./git-worktree-create.md) の「依存のインストール」と同一である。

## 使用方法

```bash
git-worktree-deps [--no-install] [--source new|local|remote] [--timeout <秒>] <worktree>
```

- `--no-install`: パッケージマネージャーの実行のみ省略し、実行すべきコマンドを表示する（attach と sync は実行する）。
- `--source`: コードの出どころを指定する。`new`（省略時）と `local` はインストールを実行する。`remote` は `origin/<branch>` から取り込んだコードであり `package.json` のスクリプトを確認していないため、インストールせずコマンドのみ表示する。
- `--timeout`: 本 CLI 開始時点からの経過秒数でインストールを打ち切る。attach に要した時間は持ち時間から差し引く。`timeout` または `gtimeout` が必要であり、いずれも存在しない場合はインストールしない。

インストールの失敗・タイムアウト時は警告を出力して終了コード 0 で終了する（worktree 自体は利用可能なため）。引数の誤りのみ終了コード 1 とする。

## 途中で中断したインストール

インストールが失敗またはタイムアウトで終了した場合、`node_modules` の中身を削除する。不完全な `node_modules` が残ると依存解決済みと誤認されるためである。

- 削除するのは、インストール前に `node_modules` が存在しないか空だった場合のみとする。
- インストール前から中身が存在した場合は削除せず警告のみ出力する。
- symlink の `node_modules` には触れない。
- `node_modules` ディレクトリ自体は残す（VM ではマウント先であるため）。

削除処理中は `node_modules/.git-worktree-deps-incomplete` を配置し、完了後に削除する。このファイルが残存している場合は削除処理が途中停止していることを示すため、次回案内で未インストール扱いとして本 CLI の再実行を促す。再実行時は中身を再削除したうえでインストールする。

## Claude Code の worktree

`WorktreeCreate` hook は、新規作成した worktree に対して `--source new --timeout <残り時間>` で呼び出す。名前が `agent-` または `wf_` で始まる worktree と再利用した worktree には `--no-install` を指定する（理由とタイムアウト計算は ADR-0033 の Amendments を参照）。

インストールしなかった worktree には、依存関係が未導入である旨を hook の案内（`[deps]`）で通知する。セッションには `SessionStart` で、subagent には `SubagentStart` で届く。

## 実装

- スクリプト配置先: `~/.local/bin/git-worktree-deps`
- ソースコード: `home/dot_local/bin/executable_git-worktree-deps`
- テスト: `tests/git-worktree-deps/run.sh`
