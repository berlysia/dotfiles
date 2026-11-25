# git-worktree-cleanup

Remove git worktrees whose work is finished, without touching worktrees that other sessions may still be using.

## 概要

`git-worktree-cleanup` は `origin` を fetch したうえで各 worktree を分類し、作業が安全に完了しているもののみを削除する。複数の Claude セッションが同一リポジトリで worktree を並行使用していても、origin にないコミット・`.tmp/` や `.entire/` の中身・作業開始直後の worktree を確認なしで削除しないことを目的としている。ブランチ自体は削除しない。

## 使用方法

```bash
git-worktree-cleanup [--yes | --non-interactive] [--discard-tmp=<id>]... [--] [<worktree-path | branch>...]
git-worktree-cleanup --help
```

- **引数なし**: `~/worktrees/<repo>/` と `<repo>/.git/worktree/` 配下の worktree のみを走査する。それ以外の worktree は「outside managed worktree roots」と表示して残す。
- **target 指定あり**: worktree のパス（相対・絶対）またはブランチ名を指定する（配置規約外でも対象にできる）。解決できない target が 1 つでもある場合は何も削除せず終了コード 1 で終了する。
- 自身の worktree を片付ける場合は main worktree から `git-worktree-cleanup <branch>` を実行する（worktree 内から呼ぶと cwd が使用中と判定されて残る）。

## オプション

- `--yes`, `-y`: 確認対象のうち「コミットはすべて origin にあるが merged と判定できない」もののみ `yes` と回答する。
- `--non-interactive`, `-n`: 確認プロンプトを出さず、確認対象はすべて残す（`--discard-tmp=<id>` で許可したものを除く）。
- `--discard-tmp=<id>`: 指定した target のうち分類が `ASK_TMP` かつファイル一覧 ID が `<id>` と一致するものに `yes` と回答する（複数指定可）。target 未指定または ID が 12 桁の 16 進数でない場合は終了コード 1 とする（短縮形なし、オフラインでも動作）。
- `--help`, `-h`: ヘルプを表示する。

`--yes` と `--non-interactive` を両方指定した場合は後に書いたほうが有効になる。stdin が TTY でない場合（パイプ・`</dev/null`・エージェントの Bash 実行等）は `--non-interactive` と同一動作となり、確認プロンプトは TTY 時のみ表示する。`--discard-tmp=<id>` は TTY の有無にかかわらず有効である。

## 分類

各 worktree を上から順に評価し、最初に該当した段階で分類を確定する。判定用の `git` コマンドが失敗した場合は保守側（`KEEP` または `ASK_HUMAN`）へ倒す。

| 段  | 条件                                                                                                               | 分類                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | locked（`git worktree lock`）                                                                                      | KEEP                                                                                                                                        |
| 2   | 使用中（自プロセスの cwd が worktree 自身かその配下、または実行者の cwd）                                          | KEEP                                                                                                                                        |
| 3   | 未コミットの変更または untracked ファイルがある                                                                    | KEEP                                                                                                                                        |
| 4   | ブランチの `origin/<branch>` が存在し、それより先行している                                                        | KEEP                                                                                                                                        |
| 5a  | 使用中かどうかを検出できない                                                                                       | ASK_HUMAN                                                                                                                                   |
| 5b  | `.tmp/` または `.entire/` に ignored ファイルがある                                                                | ASK_TMP（merged、作業開始直後でない、tip がその worktree で作成された、一覧と ID を取得できた、のすべてを満たす場合）。それ以外は ASK_HUMAN |
| 6   | 作業開始直後（worktree の HEAD reflog が空・読み取り不可、または全エントリが現在 HEAD と同一コミット）             | ASK_HUMAN                                                                                                                                   |
| 7   | merged（tip が `origin/<main>` の祖先、rebase merge、squash merge のいずれか。下記の「context を外した比較」含む） | REMOVE                                                                                                                                      |
| 8   | origin のいずれの ref にも含まれないコミットがある                                                                 | ASK_HUMAN                                                                                                                                   |
| 9   | それ以外（コミットはすべて origin にあるが merged と判定できない。detached HEAD の未マージを含む）                 | ASK                                                                                                                                         |

