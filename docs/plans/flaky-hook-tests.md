# 全体実行でだけ落ちる hook のテスト

`bun run test` を全体で流したときだけ、次の 2 件がたまに落ちていた。単独で流すと毎回通る。どちらも、並列実行の負荷で本番の時間の上限を超えたという見立てで対策を入れてある。見立ても、落ちなくなったことも確かめていない。

## 対策を入れたもの

- `tests/unit/agent-learnings-worker.test.ts` の「completes with opsApplied 0 when the only op was dropped」: `initStore` が `ok: false` を返していた。`runGit` は git の呼び出しを 1 回ごとに 5 秒で kill する。このテストだけ 60 秒版（`tests/support/patient-git.ts`）に替えた。落ちたときは `initStore` の reason を表示する

## このファイルを消す条件

<!-- due: 2026-11-03 -->

次のどちらかを満たしたら消す。

- 再発したときに表示された理由が見立てどおりで、直し方を見直した
- 2026-11-02 まで、2 件とも落ちなかった

## 同じ理由で落ちうるもの

次の 7 ファイルは、5 秒版の `runGit` をプロセス内で使っていて、上の worker のテストと同じ理由で落ちうる。git を起動するので、heavy（`tests/heavy/`、直列で実行する）へ移した。落ちた記録はない。

- `agent-learnings-cli.test.ts`
- `agent-learnings-health.test.ts`
- `agent-learnings-inbox.test.ts`
- `agent-learnings-queue.test.ts`
- `agent-learnings-repo-key.test.ts`
- `agent-learnings-session-context.test.ts`
- `agent-learnings-store.test.ts`

見張る条件: heavy で、上の worker のテストと同じ形（`initStore` が `ok: false` を返す）で落ちたら、`patientRunGit` に替える。`bun run test` から外れたので、落ちるのは CI と `bun run test:heavy` になる。

`complexity-delta.test.ts` も git を起動するので heavy へ移した。「未対策で落ちたもの」の項目を参照。

## 未対策で落ちたもの

- `tests/unit/complexity-delta.test.ts` の「uses the injected git timeout to find the repository root」: Stop hook の全体実行で 1 回落ちた（10.3 秒、`t.state()` の state ファイルが無く ENOENT）。state ファイルは baseline を記録したときに書かれるので、`resolveRoot` が成功する前に prompt が終わったと読める。このテストは git の上限を `PATIENT_TIMEOUT_MS` にしてあり、rev-parse は 3 秒遅らせてある。どの上限に達したかは確かめていない。単独で 3 回流すと 3 回とも通った
- `tests/unit/agent-learnings-cli.test.ts`: 全体実行で 2 回、別のテストで落ちた。1 回目は 443 行目で `exitCode` が 3（期待 0）。2 回目は Stop hook の実行で、「applies a pending inbox request on the next add without waiting on its own lock」の 216 行目で同じく 3（6.5 秒）。exit 3 が何の失敗かは確かめていない。どちらも同じセッションで `chezmoi apply` と `agent-learnings add` を実行した後だった。単独で 3 回流すと 3 回とも 25 件通った。上の一覧のとおり、`patientRunGit` に替えるかを決める候補
- `usage-line-statusline.test.mjs` の「statusline.ts alone」のテスト: 2026-10-29 に全体実行で 2 回落ちた。かかった時間は 1012 ms と 1024 ms である。2 回目は Stop hook の実行で、別の subagent が同じ worktree でテストを流していた。`spawnSync("bun", …)` に `timeout: 1000` を付けてあり、bun が 1 秒で終わらず ETIMEDOUT になった。単独で流すと 11 件が成功した。上限を延ばすか、heavy へ移すかを決める候補
  - 2026-10-30 に、本体の checkout の Stop hook の全体実行で 3 回目が落ちた（1022 ms、ETIMEDOUT）。そのとき codex が 4 本並んで動いていて、load average は 11.6 だった。単独で 3 回流すと 3 回とも 11 件が通った。
