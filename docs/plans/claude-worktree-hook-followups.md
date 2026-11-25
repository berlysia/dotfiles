# Claude Code worktree hook: 展開で残った件

## R6: remote-control の worktree が session を終えても片付かない（未達）

- hook を配布した後、`claude-rc@<name>` は起動時に settings を読み込むため、最初の session は `.claude/worktrees/` に作成される（R3: 起動時に読み込む。再起動で解消する）。
- 再起動後にスマホから作成した session の worktree は `.git/worktree/worktree-bridge-cse_…`（起点は origin/master）に作成される。
- session をアプリ側で削除して終了すると、子プロセスは終了するが `WorktreeRemove` は呼ばれず、worktree とブランチが残る（変更なし・commit なし）。サーバーを再起動しても呼ばれない。
- 比較: hook なしの既定動作（M2）では、session が接続されたままサーバーを再起動するとクリーンアップされる。対話 session（`claude --worktree` を `/exit`）は hook 経由でクリーンアップされる（T7a-5）。
- 未検証事項: session が接続されたままサーバーを停止した際に `WorktreeRemove` が呼ばれるか。
- 当面の対処: 残存した `worktree-bridge-*` は `git-worktree-cleanup` で削除する。2026-11-18 以降、`WorktreeRemove` は作業のある worktree を丸ごと残す仕様（ADR-0033 の Amendment）になったため、残存する worktree にはこの件の分に加えて作業ありの分も含まれる。
- 2026-11-18 より前に hook が作成し、worktree を失ったまま残存した `worktree-bridge-*` ブランチには所有マーカーがない。同じ session を再開すると `branch-exists` で停止し、stderr に `git config branch.<name>.claudeWorktree true`（採用コマンド）が出力される。中身を確認したうえで実行する。
- 次のアクション: session が接続されたままサーバーを停止するケースを検証する。`WorktreeRemove` が呼ばれない場合は、remote-control の session 終了時に worktree をクリーンアップする別の手段（例: SessionEnd hook で自身の bridge worktree を K4 の判定で削除する）を spec の変更として検討する。

## R2: workflow agent の worktree が片付かない（未達）

- 再現手順: 使い捨て repo で `claude --settings <tmp> -p` 内から Workflow を 1 回実行する（agent 1 つ、`isolation: "worktree"`）。
- worktree は `<repo>/.git/worktree/worktree-wf_<run id>-<n>`（ブランチ `worktree-wf_<run id>-<n>`）に作成される。WorktreeCreate の name が `agent-<id>` ではなく `wf_<run id>-<n>` 形式になる。
- SubagentStop が探索するブランチ名は `worktree-agent-<agent_id>` の完全一致であるため、この形式はクリーンアップ対象にならず、worktree とブランチが残る。
- `SubagentStart` は workflow agent にも届き、`additionalContext` も渡される（2.1.314 で 1 回観察）。
- `-p` の session は workflow の完了を待たずに終了する。workflow agent に SubagentStop が届くか、届く場合に `agent_id` と `wf_…` の name がどう対応するかは未検証である。
- 次のアクション: 対話 session で workflow を最後まで実行し、SubagentStop（または別イベント）の入力を記録する hook を追加して name との対応を調査する。対応関係が確認できれば、K6 で探索するブランチ名に `worktree-wf_*` を追加する（spec の変更として扱う）。それまでは `git worktree remove <path>` と `git branch -D worktree-wf_…` で手動削除する。

## `git-worktree-cleanup` の helper が無いときの削除（未対応）

- VM 内に `agent-vm-node-modules` が存在しない場合、`git-worktree-cleanup` は mount を確認せずに git で削除する（`home/dot_local/bin/executable_git-worktree-cleanup` の `nm_helper`）。一方、hook は mountinfo で確認する（ADR-0033 の Amendments）。
- 次のアクション: 同等の判定を cleanup にも導入するかを、実害が発生した時点で判断する。

## VM で入れ子のパッケージが attach されていないときの install の案内（見送り）

- 観察: `attach` はパッケージごとに mount するため、部分的に失敗しうる。`[deps]` の案内は root の `node_modules` のみを検査するため、root が mount 済みで入れ子が未 attach でも install を推奨してしまう。
- 最悪の場合: 入れ子の `node_modules` が host と共有されたまま VM 向けパッケージで上書きされ、host 側で `tsc` などが動作しなくなる。
- 発生条件: VM の monorepo で root の attach が成功し、入れ子の attach が失敗した状態で、root が空のまま agent が案内に従う。
- 見積もり: 実装者は 500 回に 1 回未満、別の subagent は約 1000 回に 1 回未満と見積もった。いずれも attach の失敗率は実測していない。
- 判断（両者一致）:
  - 戻せない・気づけない: 非該当（host 側で再 install すれば復旧でき、host で `tsc` などが失敗するため気づける）。
  - 深刻度が高い: 非該当（データ損失も秘密情報の漏えいもない）。
  - 頻繁に起きる: 非該当（部分的な失敗と root の mount 済みが同時に発生する必要がある）。
- 次のアクション: 実害が発生した時点で再判断する。
