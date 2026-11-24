# 負荷の高いときに落ちるテストを別の部類に分ける

全体のテストを流したときだけ落ち、単独で流すと通るテストがある。
これらを unit から外し、`test:load-sensitive` のような新しい部類か heavy へ移す。
部類の名前は決めていない。利用者は名前にこだわらないと言っている。

## やること

1. 移すかを決める基準を決める。案は次の 2 つを両方満たすことである。
   - 子プロセスの起動か実時間の待ちを使い、code-quality.md の時間予算（プロセスを起動する unit テストは 1 秒まで）を負荷の高いときに超えうる
   - 全体のテストの中で落ち、単独で流すと通った記録がある
2. 新しい部類を作るか、heavy へ移すかを決める。どちらにしても、pre-commit と Stop hook は unit だけを流し、移したテストは pre-push か CI で流す。
3. 下の候補を移し、pre-commit と Stop hook の所要時間と失敗の回数が減るかを確かめる。

## 移す候補

全体のテストで落ち、単独では通ったもの:

- `tests/tailnet-ssh-register-key.test.mjs`「register-key keeps the lock until a writing edit finishes after SIGTERM」
  - 落ちたときの出力は `timed out waiting for .../edit.marker (exit null)` で、load average は 7.9 だった
  - 同じファイルの SIGINT のケースも同じ形で落ちた
- `tests/ai-usage-history.test.mjs`「independent writer processes cannot lose observations」
- `home/dot_claude/hooks/tests/unit/system-notification-launch.test.ts`「a notify-send that hangs is abandoned after the cap」
- `tests/gh-auth-unlock-org.test.ts`「access with 7h41m left is not refreshed and is handed over」
  - CI で 1 回落ちた。偽の org agent からトークンを 500ms 以内に受け取れなかった
  - 再実行では通った。同じ describe は concurrency 8 で動く
- `tests/gh-auth-agent.test.ts`「idle clients (nothing sent, or a line that never ends) are dropped after about a second」
  - 2026-11-06、pre-commit の全体のテストで `dropped after 3327 ms` と出て落ちた。上限は 2500ms で、load average は 12〜14 だった
  - 同じ umask 002 のまま単独で流すと通った
- delegation-offload の、1000ms 以内に終わることを確かめるテスト
- gh-auth-pty-unlock の、2 回目のプロンプトを確かめるテスト
  - この 2 つは、reviewer を並列で動かしている最中に落ちた。load average は 34〜288 だった
- `tests/gh-auth-agent-client.test.ts`「no-answer: a shorter timeout is honoured」
- `tests/gh-auth-pty-unlock.test.ts`「no prompt times out and leaves no child or grandchild」
  - 2026-11-07、`bun run test` の 3 回のうち 1 回目と 2 回目に 1 件ずつ落ちた。load average は 14.5 だった
  - 2 ファイルを単独で流すと 24 件すべて通った
- `tests/prompt-auth-status.test.mjs`「'<line>' refreshes after execution」のどれか（263 行目の `assert.equal(result.status, 0)`）
  - 2026-11-24、`bun run test` の 1 回目に、終了コード 13 で落ちた。どの shell と行の組で落ちたかは、出力を残していないため分からない
  - 直後の 2 回目の `bun run test` と、ファイルの単独実行では全件通った

## 関係する計画

次の 2 つも、負荷の高いときに落ちるテストを個別に挙げている。部類を作ったら、そこに挙がったテストも同じ基準で移すかを決め、移したものは各ファイルから消す。

- `docs/plans/timing-sensitive-tests-under-load.md`
- `docs/plans/flaky-hook-tests.md`
