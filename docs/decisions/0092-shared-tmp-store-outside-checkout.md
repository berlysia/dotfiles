# ADR-0092: 共有の .tmp の実体を checkout の外の置き場に置く

本体の checkout と worktree が共有する `.tmp` の実体を、checkout の外の置き場 `${XDG_STATE_HOME:-$HOME/.local/state}/shared-tmp/<本体の checkout の名前>-<common dir の realpath の sha256 の先頭 12 桁>` に置く。本体の `.tmp` も worktree の `.tmp` も、その置き場への symlink にする。worktree を消しても文書が残り、Claude Code の worktree の隔離のもとでも wfDir に書ける。

## Status

accepted (2026-11-24)

## Context

worktree の `.tmp` は、本体の checkout の `.tmp` への symlink だった（afcbc6fac）。worktree を消すと、worktree の中に書いたメモや Document Workflow の成果物も消えたので、実体を本体に置いて共有した。

Claude Code 2.1.330 以降、worktree に隔離されたセッションは、書き込み先を解決したパスが本体の checkout の中にあると、Write と Edit を拒否する。そのため `<worktree>/.tmp/sessions/<id>` の wfDir に書けなくなった（dotfiles-feedback #90）。

2.1.331 で、使い捨ての 2 つの repo に `claude -p --worktree` を起動して確かめた。本体の `.tmp` が実ディレクトリの repo では、worktree からの Write が拒否された。本体の `.tmp` が checkout の外のディレクトリへの symlink の repo では、worktree の `.tmp` → 本体の `.tmp` → 外の置き場と 2 段たどっても、Write が通った。

worktree の `.tmp` を実ディレクトリにする案は、利用者が退けた。共有の symlink は、worktree の自動削除で文書が消えるのを防ぐために入れたものだからである。

## Decision

### K1: 置き場は checkout の外に置き、repo ごとに 1 つにする

- 置き場の名前は、本体の checkout の名前と common dir の realpath の hash で決める。名前だけでは、同じ名前の別の repo が置き場を取り合う。hash だけでは、人が置き場を見ても repo が分からない。
- origin の URL を名前に使う案は採らない。origin の無い repo と、同じ origin の clone が 2 つある場合に、置き場を取り合うからである。
- checkout を別のパスへ移すと、計算した名前が変わり、`.tmp` は前の置き場を指したままになる。このときは SessionStart の hook が、前の置き場と、新しい名前へ移す `mv` のコマンドを案内する。自動では移さない。

### K2: 置き場として受け入れる形を絞る

- 置き場の親 `<state>/shared-tmp` と置き場は、どちらも symlink でない実ディレクトリで、所有者が今のユーザーで、mode が 0700 のものだけを使う。
- `sharedTmpTarget` は、`<root>/.tmp` が symlink で、その realpath が計算した置き場か、移し替え前の本体の実ディレクトリの `.tmp` に一致するときだけ、共有の `.tmp` と判定する。置き場が `~/.ssh` などを指す symlink だと、file-access-guard がその下を repo の中として許してしまうからである。

### K3: 本体の移し替えは worktree を作るときに行い、失敗したら今の形に戻す

- `git-worktree-create` と WorktreeCreate の hook が、本体の `.tmp` を置き場へ rename し、0700 にしてから、本体の `.tmp` を置き場への symlink にする。worktree を作らずに移すには `git-worktree-create --migrate-tmp` を使う。chezmoi apply の run script では移さない。run script は chezmoi の repo しか知らないからである。
- 置き場が既にある、別の filesystem にある、rename の後に本体の `.tmp` が作り直された、置き場が K2 の条件を満たさない、のどれかなら移し替えを止める。中身を消すことも、merge することもしない。worktree の `.tmp` は今の形（本体の `.tmp` への symlink）で作る。worktree の `.tmp` が無いと、セッションが worktree の中に実ディレクトリの `.tmp` を作り、WorktreeRemove でその文書が消えるからである。

### K4: 片付けの判定は変えない

WorktreeRemove（`claude-worktree.ts`）と `git-worktree-cleanup` は、worktree の `.tmp` と本体の `.tmp` の realpath を比べて、共有の `.tmp` を作業でないとみなす。置き場の形でも両者は一致するので、コードは変えない。ADR-0033 の「作業なし」の定義は、共有の置き場を指す `.tmp` の symlink と読み替える。

### 却下した案

- worktree の `.tmp` を実ディレクトリにし、`.tmp/docs` などだけを本体への symlink にする案。wfDir は worktree の中になるが、WorktreeRemove が `.tmp/sessions` を無視ファイルとして知らせずに消すので、利用者の条件に反する。

### 決定しないこと

- 起動の root が本体になる経路（EnterWorktree、別セッションからの起動で `CLAUDE_PROJECT_DIR` が本体を指す件、dotfiles-feedback #79）は扱わない。`docs/plans/enterworktree-vs-wfdir.md` に残す。
- worktree の `.tmp` を Codex の `workspace-write` から書けるようにすることは扱わない。今も worktree の外にあり、変わらない。
