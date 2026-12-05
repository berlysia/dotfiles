---
name: git-safety
description: ブランチや worktree の削除、更新、初期化、並行作業、部分 stage と整形の境界を扱うときに使用する。GitHub の CI 待ちや保護設定の調査、履歴書き換えの手順には使用しない。
read-before: ["Bash(git-worktree-create)", "Bash(git worktree add)"]
---

# Git の安全な操作

## 部分 stage と整形

1. `git diff --cached` と `git diff` で、今回含める変更と残す変更を確認する。対話操作が使えない場合は、対象 hunk のみのパッチを `git apply --cached` で適用し、両方の差分を再確認する。これにより作業ツリーを変更せずにコミット境界を保てる。
2. 整形フックでは `git diff --quiet -- <path>` の終了コードを確認する。0 は index と作業ツリーの一致、1 は未 stage の変更を示し、それ以外はエラーとして扱う。
   - 部分 stage の検査には `git show :<path>` の内容を使用し、oxfmt であれば `--stdin-filepath <path>` で得た整形結果と比較する。作業ツリーに対する `--check` ではコミット内容を検査できないためである。
   - 非対応形式を除外する場合も診断文を照合し、構文エラーと区別する。
3. 整形はプロジェクトのスクリプト経由で対象ファイルに対して実行する。大きな整形差分を内容変更と別コミットに分けると、変更理由を追いやすくなる。全体整形フックがある場合は実行前後の差分を比較し、並行作業のファイルに及んだ変更も担当セッションと確認したうえで、最終状態で検査する。
4. 各コミットの実装と設定の整合性を検査し、コメントとコミット本文がその時点でも正しいか確認する。最終状態で通っても、中間コミットが単独で通るとは限らない。署名に失敗した場合は検査失敗と区別して報告し、index を確認して次の変更群を混ぜない。
5. 整形用の Codex 許可ルールでは、`prefix_rule` にスクリプト名と必要なフラグまで引数ごとに列挙する。`lint` は `lint:fix` に一致せず、`bun run` のみでは別スクリプトも許可してしまう。`justification` には読み取り専用かファイル書き換えを伴うかを明記する。また、整形の CI 検査を追加した場合は、集約ジョブのトリガーと必須ワークフロー一覧にも登録する。集約されなければ失敗してもマージを阻止できない。

## 並行セッションの作業場所

1. `pwd` と `git rev-parse --show-toplevel --git-dir --git-common-dir` の出力を照合する。追加 worktree の git-dir は本体の `.git/worktrees/<name>` を指すため、作業ファイルと管理情報の場所を区別できる。委譲時はツールの `--cwd <worktree>` などに絶対パスを渡し、起動後の cwd も確認する。親セッションの `cd` を引き継ぐとは限らないためである。
2. 土台の調査には `git log <base>` のように参照を明示し、`git log <base>..<branch>` で流入するコミットを確認する。現在の HEAD から新規ブランチを作成する前に起点の SHA を確認しておけば、別セッションのブランチや rebase 中の detached HEAD を誤って土台にしない。
3. 土台の SHA が変わった場合は、件名だけで同一履歴と判断せず、最新の土台との関係を確認する。方針に沿って土台へ載せ直したら検査し、fast-forward を再試行する。検査中にも土台が動き得るため、`--ff-only` の失敗を強制更新へ切り替えない。マージ後にローカルのブランチ切り替えや同期まで行うコマンドについては、使用中の checkout への影響も確認する。
4. 削除前には使用中のプロセスも調査する。Linux では `/proc/<pid>/cwd` で対象 worktree 内を指すプロセスを確認する。常駐プロセスが起動時の cwd を保持していることがあるため、未コミット変更がなくても使用中であれば削除を保留する。
5. 別 worktree で作業・PR 化する場合は最初から worktree 側で編集し、本体 checkout に複製元の未コミット差分を残さない。共有 checkout の `.git` や作業ツリーを変更する前には、並行セッションが同じ checkout で作業や後片付けを実行中でないか確認する。別セッションが操作中であれば即座に手を止め、競合を回避する。

## worktree 作成後の準備

