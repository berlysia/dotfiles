# 高負荷時だけ時間切れになるテスト

load average が 10 を超えるマシンで `npm test` を全件実行すると、以下のテストがタイムアウトで失敗する。同一ファイルを単体で実行すると成功する。

- `hook-timer.test.ts`: 記録が 3,000 ms 以内に出力されない
- `agent-learnings-queue.test.ts`: `initStore` が失敗する（`completeJob removes the job everywhere`）。同じ症状は `flaky-hook-tests.md` の `agent-learnings-worker.test.ts` にもある
- `agent-learnings-cli.test.ts`: `add and remove refuse a read-only file with exit 1`
- worktree の `C12: creating the same name twice reuses the worktree`
- worktree の `C26: four different names in parallel all succeed, 20 times`（高負荷では worktree のテストファイル単体で実行しても時間がかかり失敗する）
- `complexity-delta` の `stays silent on a second stop with the same findings and logs once`
- `tests/tailnet-ssh.test.mjs`: `applySettings` から呼ぶ `ssh-keygen -y` が `spawnSync ... ETIMEDOUT` になる
- `system-notification-launch.test.ts`: `a notify-send that hangs is abandoned after the cap` で子プロセスが 5,000 ms 以内に終了しない（`child took 5143ms`、load average 13.84 時点）。単体で 3 回、全件で 1 回実行すると成功した
- `tests/shell-updates-signals.test.mjs`: `concurrent workers reclaim a dead lock only once` と `worker signals and lock hand-off` が fixture の `calls` ファイル不在（ENOENT）で失敗した。2026-11-24、裏で Codex を 4 本実行していた最中の pre-commit で発生した。単体で 3 回実行すると 3 回とも成功した
- gh-auth の時間計測テスト: `a silent org agent gets guidance after 0.5 s`（546 ms）と `all three agents open: no output, quickly`（112 ms）が、2026-11-24 の同じ負荷下の pre-commit で失敗し、再実行で成功した
- `tests/delegation-cli.test.mjs`: `a FIFO definition exits 1 silently without hanging` が 1,007 ms で失敗した。2026-11-24 の全件実行で発生し、単体で 3 回実行すると 3 回とも成功した
- `tests/ai-usage-muse.test.mjs`: `replies are validated: schema, size, dates, and far-off reset times` が 6,455 ms で失敗した。2026-11-24 の pre-commit で発生し、単体で 2 回実行すると 2 回とも成功した
- `tests/usage-line-statusline.test.mjs`: `spawnSync bun` が `timeout: 1000` を超えて ETIMEDOUT になった。失敗したのは `statusline.ts alone (hooks missing) prints nothing and exits 0` である。2026-10-30、裏で Codex を実行していた最中の全件実行で発生した。単体で 3 回実行すると 11 件とも成功した

completion-gate はこの失敗によって停止をブロックする。

対応方針:

- 固定の待機時間（3,000 ms 等）を負荷に耐える形（期限の延長や条件待機）に修正するか、並列度を下げる。