- `<main>` は `origin/HEAD`、`origin/main`、`origin/master` の順に解決する。いずれも存在しない場合、`merged` は常に偽になる。
- detached HEAD では段 4 を評価しない。
- **context を外した比較**: rebase merge と squash merge はまず `git cherry`（変更行前後 3 行を含む patch-id）で判定する。一致しない場合、前後行を外した patch-id で `merge-base..tip` と `merge-base..origin/<main>` のコミットを再比較する。マージ前に main が隣接行を変更していたブランチはこちらで merged と判定され、出力は `(rebase, context ignored)` / `(squash, context ignored)` となる。
  - この比較は同一ファイルに同じ行を追加・削除するコミットを位置が異なっても同一視し、空白のみの差分も同一視する。ブランチの全コミットに main 側の対応が存在する場合のみ merged とする。誤判定してもブランチ自体は残るため、出力の `branch <名前> stays at <tip>` から `git worktree add <path> <branch>` で復元できる。
  - detached HEAD の worktree にはこの比較を適用しない（ブランチがないため誤判定するとコミットを指す ref が残らなくなる）。
- **段 5b の ignored 案内**: merged であっても `.tmp/sessions/` の spec / plan が `docs/` へ未移行の可能性があるため、`(merged: <方式>)` を添えて確認へ回す。`<方式>` は `ancestor` / `rebase` / `squash` および `rebase, context ignored` / `squash, context ignored` である。`status.showUntrackedFiles=no` 環境でも `.tmp/`・`.entire/` を検知する。
  - `ASK_TMP` では `.tmp/`・`.entire/` 内ファイルの先頭 20 件と総数、その他の ignored パス（`git status` の折りたたみ単位）、一覧 ID を理由の直後に表示する。一覧の各行は `| ` で始まり、空白を含むパスはシェルクォート形式で出力する。
  - ID は worktree パス・ブランチ名・tip コミット・2 つの一覧から算出する。`.tmp/`・`.entire/` 内のファイル増減で変化するが、ファイル内容の変更や折りたたまれた ignored（`node_modules/` 等）内の増減では変化しない。ID は一覧が不変であることを示すものであり承認証明ではない。桁数や算出方式が変わったバージョンでは旧出力の ID は使えない。
  - 片付け方法は 3 通り：TTY で `y` と回答する／出力された `--discard-tmp=<id> <target>` で再実行する／中身を移行してから再実行する。
  - **「tip がその worktree で作成された」の判定**: HEAD を現在 tip にした reflog エントリが `commit`（amend 含む）またはコミットを再生した `rebase`（`git pull --rebase` 含む）であること。tip が `git merge` によるマージコミットの場合はマージ直前の HEAD で同様に判定する。fast-forward・reset・checkout・cherry-pick・revert・`git pull` のマージで到達した tip、および reflog が読めない／期限切れ（既定 90 日）の場合は `ASK_HUMAN` となり、理由に `but its tip was not made in this worktree` が付く。
  - 背景：`origin/<main>` や他者ブランチへ fast-forward しただけの worktree や reset で main へ戻した worktree も merged 判定になり、そこにある `.tmp/` がコミット前 plan である可能性があるため（reflog からの推定でありコミット作成者自体は確認しない）。
- `.tmp/`・`.entire/` の 2 つは固定対象であり、`node_modules/` は再生成可能なため対象外である。
- 分類に使うのはこの 2 つのみだが、worktree を削除すると ignored ファイルはすべて消去されるため、`ASK_TMP` の出力には他の ignored パスも併記する。

## 処分

| 分類      | 対話（TTY あり） | `--non-interactive` / TTY なし | `--yes` | `--yes` かつ offline | `--discard-tmp=<id>` を 1 つ以上指定した実行                                                         |
| --------- | ---------------- | ------------------------------ | ------- | -------------------- | ---------------------------------------------------------------------------------------------------- |
| KEEP      | 残す             | 残す                           | 残す    | 残す                 | 残す                                                                                                 |
| REMOVE    | 削除             | 削除                           | 削除    | 削除                 | 削除                                                                                                 |
| ASK       | 確認             | 残す                           | 削除    | 残す                 | 他のオプションに従う                                                                                 |
| ASK_TMP   | 確認             | 残す                           | 残す    | 残す                 | ID 一致時のみ削除（offline でも可）。不一致の ASK_TMP はその実行ではすべて残す（対話でも質問しない） |
| ASK_HUMAN | 確認             | 残す                           | 残す    | 残す                 | 他のオプションに従う                                                                                 |