1. 作成コマンドの出力を順に読み、依存導入の成功とスキップ理由を確認する。成功表示がないだけで install を開始せず、VM の依存ディレクトリ差し替え失敗であれば実行しない。パッケージマネージャーを一意に特定でき、既存の許可範囲内で lockfile を変更せず導入できる場合のみ実行する。リモート由来ブランチではコマンド提示にとどめる。自動導入できない場合は理由と必要なコマンドを示す。ホスト側では依存導入を VM への同期より先に行う。
2. 信頼設定やリンク作成の既存判断を引き継ぐ前に、本体で許可済みの対象と worktree の対象を比較する。mise 設定は内容が同一の場合のみ信頼を引き継ぎ、異なる場合は対象パスと必要な操作を示す。親ディレクトリ全体への trust は今後配置する別ブランチの設定も許可するため、個別設定の同一性確認とは区別する。
3. 検査ツールが読み込む設定の絶対パスを確認する。`.git/` 配下から上位を探索すると本体の設定を選んでしまうことがあり、両者が同一内容では誤探索に気づけない。セッション名から基準パスを照合する処理では、実際に使用する処理と同じ正規化を候補に施してから符号化する。異なるパスが同じ名前になる場合、worktree 内の深い cwd、名前が不一致の場合も確認し、名前から元のパスを復元できるとは仮定しない。

## ブランチ・worktree を削除する前

1. 対象の先端 SHA と取り込み先を明示し、`git worktree list` で checkout 先と detached HEAD を確認する。PR が merged であっても、手元に追加コミットが存在することがあるため、PR の head とローカルの先端も照合する。
2. `git status --short --untracked-files=all` と `git ls-files --others --ignored --exclude-standard` で、未コミット・未追跡・無視ファイルを確認する。「取り込み済み」と「削除して失うものがない」は別の判定である。`.tmp/` の計画・メモや、そのブランチにしかない管理元ファイルを残したまま削除しない。作成直後のブランチも祖先判定では取り込み済みになるため、ファイル確認は省略できない。
3. `git merge-base --is-ancestor <branch> <target>` で履歴に同一コミットが存在するか調べる。終了コード 0 は祖先、1 は祖先でないことを示す。それ以外はエラーとして扱い、`! command` で未取り込みと混同しない。
4. 祖先でない場合は `git cherry <target> <branch>` で差分の同等性を調べる。`-` は同等のパッチ、`+` は未対応のパッチを示し、squash や rebase の手法自体を識別する表示ではない。複数コミットの squash は 1 対 1 で比較できず、途中の merge や周辺行の変更で patch-id が一致しないこともあるため、`+` のみで内容欠落を断定しない。
5. 判定が食い違う場合は `git range-diff` などで対応コミットを調べ、変更した全ファイルの内容を取り込み先の対応コミットと照合する。取り込み後に同一箇所が変更されると、現在の target との差分や 3-way merge だけでは判定できない。`git cherry` に `-U0` を追加しても比較は変わらず、独自に文脈を除いた patch-id 比較では位置の異なる同一行も同一視し得る。判定不能であれば削除を保留する。
6. `git branch -d` の拒否は、指定した target への未取り込みを意味するとは限らない。判定先は upstream、未設定なら現在の HEAD である。`-D` を実行する前には上記の照合に加え、文書内のコミット参照と元の SHA が取り込み先履歴に残るかも確認する。内容が同じでもハッシュ参照を保持できるとは限らないためである。
7. 対象を checkout した worktree を外してからブランチを削除する。detached HEAD は残すブランチがないため、先端コミットの保存先を確認する。cleanup が残存ファイルや対話確認で保留した対象をまとめて強制削除しない。stash はリポジトリ全体で共有されるため、対象ブランチの後片付けとして削除しない。

## リモートとの比較と作業ツリーの更新

