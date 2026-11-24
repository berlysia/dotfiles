# 高負荷時だけ時間切れになるテスト

load average が 10 を超えるマシンで `npm test` を全件実行すると、次のテストが時間切れで落ちる。同じファイルを単体で実行すると通る。

- `hook-timer.test.ts`: 記録が 3,000 ms 以内に出ない
- `agent-learnings-queue.test.ts`: `initStore` が失敗する（`completeJob removes the job everywhere`）。同じ症状は `flaky-hook-tests.md` の `agent-learnings-worker.test.ts` にもある
- `agent-learnings-cli.test.ts`: `add and remove refuse a read-only file with exit 1`
- worktree の `C12: creating the same name twice reuses the worktree`
- worktree の `C26: four different names in parallel all succeed, 20 times`（高負荷では worktree のテストファイルだけを実行しても長くかかって落ちる）
- `complexity-delta` の `stays silent on a second stop with the same findings and logs once`
- `tests/tailnet-ssh.test.mjs`: `applySettings` から呼ぶ `ssh-keygen -y` が `spawnSync ... ETIMEDOUT`
- `system-notification-launch.test.ts`: `a notify-send that hangs is abandoned after the cap` で、子プロセスが 5,000 ms 以内に終わらない（`child took 5143ms`、load average 13.84 のとき）。単体で 3 回、全件で 1 回流すと通った
- `tests/shell-updates-signals.test.mjs`: `concurrent workers reclaim a dead lock only once` と `worker signals and lock hand-off` が、fixture の `calls` ファイルが無い（ENOENT）で落ちた。2026-11-24、裏で Codex を 4 本動かしていた最中の pre-commit で起きた。単体で 3 回流すと 3 回とも通った
- gh-auth の時間を測るテスト: `a silent org agent gets guidance after 0.5 s`（546 ms）と `all three agents open: no output, quickly`（112 ms）が、2026-11-24 の同じ負荷の下の pre-commit で落ち、再実行で通った
- `tests/delegation-cli.test.mjs`: `a FIFO definition exits 1 silently without hanging` が 1,007 ms で落ちた。2026-11-24 の全件実行で起き、単体で 3 回流すと 3 回とも通った
- `tests/ai-usage-muse.test.mjs`: `replies are validated: schema, size, dates, and far-off reset times` が 6,455 ms で落ちた。2026-11-24 の pre-commit で起き、単体で 2 回流すと 2 回とも通った
- `tests/usage-line-statusline.test.mjs`: `spawnSync bun` が `timeout: 1000` を超えて ETIMEDOUT になった。落ちたテストは `statusline.ts alone (hooks missing) prints nothing and exits 0` である。2026-10-30、裏で Codex を動かしていた最中の全件実行で起きた。単体で 3 回流すと 11 件とも通った

completion-gate はこの失敗で停止を止める。

やること:

- 固定の待ち時間（3,000 ms など）を、負荷に耐える形（期限の延長、条件の待ち方）に直すか、並列度を下げる。