- `git fetch --prune origin` が失敗したか origin が存在しない場合（offline）、`--yes` は `--non-interactive` と同一挙動になる。`REMOVE` は古い `origin/<main>` に含まれるものが新しい `origin/<main>` にも含まれるため offline でも削除する。
- 削除直前に同一 worktree を再分類し、分類または tip が初回と変化していれば「state changed since the check」として残す（確認待ち中に別セッションが使い始めたケースを検知）。
- `ASK_TMP` は再分類時に ID も比較し、確認待ち中に `.tmp/`・`.entire/` のファイルが増減していれば残す。
- `git worktree remove` は `--force` なしで実行する。削除直前に非 ignored ファイルが増えた場合は `git` が拒否し、理由を表示して次へ進む（ignored ファイルの増加は `git` が拒否しない）。

## 終了コード

| 状況                                                                                                               | 走査（target なし） | target 指定 |
| ------------------------------------------------------------------------------------------------------------------ | ------------------- | ----------- |
| 対象をすべて処理し、残存なし                                                                                       | 0                   | 0           |
| KEEP / ASK / ASK_TMP / ASK_HUMAN で残存、`git` が削除を拒否、または offline で ASK を残存                          | 0                   | 2           |
| 未知オプション、`--discard-tmp` の target 不足、ID 形式不正、解決不能な target（削除済み含む）、main worktree 指定 | 1                   | 1           |

走査で残すのは正常結果のため 0 を返す。target 指定で削除済み target を 1 とするのはブランチ名のタイプミスと区別できないためである（出力で `git worktree list` の確認を促す）。

agent-vm のマシン内で VM ローカル `node_modules` の解除失敗・lock 取得失敗・ヘルパー拒否のいずれかにより残存した場合も終了コード 2 となる。

## 使用例

```bash
# 自分のブランチの worktree のみを片付ける（main worktree から実行）
git-worktree-cleanup my-branch

# 引数なし：~/worktrees/<repo>/ と .git/worktree/ 配下を走査し merged を削除
git-worktree-cleanup --non-interactive

# 確認対象のうち --yes で許可できるもののみ自動削除
git-worktree-cleanup --yes

# 中身確認後に .tmp/ ごと削除（ID は残存時の出力に記載）
git-worktree-cleanup --discard-tmp=3f2a9c1b7d04 my-branch
```

### 実行例

```text
$ git-worktree-cleanup --non-interactive
🔍 Checking git worktrees...

📁 Checking worktree: /home/you/worktrees/repo/feature-a
✓ merged into master (squash)
✓ Removing worktree: /home/you/worktrees/repo/feature-a

📁 Checking worktree: /home/you/worktrees/repo/feature-b
✗ uncommitted changes - skipping

📁 Checking worktree: /home/you/worktrees/repo/feature-c
⚠️  2 commits not on origin
Delete anyway? (y/N) n [non-interactive] - skipping

🧹 Pruning worktree list...

Removed 1, kept 2, outside managed worktree roots 0.
```

## 注意事項

