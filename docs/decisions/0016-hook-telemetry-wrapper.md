# ADR-0016: フックの実行時間を、settings.json 生成時に差し込む計時ラッパーで記録する

## Status

accepted (2026-09-28)

## Context

どのフックがツール呼び出しをどれだけ遅くしているかを、体感ではなく数値で追跡したい。既存の計測手段はいずれもこの問いに答えられなかった（`git show 52dc6fd447:docs/plans/hook-telemetry/research.md`）。

- トランスクリプト JSONL の `hook_success` は `command` と `durationMs` を持つが、stdout / stderr が空でないフックしか記録しない。実測では、Bash 1 回あたり PreToolUse に 7 本以上マッチしているのに記録は 3 本であり、PostToolUse は全滅していた。これを集計すると標本が偏る
- OTEL の `claude_code.hook` span の `duration_ms` は、イベントにマッチした全フックの合計値であり、フック単位の内訳がない。beta の環境変数が必要で、対話 CLI では org の allowlisting も必要である
- 各 TS フックの中で計測すると、bun の起動時間（最速のフックでも 25〜40ms）と、`echo` / `jq` で書いたインライン shell フックを計測できない

加えて、同じイベントにマッチしたフックは並列に実行される。そのため 1 回の発火で待機する時間は、各フックの時間の和ではなく最大値になる。

## Decision

設計の全文は `git show 52dc6fd447:docs/plans/hook-telemetry/plan.md`（K0〜K9）にある。ここには骨子を記す。

### 1. 計測点はプロセス境界の外に置き、settings.json 生成時に機械的に包む（K1）

`run_onchange_update-settings-json.sh.tmpl` の jq が、全 `type: "command"` の hook を `sh ~/.claude/hooks/hook-timer.sh <Event> <async 0|1> '<元の command>'` に書き換える。`.settings.hooks.json.tmpl` は変更しない。これにより、新しく追加したフックも計測から漏れない。`hook-target-drift.test.ts` の全文走査と `session.ts` の `command.includes("document-workflow-guard.ts")` による配線監査もそのまま通る。

### 2. ラッパーはフックの判定に一切影響させない（K2〜K4）

- stdin / stdout / stderr は一時ディレクトリのファイル経由で渡し、バイト単位で素通しする。子プロセスの exit code もそのまま返す
- 元の command が `|| exit 2` で終わるガードは、ラップ後の外側にも `|| exit 2` を付ける。ラッパー自体の起動に失敗してもブロック側に倒すためである（fail-closed を維持する）
- 記録は子プロセスの終了後に、`( … ) </dev/null >/dev/null 2>&1 &` で切り離して行う。jq がない、ログを書き込めない、途中で kill された場合は記録を破棄する。いずれの経路でも、フック入力の生データを置いた一時ディレクトリは削除する
- フック入力から記録するのは `session_id` / `tool_name` / `tool_use_id` の 3 つだけで、`tool_input` 等は記録しない。ログは mode 600 で作成する

### 3. kill されたフックも記録する（K9）

ラッパーは TERM / INT / HUP を trap する。受け取ったシグナルを子プロセスに転送して最大 1 秒待ち、それでも終わらなければ子プロセスを SIGKILL する。そのうえで `terminated` を付けて記録する。これがないと、完走できないほど遅いフックほど記録から消えてしまう。

1 秒で打ち切るのは、子プロセスが TERM を無視した場合に備えるためである。無視された場合、Claude Code が SIGKILL に切り替えたときに終了するのはラッパーだけで、子プロセスは孤児として残る。

### 4. 集計は並列実行を前提にする（K7）

`hook-timing` CLI は 2 つのテーブルを出力する。

- フック別: count / p50 / p95 / max / total / stderr の最大バイト数
- イベント別のブロック時間: 同期フックの duration の最大値。最大値を最も多く占めたフックも併記する

発火のまとまりは `tool_use_id` で決定する。`tool_use_id` がないイベントは、同じセッション・同じイベントの中で先頭から 1000ms 以内のものを 1 回の発火とみなす。

## Consequences

- 1 回のフック実行に約 4.4ms が上乗せされる（20 回の実測）。同じイベントのフックは並列に実行されるため、ツール呼び出し 1 回あたりの増分もこの程度に収まる
- 次の 2 つは計測対象外として受け入れる（K0）。README の Hook telemetry 節に明記した
  - プラグインの `hooks/hooks.json`: `claude plugin` CLI が管理するキャッシュにあり、書き換えても更新で消える
  - project の `.claude/settings.json`: 唯一のフックが `CLAUDE_CODE_REMOTE` のときだけ動作する。その環境には `hook-timer.sh` が配備されないため、ラップすると壊れる
- 次の場合は記録が残らない: SIGKILL で直接終了されたとき、`sh -c` の中から起動された孫プロセスが残るとき
- ログ `~/.claude/logs/hook-timing.jsonl` は 10MB を超えたら `.1` に 1 世代だけ退避する。`centralized-logging` のローテーションは TS 側の仕組みであり、shell ラッパーからは利用できない
- macOS の `date` は `%N` を解釈しないため、その場合は perl で時刻を取得する。この分岐は偽の `date` を使ったテストでしか検証していない（macOS 実機では未検証）

## 却下した代替案

- **tmpl の各行を手で書き換える**（K1）: 30 行近い重複が生じるうえ、ラップし忘れた新しいフックが計測から静かに欠落する
- **プロセスグループ単位の kill（`set -m`）**（K9）: dash は tty がないと job control を有効にできず、wait が 5 秒ブロックした。zsh はオプションの変更自体を拒否した

## References

- `git show 52dc6fd447:docs/plans/hook-telemetry/plan.md` / `research.md`
- https://code.claude.com/docs/en/hooks.md（並列実行、timeout、`async`）
- https://code.claude.com/docs/en/monitoring-usage.md（OTEL `claude_code.hook` span）
