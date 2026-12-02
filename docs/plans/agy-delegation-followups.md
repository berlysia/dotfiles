# agy 委譲の残件

ADR-0106 の作業で確認できなかった項目と、別の作業に回した項目を記録する。

## agy 1.5.22 の書き込み境界の再確認

casm は書き込みの前に CLI の版を照合しなくなった。そのため、`agy` が更新されても書き込みモードが動く。
書き込み境界を実機で確かめたのは `agy 1.5.21` である。1.5.22 では書き込みモードで `smoke.txt` を作れることだけを確かめた。
次の点は 1.5.22 では確かめていない。

- `bwrap` の中から、ホストの `~/.ssh`・`history.jsonl`・`conversation_summaries.db`・`settings.json`・`hooks.json` が見えないこと
- worktree の外へ書き込むと OS が拒否すること
- `--read-only` で `write_file` と `command` が拒否され、ファイルが作られないこと

確かめる手順は casm の README の「権限と制約」にある Antigravity の項目と同じである。

## rc-sync のテストが Antigravity の daemon 配下で失敗する

`tests/rc-sync.test.mjs` のテスト「restart targets and queues own cgroup last」を対象とする。
このテストは、`agy restart` の呼び出しで `RC_SYNC_CGROUP_FILE` を渡していない。
そのため、`antigravity-cli-daemon.service` の cgroup の中から `bun run test` を実行すると、`--no-block` が付いて失敗する。
テストの `fixture()` の既定の環境へ空の `RC_SYNC_CGROUP_FILE` を入れ、実行元の cgroup で結果が変わらないようにする。
