# Research: Claude Code scratchpad の定期 GC

未着手である。Claude Code のセッション scratchpad（macOS は `/private/tmp/claude-<uid>/<project>/<session-id>/`、Linux は `/tmp/claude-<uid>/<project>/<session-id>/`）を定期 GC する仕組みをこの dotfiles に追加するかは、ユーザーの判断待ちである。導入しないと決定した場合はこのファイルを削除する。

動機: scratchpad は 1 セッションで GB 単位まで肥大化し（macOS で合計 8.8GB、最大 1 セッション 5.9GB、ディスク空き容量 122MB まで減少した実測がある。清掃後のため再現できていない）、macOS は `/private/tmp` を再起動時にしか清掃しない。調査は macOS 1 台で実施し、計測はすべて読み取りのみで行った。

## 決めたこと

- **閾値**: サイズに応じた 2 段階とする。100MB 以上は 24 時間無更新で削除し、それ未満は 7 日無更新で削除する。いずれも終了判定（登録簿に生存 pid なし、参照プロセスなし）を満たすもののみを対象とする。
- **スコープ**: scratchpad のみを対象とする。actrun の worktree（`$TMPDIR/actrun/workspace/` に残存）と pnpm dlx キャッシュは今回対象外とし、spec に「提供しない体験」として記録して別タスクへ分離する。
- **対象 OS**: macOS と Linux の両方とする。plist と systemd timer を用意する。先行して Linux 実機で `/tmp` の清掃設定（tmpfs か、systemd-tmpfiles の `tmp.conf` の有無と期間）を確認する調査が必要である。
- **進め方**: アプリが作成する worktree のセッションではなく、本体 checkout のセッションで Document Workflow を進める。worktree セッションでは workflow dir（本体 checkout 側）への書き込みが worktree 隔離の hook に拒否されるためである。

未決定事項（spec で推奨案を提示して承認を得る）: 起動方式（launchd / systemd の定期実行を推奨）、ログの保存先と形式、孤児プロセスが残るセッションの通知方法。

## 設計に効く事実

1. 「7 日超」の日数のみの閾値では、実測の事象（最古 3 日、最大 5.9GB）を 1 件も削除できない。
2. apply 時のみの起動では、apply を実行しない期間は清掃されない。既存の GC（`run_after_gc.sh.tmpl`）はさらに 7 日ゲートを持ち、削除対象ルートが `.tmp/sessions/` に固定され、深さも 1 に限定されている。
3. 階層構造は一様ではない。セッション単位は 2 階層目の UUID ディレクトリであり、内部に `scratchpad/` と `tasks/`（バックグラウンドタスクの出力）を持つ。1 階層目にはプロジェクト名以外のディレクトリや `cache-break-state-<session-id>.json` のようなファイルが混在する。3 階層目までに symlink はない。UUID ディレクトリの過半は空である。
4. 終了判定は単一の信号では不足する。以下のそれぞれに、他の信号でしか捕捉できない事例が 1 件以上存在する。
   - ディレクトリ mtime は配下の更新を反映しない（配下が 0 時間前でもディレクトリは 24 時間前のまま）。既存 GC の `find -maxdepth 1 -mtime` は使えない
   - 配下の最新ファイル mtime のみでも不足する（scratchpad を触らず会話のみ継続するセッションがある）
   - transcript（`~/.claude/projects/<project>/<session-id>.jsonl`）の mtime は会話の継続を示すが、transcript が存在しないセッションもある
   - `~/.claude/sessions/<pid>.json` が実行中セッションの登録簿となっている（キーは `pid`、`sessionId`、`cwd`、`kind`、`status`、`updatedAt` など）。ただし Claude Code の内部形式であり文書化された契約ではないため、バージョン変更で変わりうる
   - パスを参照するプロセス。`claude` 本体のプロセス引数には session id が現れないため、引数から実行中セッションを特定できない。孤児プロセスは引数と cwd の両方に現れる。`cat` と `tee` は引数にパスを持たないため、cwd（`lsof -d cwd`）も確認しないと検出漏れが発生する
5. 孤児プロセスが残存するセッションは、プロセス参照を見る限り永久に GC されない。ユーザーが kill する必要があるため、気づける出力が必要である。
6. hook は GC スクリプト内部の削除を検査しない。`lib/command-parsing.ts` が拒否するのは Bash tool に渡されたコマンド文字列の `rm` のみであり、スクリプトを起動するコマンドは拒否されず、launchd 経由の起動は hook を通らない。したがって GC スクリプト自身が削除対象を厳密に限定する必要がある。
7. 実行中の Claude Code の環境変数には `CLAUDE_CODE_SESSION_ID` が設定されている。一時ディレクトリの場所を上書きする環境変数は設定されていなかった。

## 置き場所とテストの慣習

- スケジューラが参照するジョブ本体は `home/dot_claude/scripts/executable_*.sh`（`~/.claude/scripts/`）、ユーザーが実行する CLI は `home/dot_local/bin/executable_*`（`~/.local/bin/`）に配置する。
- shell のテストは `tests/<name>/run.sh` 形式とする（`tests/git-worktree-cleanup/run.sh` が前例。CI は ubuntu と macOS の両方で実行し、macOS は `/bin/bash` 3.2 である）。`scripts/lint-shell.sh` が `*.sh.tmpl` を 3 通りに展開して shellcheck にかける。`scripts/smoke-chezmoi-scripts.sh` は `tests/smoke/<script-name>/<scenario>/setup.sh` を持つ `.chezmoiscripts` を隔離した HOME で実行する。

## 未確認

- Linux における `/tmp` の清掃設定（上記の「決めたこと」の調査項目）。scratchpad のパス自体は `/tmp/claude-<uid>/` で確認済みである。
- `~/.claude/sessions/*.json` がクラッシュしたセッションのファイルをいつ削除するか。終了済み pid の登録が残る場合の挙動は未確認である。
