# 全体実行でだけ落ちる hook のテスト

`bun run test` を全体実行したときのみ、次の 2 件が不定期に失敗していた（単独実行では毎回成功する）。いずれも並列実行時の負荷により本番のタイムアウト上限を超過したという見立てで対策を入れたが、見立ての妥当性および再発防止は未検証である。

## 対策を入れたもの

- `tests/unit/agent-learnings-worker.test.ts` の「completes with opsApplied 0 when the only op was dropped」: `initStore` が `ok: false` を返していた。`runGit` は git 呼び出しを 1 回ごとに 5 秒で kill するため、このテストのみ 60 秒版（`tests/support/patient-git.ts`）へ切り替えた。失敗時は `initStore` の reason を出力する。

## このファイルを消す条件

<!-- due: 2026-11-03 -->

次のいずれかを満たした時点でこのファイルを削除する。

- 再発時に出力された理由が見立てどおりであり、修正方法を見直した。
- 2026-11-02 まで、2 件とも一度も失敗しなかった。

## 同じ理由で落ちうるもの

次の 7 ファイルは 5 秒版の `runGit` をプロセス内で使用しており、上記 worker テストと同じ理由で失敗しうる。git を起動するため heavy（`tests/heavy/`、直列実行）へ移動した。失敗した記録はない。

- `agent-learnings-cli.test.ts`
- `agent-learnings-health.test.ts`
- `agent-learnings-inbox.test.ts`
- `agent-learnings-queue.test.ts`
- `agent-learnings-repo-key.test.ts`
- `agent-learnings-session-context.test.ts`
- `agent-learnings-store.test.ts`

監視条件: heavy 実行で上記 worker テストと同じ形（`initStore` が `ok: false` を返す）で失敗した場合は、`patientRunGit` に切り替える。`bun run test` から除外したため、発生箇所は CI と `bun run test:heavy` になる。

`complexity-delta.test.ts` も git を起動するため heavy へ移動した。「未対策で落ちたもの」の項目を参照すること。

## 未対策で落ちたもの

- `tests/unit/complexity-delta.test.ts` の「uses the injected git timeout to find the repository root」: Stop hook の全体実行で 1 回失敗した（10.3 秒、`t.state()` の state ファイルが存在せず ENOENT）。state ファイルは baseline 記録時に書き込まれるため、`resolveRoot` が成功する前に prompt が終了したと推測される。このテストは git の上限を `PATIENT_TIMEOUT_MS` に設定し、rev-parse を 3 秒遅延させている。どの上限に達したかは未検証である。単独で 3 回実行すると 3 回とも成功した。
- `tests/unit/agent-learnings-cli.test.ts`: 全体実行で 2 回、異なるテストが失敗した。1 回目は 443 行目で `exitCode` が 3（期待値 0）、2 回目は Stop hook 実行時に「applies a pending inbox request on the next add without waiting on its own lock」の 216 行目で同じく 3（6.5 秒）となった。exit 3 の原因は未確認である。いずれも同一セッション内で `chezmoi apply` と `agent-learnings add` を実行した直後だった。単独で 3 回実行すると 3 回とも 25 件すべて成功した。上記一覧のとおり、`patientRunGit` へ切り替えるかを判断する候補である。
- `usage-line-statusline.test.mjs` の「statusline.ts alone」: 2026-10-29 に全体実行で 2 回失敗した（所要時間は 1012 ms と 1024 ms）。2 回目は Stop hook 実行時で、別 subagent が同じ worktree でテストを実行していた。`spawnSync("bun", …)` に `timeout: 1000` が設定されており、bun が 1 秒以内に終了せず ETIMEDOUT になった。単独実行では 11 件すべて成功した。タイムアウト上限を延ばすか、heavy へ移動するかを判断する候補である。
  - 2026-10-30 に、本体 checkout の Stop hook 全体実行で 3 回目の失敗が発生した（1022 ms、ETIMEDOUT）。当時 codex が 4 本並列動作しており、load average は 11.6 だった。単独で 3 回実行すると 3 回とも 11 件成功した。
