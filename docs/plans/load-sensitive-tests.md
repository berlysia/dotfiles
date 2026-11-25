# 負荷の高いときに落ちるテストを別の部類に分ける

全体テストを実行したときのみ失敗し、単独実行では通過するテストがある。
これらを unit から除外し、`test:load-sensitive` のような新しい区分または heavy へ移行する。
区分名は未定であり、ユーザーは名前にこだわらないと明言している。

## やること

1. 移行基準を決定する。案は次の 2 条件を両方満たすことである。
   - 子プロセスの起動または実時間の待機を伴い、高負荷時に code-quality.md の時間予算（プロセスを起動する unit テストは 1 秒まで）を超過しうる
   - 全体テストで失敗し、単独実行で通過した記録がある
2. 新しい区分を作成するか、heavy へ移行するかを決定する。いずれの場合も pre-commit と Stop hook は unit のみを実行し、移行したテストは pre-push または CI で実行する。
3. 下記の候補を移行し、pre-commit と Stop hook の所要時間および失敗回数が減少するか確認する。

## 移す候補

全体テストで失敗し、単独実行で通過したもの:

- `tests/tailnet-ssh-register-key.test.mjs`「register-key keeps the lock until a writing edit finishes after SIGTERM」
  - 失敗時の出力は `timed out waiting for .../edit.marker (exit null)` であり、load average は 7.9 だった
  - 同一ファイルの SIGINT ケースも同じ形で失敗した
- `tests/ai-usage-history.test.mjs`「independent writer processes cannot lose observations」
- `home/dot_claude/hooks/tests/unit/system-notification-launch.test.ts`「a notify-send that hangs is abandoned after the cap」
- `tests/gh-auth-unlock-org.test.ts`「access with 7h41m left is not refreshed and is handed over」
  - CI で 1 回失敗した。モックの org agent からトークンを 500ms 以内に受け取れなかった
  - 再実行では通過した。同一 describe は concurrency 8 で動作する
- `tests/gh-auth-agent.test.ts`「idle clients (nothing sent, or a line that never ends) are dropped after about a second」
  - 2026-11-06、pre-commit の全体テストで `dropped after 3327 ms` を出力して失敗した。上限は 2500ms で、load average は 12〜14 だった
  - 同じ umask 002 のまま単独実行すると通過した
- delegation-offload の、1000ms 以内に完了することを検証するテスト
- gh-auth-pty-unlock の、2 回目のプロンプトを検証するテスト
  - この 2 件は reviewer を並列実行している最中に失敗した。load average は 34〜288 だった
- `tests/gh-auth-agent-client.test.ts`「no-answer: a shorter timeout is honoured」
- `tests/gh-auth-pty-unlock.test.ts`「no prompt times out and leaves no child or grandchild」
  - 2026-11-07、`bun run test` を 3 回実行したうち 1 回目と 2 回目で 1 件ずつ失敗した。load average は 14.5 だった
  - 2 ファイルを単独実行すると 24 件すべて通過した
- `tests/prompt-auth-status.test.mjs`「'<line>' refreshes after execution」のいずれか（263 行目の `assert.equal(result.status, 0)`）
  - 2026-11-24、`bun run test` の 1 回目で終了コード 13 により失敗した。どの shell と行の組み合わせで失敗したかは、出力を保存していないため不明である
  - 直後の 2 回目の `bun run test` とファイル単独実行では全件通過した

## 関係する計画

次の 2 件でも高負荷時に失敗するテストを個別に挙げている。区分を作成したら、記載されたテストも同じ基準で移行可否を判断し、移行した項目は各ファイルから削除する。

- `docs/plans/timing-sensitive-tests-under-load.md`
- `docs/plans/flaky-hook-tests.md`
