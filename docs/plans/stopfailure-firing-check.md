# "The response stopped arriving" で StopFailure が発火するかの確認

## 今の形（2026-10-22 に観察）

- `CLAUDE_STREAM_IDLE_TIMEOUT_MS=600000` を settings の env に設定した。watchdog が無通信の stream を切断するまでの時間を延長するためである。
- StopFailure hook（`speak-notification.ts StopFailure`）がデスクトップ通知「エラー: <repo>」を出し、あわせて `~/.claude/logs/events.jsonl` に `event:"StopFailure"`, `message:"error=<error> details=<error_details>"` を 1 行記録する。
- Claude Code 2.1.307 で、`API Error: The response stopped arriving. The response above may be incomplete.`（`streamCutCause: "watchdog"`, `truncatedAfterOutput: true`）の終了時に StopFailure が発火するかは未確認である。stall を意図的に発生させる手段がなく、binary はバイトコードのため発火条件を読み取れなかった。

## やること

次にこのエラーが発生したら、該当セッションで次のコマンドを実行する。

```
grep '"StopFailure"' ~/.claude/logs/events.jsonl | tail
```

- 該当 `session_id` の行がある場合: 発火している。`message` の `error` の値をこのファイルに記録したうえで、ファイルを削除する。600s で切断されていた場合は、`CLAUDE_STREAM_IDLE_TIMEOUT_MS` の値を見直す。
- 該当行がない場合: StopFailure は発火していない。代替手段を検討する（transcript の `isApiErrorMessage` を監視するなど）。
