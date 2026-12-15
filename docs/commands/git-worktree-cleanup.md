# git-worktree-cleanup

`origin` を fetch したうえで各 worktree を分類し、作業が安全に終わった worktree のみを削除するコマンドである。ブランチ自体は削除しない。Git 2.36 以降と `origin` リモートを前提とする。

## 使用方法

```bash
git-worktree-cleanup [--yes | --non-interactive] [--discard-tmp=<id>]... [--] [<worktree-path | branch>...]
git-worktree-cleanup --help
```

- **引数なし**: `~/worktrees/<repo>/` と `<repo>/.git/worktree/` 配下の登録済み worktree のみを走査する。それ以外は残す。
- **target 指定あり**: パスまたはブランチ名で対象を指定する（配置規約外も可）。解決できない target が 1 つでもあると何も削除せず終了コード 1 で終わる。自身の worktree を片付けるときは main worktree から実行する。

### オプション

- `--yes`, `-y`: `ASK`（全コミットが origin にあるが merged 未判定）のみ `yes` と回答する。
- `--non-interactive`, `-n`: 確認プロンプトを出さず確認対象をすべて残す（`--discard-tmp` で許可した対象を除く）。stdin が TTY でない場合の既定動作である。
- `--discard-tmp=<id>`: 指定 target のうち `ASK_TMP` かつ一覧 ID（12 桁 hex）が一致するものに `yes` と回答する。複数指定でき、target 必須かつ TTY 不問・offline でも動く。
- `--help`, `-h`: ヘルプを表示する。

`--yes` と `--non-interactive` を両方指定した場合は後に書いたほうが有効になる。

## 分類と処分

上から順に評価し、最初に当てはまった条件で分類する。判定用の `git` コマンドが失敗した場合は保守側（`KEEP` または `ASK_HUMAN`）へ倒す。

| 順  | 条件                                                | 分類      |
| --- | --------------------------------------------------- | --------- |
| 1   | `git worktree lock` 済み                            | KEEP      |
| 2   | 自ユーザーのプロセス cwd が配下にある               | KEEP      |
| 3   | 未コミット変更または untracked ファイルがある       | KEEP      |
| 4   | `origin/<branch>` より先行（detached HEAD 除外）    | KEEP      |
| 5a  | 使用中かを検出できない                              | ASK_HUMAN |
| 5b  | `.tmp/` または `.entire/` に ignored がある         | ASK_TMP   |
| 6   | 作業開始直後（reflog が空・読取不可・同一 HEAD）    | ASK_HUMAN |
| 7   | `origin/<main>` へ merged（ancestor/rebase/squash） | REMOVE    |
| 8   | origin のどの ref にもないコミットがある            | ASK_HUMAN |
| 9   | 全コミットが origin にあるが merged 未判定          | ASK       |

- `<main>` は `origin/HEAD` → `origin/main` → `origin/master` の順に解決する。rebase / squash は隣接行変更で一致しない場合、前後行を外した再比較も行う（detached HEAD 除外）。
- `.tmp/` や `.entire/` の判定で `ASK_TMP` になるのは、merged かつ作業開始直後でなく、tip をその worktree で作成し、一覧と ID を取得できた場合のみである。それ以外は `ASK_HUMAN` となる。`ASK_TMP` では対象ファイル一覧と 12 桁の ID を表示する。

| 分類      | TTY 対話 | TTY なし | `--yes` | `--yes`（offline） | `--discard-tmp` 一致時 |
| --------- | -------- | -------- | ------- | ------------------ | ---------------------- |
| KEEP      | 残す     | 残す     | 残す    | 残す               | 残す                   |
| REMOVE    | 削除     | 削除     | 削除    | 削除               | 削除                   |
| ASK       | 確認     | 残す     | 削除    | 残す               | 他オプションに従う     |
| ASK_TMP   | 確認     | 残す     | 残す    | 残す               | 削除（不一致は残す）   |
| ASK_HUMAN | 確認     | 残す     | 残す    | 残す               | 他オプションに従う     |

## 安全策と終了コード

- **offline 時**: `origin` の fetch に失敗すると、`--yes` は `--non-interactive` と同じ扱いになる（`REMOVE` のみ削除）。
- **削除直前の再検証**: 削除前に再分類し、分類・tip・`ASK_TMP` の ID が変わっていれば残す。`git worktree remove` は `--force` なしで実行し、削除成功後に `git worktree prune` を走らせる。
- **使用中検知の限界**: 自ユーザーのプロセス cwd のみを見るため、別 worktree を絶対パスで操作中のセッションや他ユーザーのプロセスは検知できない。
- **agent-vm 連携**: VM 内では管理対象 worktree を `agent-vm-node-modules remove` 経由で削除する。解除失敗時は worktree を残す（`docs/decisions/0022-agent-vm-node-modules.md`）。
- **終了コード**: `0` は完了（引数なし走査で残存があっても 0）、`1` は引数・ID 形式・解決不能 target・main worktree 指定の誤りである。target 指定時に 1 件以上残存または削除失敗すると `2` を返す。

## 使用例

```bash
git-worktree-cleanup my-branch                           # main worktree から自ブランチのみ削除
git-worktree-cleanup --non-interactive                   # 管理配下を走査し merged のみ削除
git-worktree-cleanup --yes                               # ASK も自動削除
git-worktree-cleanup --discard-tmp=3f2a9c1b7d04 my-branch # 中身確認後に .tmp/ ごと削除
```

## 関連コマンドと実装

- 関連コマンド: [git-worktree-create](./git-worktree-create.md)、`git worktree list`、`git worktree prune`
- 配置先: `~/.local/bin/git-worktree-cleanup`
- ソースコード: `home/dot_local/bin/executable_git-worktree-cleanup`
- テスト: `tests/git-worktree-cleanup/run.sh`