- `origin` という名前のリモートを前提とする（`git-worktree-create` と同一）。
- 作業開始直後かの判定に worktree の HEAD reflog を用いるため、マージ済みリモートブランチを `git-worktree-create` で checkout した直後の worktree や reflog 期限（既定 90 日）経過後の worktree は確認扱いとなる（対話で `y` と回答すれば削除可能）。
- 使用中判定は Linux では `/proc/*/cwd`、それ以外では `lsof` を用いてプロセスの cwd を参照する。使用中の場合は同一ユーザーの PID とコマンド名を最大 3 件表示し、残りの件数も示す（他ユーザーのプロセスは閲覧可能な場合でも PID とコマンド名を表示しない）。main worktree で起動したセッションが絶対パスで別 worktree を操作している場合やアクセス不能なプロセスは検知できないため、段 5・6・8 が主な防御となる。
- merged 判定のため worktree 1 つにつき最大 1 つの dangling commit オブジェクトを生成する（ref は動かさず `git gc` で回収される）。context を外した比較はオブジェクトを生成しない。
- 削除成功後、`git worktree prune` を自動実行する。
- `permission-auto-approve` が静的に allow するのは、`--yes`・`--non-interactive`・`--help`（短縮形含む）、`2>&1` 等のリダイレクト、英数字と `_ . / @ + -` のみからなる target 引数の呼び出しである。`--discard-tmp=<id>`・`--`・クォート付き target を含む呼び出しは次層へ渡され、次層が allow すれば人間確認なしで実行される（人間への確認は `~/.claude/rules/developer-experience.md` の手順によるもので機構保証ではない）。
- `git worktree remove --force` や `rm -rf` を直接実行した場合は本ツールの判定を通らない。
- Git 2.36 以降が必要である（`git worktree list --porcelain -z` を使用）。
- agent-vm のマシン内（`/etc/agent-vm` と `agent-vm-node-modules` が存在）では、管理対象配置先の worktree を `agent-vm-node-modules remove <wt> -- git -C <main> worktree remove -- <wt>` で削除する。VM ローカルの `node_modules` を外してから削除し、失敗時は張り直す（`docs/decisions/0022-agent-vm-node-modules.md` 参照）。解除失敗・lock 取得失敗・ヘルパー拒否時は理由を表示して worktree を残す。削除成功後にヘルパーが出した警告（保存先削除失敗等）は黄色で表示する。ホスト側の挙動は変わらない。

## Claude Code の worktree hook の確認手順

hook（`WorktreeCreate` / `WorktreeRemove` / `SubagentStop`）は `~/worktrees/<repo>/worktree-<name>` に worktree を作成し、変更がなければ片付ける（ADR-0033）。Claude Code 更新後や片付けが空振りしているように見える場合は、使い捨てリポジトリで検証する。hook は `claude --settings <一時ファイル>` で追加し、`~/.claude/settings.json` は変更しない。

1. `claude --settings <tmp> --worktree probe -p 'pwd'` を実行し、`~/worktrees/<repo>/worktree-probe` が返ることを確認する（stdout の契約）。
2. 何も変更しない Agent を `isolation: "worktree"` で 1 回呼ぶ指示を `claude --settings <tmp> -p` に渡し、終了後に worktree もブランチも残らないことを確認する（`SubagentStop` の `agent_id` と名前の対応）。
3. 手順 2 で残る場合は、`SubagentStop` の入力（`agent_id`、`cwd`）と `WorktreeCreate` の `name` を記録する hook を追加し、対応関係が変わっていないか調査する。

### 手動で片付ける場合

- hook 登録解除後に残った `~/worktrees/<repo>/worktree-*` と `.git/worktree/worktree-*`: `git worktree list` で特定し、`git worktree remove <path>` と `git branch -D worktree-<name>` で削除する。
- hook 導入前の `<repo>/.claude/worktrees/*`: hook なしで作成されたものは `locked` が付いているため、`git worktree remove -f -f <path>` と `git branch -D worktree-<name>` で削除する。
- `branch-exists` で作成が失敗する場合: 前回作成が強制終了して残骸が残っていることがある。`git branch --list worktree-<name>` と `git log worktree-<name>` で中身がないことを確認してから `git branch -D worktree-<name>` を実行する。
- prunable な登録が残る場合: `git worktree prune` を実行する（リポジトリ全体が対象になるため、外付けドライブ上の worktree がマウント済みであることを確認してから実行すること）。

## 関連コマンド

- `git-worktree-create`: 新しい worktree を作成する
- `git worktree list`: 既存の worktree を一覧表示する
- `git worktree prune`: worktree リストをクリーンアップする

## 実装

- スクリプト配置先: `~/.local/bin/git-worktree-cleanup`
- ソースコード: `home/dot_local/bin/executable_git-worktree-cleanup`
- テスト: `tests/git-worktree-cleanup/run.sh`