- `dotfiles-feedback-process.test.ts`（heavy）の send のテスト: 2026-10-29 に `bun run test:heavy` で 1 回落ちた。3 回の send の中央値が 614 ms（614、508、966）で、`median <= 500` の assert に失敗した。単独で 3 回流すと、中央値は 183 ms、158 ms、165 ms で、3 回とも 9 件が成功した。heavy の実行中に、ほかのテストの負荷で子プロセスの起動が遅れたのか、pipe を閉じるまでが遅れたのかは確かめていない
- `tests/ai-usage-opencode-credential.test.mjs` の「throws the fixed message when another connection holds an exclusive lock」: 2026-10-30 に Stop hook の全体実行で 1 回落ちた。`Date.now() - started < 1500` の assert に失敗した。このとき load は 19 で、codex を 5 並列で走らせていた。対象のコードは `busy_timeout` が 200 ms なので、想定の所要は約 200 ms である。単独で 3 回流すと 3 回とも 15 件が成功した。見送ると判断した。見立ては次のとおり。
  - メインループ: 最悪の場合は偽の失敗で Stop hook か CI が止まる。起きるのは高負荷のときだけで、通常の使い方で 50 回に 1 回程度と見積もった（観察した 4 回のうち 1 回で、その 1 回が異常な高負荷だったため）。
  - subagent（haiku）: 最悪の場合も、再実行で通る偽の失敗にとどまる。起きる条件は 200 ms の待ちが 1.3 秒以上伸びるほどの CPU の不足で、頻度は 1% 未満と見積もった。
  - 3 条件の判定は両者とも同じで、3 つとも該当しない。戻せない・気づけない: 該当しない（失敗として表に出る）。深刻度: 該当しない（再実行までの一時的な停止）。頻度: 該当しない（load 19 は通常の状態ではない）。
  - 直すなら、上限を広げるか、計時の assert をやめて例外の内容だけを確かめる。
- `tests/unit/system-notification-launch.test.ts` の「a notify-send that hangs is abandoned after the cap」: 2 回落ちた。どちらも Stop hook の全体実行のときである。子プロセスが 5288 ms と 5585 ms かかり、`elapsedMs < 5000` の assert に失敗した。打ち切りの上限（`SYSTEM_NOTIFICATION_LAUNCH_TIMEOUT_MS`）は 2000 ms で、偽の notify-send は 6 秒眠る。上限で打ち切る前に 5 秒を超えたのか、打ち切った後の終了が遅れたのかは確かめていない。子プロセスの起動だけなら約 80 ms だったので、起動の遅れだけでは説明できない。単独で 3 回流すと 3 回とも 6 件通った。全体の実行と並行して単独で 4 回流しても、4 回とも通った。次に調べるなら、fixture（`send-system-notification-child.ts`）に、呼び出しにかかった時間をファイルへ書かせる。落ちたときに、呼び出しの中と外のどちらで時間がかかったかを分けられる
  - 2026-11-09 に、全体の実行を 5 回続けたうちの 1 回で 3 回目が落ちた（5702 ms）。
  - 2026-11-09 に、差分が `docs/plans/` の文書だけの branch で、Stop hook の全体実行で 4 回目が落ちた（5784 ms）。直後に `node --test` で単独で 3 回流すと、2 回目に同じテストが落ちた。上の「単独では通る」と違い、単独でも落ちることがある
- `tests/gh-auth-unlock-org.test.ts` の「a refused connection (nothing was sent) removes the marker and exits 12」: 2026-11-09 に全体の実行で 1 回落ちた。終了コードは期待の 12 と違って 0 で、出力は org agent にトークンを渡した行だった。つまり、refresh が成功していた。この fixture は、偽の GitHub のサーバーをポート 0 で開いてすぐ閉じ、そのポートを「つながらない先」として使う。同じ describe は `concurrency: 8` で動く。閉じたポートを並行する別のテストのサーバーが取ると、refresh がそこに届いて成功する、と読める。ポートが取られたことは確かめていない。単独で 6 回流すと 6 回とも通った。直すなら、接続を受けてすぐ切るサーバーに替えるか、refused のテストだけ並列から外す
- `tests/tailnet-ssh-register-key.test.mjs` の「register-key serializes simultaneous CLI processes」: 2026-11-09 に、差分が systemd の unit ファイル 1 つだけの branch で、Stop hook の全体実行で 1 回落ちた。`waitForFile` が `op.marker` を待って失敗したが、かかった時間は 22 ms で、待ちの上限の 2500 ms に届いていない。子プロセスは終わっていなかった（exit null）。待ちのループが上限より前に抜けた理由は確かめていない。単独で 5 回流すと 5 回とも通った。全体実行での同じ失敗（`timed out waiting for …/op.marker`）は、同じ日に別の作業でも 1 回出ている
- `tests/ope-op-select.test.mjs` の 2 件が、2026-11-12 に macOS の全体実行で落ちた。差分は delegation の CLI と Mod だけの branch だった。
  - 「automatic choice (OPE_OP unset or empty)」: 11,759 ms かかった
  - 「a hanging op.exe --version is cut off by the limit and op is used」: 2,121 ms かかった
  - 全体実行の負荷は load 15〜20 だった。単独で 3 回流すと、3 回とも 59 件通った。時間の上限を超えたのか、別の理由かは確かめていない
- `tests/ai-usage-muse.test.mjs` の「a lock older than 3 timeouts plus 30 seconds is taken over」: 2026-11-15 に、commit の hook の全体実行で 1 回落ちた（`torifune send timeout`、4224 ms）。差分は Document Workflow の CLI と hook だけの branch だった。このときの load average は 17 だった。直後に単独で 3 回流すと、3 回とも 54 件通った。やり直した全体実行でも通った。
