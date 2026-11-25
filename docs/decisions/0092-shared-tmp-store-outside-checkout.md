# ADR-0092: 共有の .tmp の実体を checkout の外の置き場に置く

本体の checkout と worktree が共有する `.tmp` の実体を、checkout 外の置き場 `${XDG_STATE_HOME:-$HOME/.local/state}/shared-tmp/<本体の checkout の名前>-<common dir の realpath の sha256 の先頭 12 桁>` に配置する。本体の `.tmp` も worktree の `.tmp` も、その置き場への symlink とする。これにより、worktree を削除しても文書が残り、Claude Code の worktree 隔離下でも wfDir に書き込める。

## Status

accepted (2026-11-24)

## Context

worktree の `.tmp` は、本体の checkout の `.tmp` への symlink だった（afcbc6fac）。worktree を削除すると worktree 内に書いたメモや Document Workflow の成果物も消えてしまうため、実体を本体に置いて共有していた。

Claude Code 2.1.330 以降、worktree に隔離されたセッションは、書き込み先を解決したパスが本体の checkout 内にある場合、Write と Edit を拒否する。そのため `<worktree>/.tmp/sessions/<id>` の wfDir に書き込めなくなった（dotfiles-feedback #90）。

2.1.331 で、使い捨ての 2 つの repo に `claude -p --worktree` を起動して検証した。本体の `.tmp` が実ディレクトリの repo では worktree からの Write が拒否されたが、本体の `.tmp` が checkout 外ディレクトリへの symlink である repo では、worktree の `.tmp` → 本体の `.tmp` → 外の置き場と 2 段たどっても Write が通った。

worktree の `.tmp` を実ディレクトリにする案はユーザーが却下した。共有 symlink は worktree の自動削除で文書が消えるのを防ぐために導入したものだからである。

## Decision

### K1: 置き場は checkout の外に置き、repo ごとに 1 つにする

- 置き場の名前は、本体の checkout 名と common dir の realpath の hash で決定する。名前だけでは同名の別 repo が置き場を取り合い、hash だけでは人が置き場を見ても repo を判別できないためである。
- origin の URL を名前に使う案は採用しない。origin のない repo や、同じ origin の clone が 2 つある場合に置き場を取り合うためである。
- checkout を別パスへ移動すると計算した名前が変わり、`.tmp` は前の置き場を指したままになる。この場合は SessionStart の hook が、前の置き場と新しい名前へ移動する `mv` コマンドを案内する。自動では移動しない。

### K2: 置き場として受け入れる形を絞る

- 置き場の親 `<state>/shared-tmp` と置き場は、いずれも symlink でない実ディレクトリで、所有者が現在のユーザーであり、mode が 0700 のもののみを使う。
- `sharedTmpTarget` は、`<root>/.tmp` が symlink で、その realpath が計算した置き場か、移行前の本体の実ディレクトリ `.tmp` に一致するときのみ共有の `.tmp` と判定する。置き場が `~/.ssh` などを指す symlink だと、file-access-guard がその配下を repo 内として許可してしまうためである。

### K3: 本体の移し替えは worktree を作るときに行い、失敗したら今の形に戻す

- `git-worktree-create` と WorktreeCreate の hook が、本体の `.tmp` を置き場へ rename し、0700 にしてから本体の `.tmp` を置き場への symlink にする。worktree を作らずに移行するには `git-worktree-create --migrate-tmp` を使う。chezmoi apply の run script では移行しない。run script は chezmoi の repo しか知らないためである。
- 置き場が既にある、別の filesystem にある、rename の後に本体の `.tmp` が作り直された、置き場が K2 の条件を満たさない、のいずれかに該当すれば移行を停止する。中身を削除することも merge することもしない。worktree の `.tmp` は現行の形（本体の `.tmp` への symlink）で作成する。worktree の `.tmp` がないと、セッションが worktree 内に実ディレクトリの `.tmp` を作成し、WorktreeRemove でその文書が消えてしまうためである。

### K4: 片付けの判定は変えない

WorktreeRemove（`claude-worktree.ts`）と `git-worktree-cleanup` は、worktree の `.tmp` と本体の `.tmp` の realpath を比較し、共有の `.tmp` を作業でないとみなす。置き場の形でも両者は一致するため、コードは変更しない。ADR-0033 の「作業なし」の定義は、共有の置き場を指す `.tmp` の symlink と読み替える。

### 却下した案

- worktree の `.tmp` を実ディレクトリにし、`.tmp/docs` などだけを本体への symlink にする案。wfDir は worktree 内になるが、WorktreeRemove が `.tmp/sessions` を無視ファイルとして通知なく削除するため、ユーザーの条件に反する。

### 決定しないこと

- 起動の root が本体になる経路（EnterWorktree、別セッションからの起動で `CLAUDE_PROJECT_DIR` が本体を指す件、dotfiles-feedback #79）は扱わない。`docs/plans/enterworktree-vs-wfdir.md` に残す。
- worktree の `.tmp` を Codex の `workspace-write` から書けるようにすることは扱わない。現在も worktree の外にあり、変わらない。