1. 比較前に `git fetch <remote>` を実行する。`origin/*` は最後の fetch 時点の情報である。`git rev-list --left-right --count <local>...<remote>/<branch>` の左はローカル固有、右はリモート固有のコミット数として読み、固有コミットの内容も確認する。
2. 更新前に未コミットのファイルと、`git diff --stat HEAD..<incoming>` などで流入する変更を比較する。重ならなければ未コミット変更があっても fast-forward できる場合がある。重なる場合は変更の保持方法を決めてから更新し、自動退避で他の作業を動かさない。
3. ローカルの `--ff-only` 成功と push の可否を分けて報告する。ローカル同士が fast-forward できてもリモートとは分岐していることがある。取り込み方法はリポジトリの方針を確認する。
4. リモートの base から切った作業ブランチは、upstream が base のままのことがある。初回 push は `git push -u <remote> <branch>` で作業ブランチ自身を設定し、`git branch -vv` で確認する。引数なしの push が base に向かわないようにする。
5. 共有 checkout へ未コミット差分や未 push コミットが残った状態で同期・整理する際は、破棄や再採番の前に 2 点を確認する。第一に `gh pr list --state merged`・`origin/<default>`・既存 worktree と対象全ファイルを `diff` 照合する。これにより別 worktree で既にマージ済みの重複残骸に他作業の追記がないか確かめられる。さらに `git branch -a --contains <sha>` を使い、他ブランチへ未反映のコミットは退避ブランチに逃がす。重複した未追跡ファイルは `git checkout .` や `git clean -fd` を使わず、確認済みパスを個別指定して除去する。

## Git Worktree Convention

- Use separate worktrees for concurrent sessions, since switching branches moves shared HEAD. Confirm cwd, git-dir and common-dir; give delegates an explicit cwd.
- Prepare dependencies before completion checks, keeping the lockfile fixed. In a VM, confirm dependency isolation succeeded before installing, to avoid changing host dependencies.

- **Path**: The CLI and Claude WorktreeCreate hook create worktrees at `~/worktrees/<repo>/<branch-name>`. Use their shared location rule; do not move worktrees merely to obtain sandbox write access. A different repository nested in the current checkout can inherit its lint configuration, and `.git/` paths can be excluded by development servers.
- **Tools**: Use `git-worktree-create` / `git-worktree-cleanup` (`~/.local/bin/`). Do **not** invoke `git worktree add` directly. Exception: the throwaway detached worktree of formal-check's 「実コードを壊す確認」 (`formal-check-break-*` under a `mktemp -d` directory) follows the formal-check skill and uses `git worktree add --detach`, because its recovery steps identify the worktree by that name and place, which `git-worktree-create` cannot produce
- **Claude Code's own worktrees** (`claude --worktree`, subagent `isolation: "worktree"`, `claude remote-control --spawn worktree`): the `WorktreeCreate` hook creates them at `~/worktrees/<repo>/worktree-<name>` on branch `worktree-<name>`. They are not created under `.claude/worktrees/`. `SubagentStop` removes them only when they hold no new work. `WorktreeRemove` (the user chose to remove) removes the directory: a branch with new commits is kept; uncommitted or untracked changes, or another checked-out branch, are first saved as a commit under `refs/claude-worktree/<branch>/<UTC time>`; ignored files such as `.env` are not saved and are lost. Remove a kept branch with `git-worktree-cleanup` or `git branch -D` once its work is merged
- **Restarting Remote Control for a folder listed in `~/.config/rc/claude-projects`**: tell the user to run `rc-sync restart <name>` (for codex, `rc-sync restart codex`). Never suggest `claude remote-control --continue` there, least of all from one of its worktrees: it registers a single-session (capacity 1) server on the same environment, and the app then shows the folder as full until that session is archived

## Codex から worktree を扱う

- 作成前に現在の書き込み許可を確認する。`git-worktree-create` が成功しても、その場所を現在の Codex が編集できるとは限らない。
- `git worktree list --porcelain` の登録先と `realpath` を照合し、対象の絶対パスを使用する。通常は `codex -C <対象worktree>` で起動する。本体 checkout を作業ルートにする場合の対象限定追加指定は `docs/commands/git-worktree-create.md` に従う。このセクションは Codex 主セッションの起動手順であり、Claude からの委譲許可ルールは変更しない。
- `~/worktrees` 全体やリポジトリの親ディレクトリを常設の `writable_roots` に追加しない。必要な worktree のみを指定する。
- 起動時の指定は既存セッションへ後付けされない。途中で作成した worktree が許可外であれば、対象への必要な操作のみ昇格するか、その worktree を指定した新しい Codex を起動する。書き込み許可を得るための移設を既定の対処にしない。
- ファイルの編集可否と Git 管理領域への書き込み可否は別に確認する。起動時の対象指定だけで commit まで可能になったと推測しない。

## 届く経路

worktree の作成前は、このスキルが未読であれば hook が停止して読むよう求める。その他の Git 操作は既存の `description` が案内する。