- `dotfiles-feedback-process.test.ts`（heavy）の send テスト: 2026-10-29 に `bun run test:heavy` で 1 回失敗した。3 回の send の中央値が 614 ms（614、508、966）となり、`median <= 500` の assert に失敗した。単独で 3 回実行した際の中央値は 183 ms、158 ms、165 ms で、3 回とも 9 件成功した。heavy 実行中に他テストの負荷で子プロセス起動が遅延したのか、pipe クローズが遅延したのかは未確認である。
- `tests/ai-usage-opencode-credential.test.mjs` の「throws the fixed message when another connection holds an exclusive lock」: 2026-10-30 に Stop hook の全体実行で 1 回失敗し、`Date.now() - started < 1500` の assert に落ちた。当時 load は 19 で、codex を 5 並列で実行していた。対象コードの `busy_timeout` は 200 ms のため、想定所要時間は約 200 ms である。単独で 3 回実行すると 3 回とも 15 件成功した。修正は見送ると判断した。見立ては次のとおりである。
  - メインループ: 最悪の場合は偽の失敗で Stop hook または CI が停止する。発生するのは高負荷時のみであり、通常の利用で 50 回に 1 回程度と見積もった（観察 4 回中 1 回で、その 1 回が異常な高負荷だったため）。
  - subagent（haiku）: 最悪の場合でも、再実行で通る偽の失敗にとどまる。発生条件は 200 ms の待機が 1.3 秒以上延びるほどの CPU 不足であり、頻度は 1% 未満と見積もった。
  - 3 条件の判定（両者一致、いずれも非該当）: 戻せない・気づけないは非該当（失敗として表に出る）。深刻度は非該当（再実行までの一時停止にとどまる）。頻度は非該当（load 19 は通常状態ではない）。
  - 修正する場合は、上限を緩和するか、計時 assert を廃止して例外内容のみを検証する。
- `tests/unit/system-notification-launch.test.ts` の「a notify-send that hangs is abandoned after the cap」: Stop hook の全体実行で 2 回失敗した。子プロセスが 5288 ms と 5585 ms かかり、`elapsedMs < 5000` の assert に落ちた。打ち切り上限（`SYSTEM_NOTIFICATION_LAUNCH_TIMEOUT_MS`）は 2000 ms で、偽の notify-send は 6 秒スリープする。上限で打ち切る前に 5 秒を超えたのか、打ち切り後の終了が遅延したのかは未確認である。子プロセス起動のみでは約 80 ms だったため、起動遅延だけでは説明できない。単独で 3 回実行すると 3 回とも 6 件成功し、全体実行と並行して単独で 4 回実行しても 4 回とも成功した。次に調査する際は、fixture（`send-system-notification-child.ts`）に呼び出し所要時間をファイルへ書き出させ、呼び出し内外のどちらで時間を要したかを切り分ける。
  - 2026-11-09 に、全体実行を 5 回連続で行ったうちの 1 回で 3 回目の失敗が発生した（5702 ms）。
  - 2026-11-09 に、差分が `docs/plans/` の文書のみの branch で Stop hook 全体実行時に 4 回目の失敗が発生した（5784 ms）。直後に `node --test` で単独 3 回実行したところ、2 回目に同じテストが失敗した。上記「単独では通る」とは異なり、単独実行でも失敗する場合がある。
- `tests/gh-auth-unlock-org.test.ts` の「a refused connection (nothing was sent) removes the marker and exits 12」: 2026-11-09 に全体実行で 1 回失敗した。終了コードが期待の 12 ではなく 0 となり、org agent にトークンを渡した行が出力された（refresh が成功していた）。この fixture は偽の GitHub サーバーをポート 0 で開いて即座に閉じ、そのポートを「接続拒否先」として利用する。同じ describe は `concurrency: 8` で動作するため、閉じたポートを並行する別テストのサーバーが再利用し、refresh がそこへ届いて成功したと推測される（ポート再利用自体は未確認）。単独で 6 回実行すると 6 回とも成功した。修正する場合は、接続を受けて即座に切断するサーバーへ切り替えるか、refused テストのみ並列実行から除外する。
- `tests/tailnet-ssh-register-key.test.mjs` の「register-key serializes simultaneous CLI processes」: 2026-11-09 に、差分が systemd unit ファイル 1 つのみの branch で Stop hook 全体実行時に 1 回失敗した。`waitForFile` が `op.marker` の待機に失敗したが、経過時間は 22 ms で待機上限の 2500 ms に達しておらず、子プロセスも終了していなかった（exit null）。待機ループが上限前に抜けた理由は未確認である。単独で 5 回実行すると 5 回とも成功した。全体実行での同じ失敗（`timed out waiting for …/op.marker`）は、同日に別の作業でも 1 回発生している。
- `tests/ope-op-select.test.mjs` の 2 件が、2026-11-12 に macOS の全体実行で失敗した（差分は delegation の CLI と Mod のみの branch）。
  - 「automatic choice (OPE_OP unset or empty)」: 11,759 ms かかった。
  - 「a hanging op.exe --version is cut off by the limit and op is used」: 2,121 ms かかった。
  - 全体実行時の負荷は load 15〜20 だった。単独で 3 回実行すると 3 回とも 59 件成功した。タイムアウト超過か別要因かは未確認である。
