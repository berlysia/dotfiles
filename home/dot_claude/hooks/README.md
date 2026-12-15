# Claude Code Hook Scripts

このディレクトリには、Claude Code 用の TypeScript フックスクリプト実装を配置している。

## 実行環境と構成

- **Runtime / Language**: Bun / TypeScript（`cc-hooks-ts` で型安全に定義）
- **依存関係**: `~/.claude/package.json`（`~/.claude/` で `bun install`）
- **設定**: `~/.claude/settings.json` の `hooks`（chezmoi が `.settings.hooks.json.tmpl` から統合生成）
- **実行パス**: `~/.claude/hooks/implementations/`
- **テスト**: 構成と実行方法は `tests/README_TESTING.md` を参照する

## 主要な Hook の役割分担

### fail-closed ガード（`pretool-guards.ts`）

`run-guard.sh` 経由の 1 つの bun プロセスで fail-closed ガードを順に実行する。対象は `document-workflow-guard` と `deny-node-modules` である。`auto_approval` 無効時は `home-destruction-guard` も含める。matcher は `lib/guarded-tools.ts` の `GUARDED_TOOLS` と同期する。各 guard は `lib/pretool-guards.ts` の `GUARDS` が持つ元のツールでのみ動く。例外、スキーマ不一致、不正入力はすべて exit 2 でブロックする。`document-workflow-guard.ts` は書き込み gate を強制する。`CronCreate` と `ScheduleWakeup` の承認形式プロンプトも拒否する（`isApprovalShapedPrompt`）。

### fail-open 助言（`pretool-advisory.ts`）

fail-open の PreToolUse hook 7 本を 1 つの bun プロセスで順に実行する。

- 対象: `repeat-failure`、`skill-requires-gate`、`skill-guide-gate`、`block-tsx`
- 対象（続き）: `block-mise-direct-exec`、`learnings-trigger`、`agent-board-inject`

出力は並列フックと同じ規則で合成する（`permissionDecision` は `deny > ask > allow`、`additionalContext` と `systemMessage` は連結）。各 matcher は `lib/pretool-advisory.ts` の `SUB_HOOKS` に置き、settings へ全ツール対象（timeout 10 秒）で 1 回登録する。個別失敗や予算超過（既定 4 秒、`skill-requires-gate` は 2 秒）は捨てて続行し、blocking error のみ exit 2 で止める。内訳の所要時間は `$CLAUDE_LOGS_DIR/pretool-advisory.jsonl` へ追記する。

### 自動承認と hold

- **`auto-approve.ts`（PreToolUse）**: allow と deny で入力の解釈を分ける。allow は `lib/safe-command-list.ts` の `scanSafeList` が全文を単純コマンドへ分割できた場合のみ判定する。`$(…)`、heredoc、サブシェル、代入前置、引数を実行する先頭語を含む場合は分割せず本体ルールと PermissionRequest 層へ委ねる。
- **deny / ask と除外**: `lib/deny-input.ts` の `prepareDenyInput` が返す上位集合断片で評価する。`cat` や `tee` のデータ用 heredoc 本文は `lib/heredoc-data.ts` で空にしてから判定する。単一の read-only 単純コマンドは引数の綴りによる危険判定から除外する（`lib/read-only-command.ts`）。
- **`permission-auto-approve.ts`（Layer 2a）**: PermissionRequest の静的ルール層である。Layer 2b（`permission-llm-evaluator.ts`）と並列実行される。`scanSafeList` で分割した各単純コマンドが `SAFE_BASH_PATTERNS` か `cd <1 語>` と一致する場合だけ allow を返す。`git` のグローバルオプションは `-C <dir>` のみ許可する（`safe.bareRepository=explicit` に依存）。allow しない理由は決定ログの `source` へ記録する（`scan-demoted`、`scan-null`、`scan-mismatch`、`scan-error`）。
- **hold（`lib/auto-approval-hold.ts`）**: allow を返す直前に `assessAutoApprovalHold` を通す。対象は PreToolUse、Layer 2a、Layer 2b の 3 層である。本体の protected paths（`.git`、`.claude`、dot パス、`bunfig.toml` 等）をフックの allow で緩和しない。hold 時は pass（`held: <理由>`）へ落として確認へ委ねる（実体確認済み linked worktree 内部のみ例外）。Bash の字句判定はベストエフォートであり、書き込みを止める真の境界は OS サンドボックスである。任意コマンドやスクリプトを引数で実行する先頭語の allow ルールは追加しない。

### その他の主な Hook

- **`delivery-policy-recorder.ts`**: `~/.local/bin/delivery-policy ask` の 2 問の回答を台帳へ記録する。記録先は `~/.claude/state/delivery-policy/ledger.jsonl` である。PostToolUse（`AskUserQuestion`）で動き、台帳への直接書き込みは `document-workflow-guard.ts` が拒否する。
- **`block-mise-direct-exec.ts` / `agy-mise-guard.ts`**: `~/.local/share/mise/(shims|installs)/` の直接実行を止める。`~/.safe-chain/shims` より前に `mise` を置く `PATH=` 代入も止める。5 分以内の同一コマンド再実行は 1 回だけ退避許可する（OS サンドボックスの代替ではない）。
- **`repeat-failure.ts`**: 同一対象で 2 回連続の失敗または未実行が続いた場合、3 回目の PreToolUse で方針見直しを促す文脈を注入する。呼び出し自体はブロックしない。状態は `~/.claude/state/repeat-failure/` へ追記管理する。
- **`commit-sign-failure-ask.ts`**: コミットを生成する git 操作や `chezmoi update` の署名失敗を検知する。AskUserQuestion での確認を促し、Stop を 1 回だけ差し戻す。

## 新しい Hook の追加と注意点

### 追加手順

1. `implementations/` に TypeScript ファイルを作成し、`cc-hooks-ts` の `defineHook` で実装する
2. `.settings.hooks.json.tmpl` へ設定を追加する（fail-open の PreToolUse なら `pretool-advisory.ts` への組み込みを検討する）
3. テストを `tests/unit/`（または `tests/README_TESTING.md` の規則に沿った置き場）に追加する

### 実装時の注意点

- **`messageForUser` の破棄**: `SessionStart` と `UserPromptSubmit` では `additionalClaudeContext` のみ参照される。ユーザーへ表示したい場合は `context.json({ event, output: { systemMessage } })` を使う。`systemMessage` は UI 表示のみ、`hookSpecificOutput.additionalContext` はモデル入力へ入る。
- **`UserPromptSubmit` は subagent の完了通知でも発火する**: ユーザー発言だけでなく subagent の結果がメインループへ届くたびにも実行される。状態マーカーの削除契機は、hook 自身が見届けられるイベント（`AskUserQuestion` の出力や Stop の差し戻し等）に置く。
- **コマンド失敗と `PostToolUseFailure`**: `git commit ...; git log` のように繋ぐと最後の終了コードで `is_error: false` となる。結果は `PostToolUse` へ届くため、失敗検知 hook は `PostToolUse` でも出力文言を確認する。

## Hook telemetry

`~/.claude/settings.json` の全 command hook は、`settings.json` 生成時に自動で `hook-timer.sh` へラップされる。1 実行ごとの wall-clock 所要時間は `$CLAUDE_LOGS_DIR/hook-timing.jsonl` へ追記される。既定の出力先は `~/.claude/logs/hook-timing.jsonl` である。Cursor CLI の stdin は `lib/normalize-hook-input.ts` で Claude 形式へ正規化する（Claude 本体の入力は無改変）。

記録する識別子は `session_id`、`tool_name`、`tool_use_id`、`source`、`prompt_id` の 5 つである。`source` と `prompt_id` は 64 文字で切り詰め、プロンプトや入出力本文は記録しない。`source` の語彙はイベントごとに異なるため、`event` と組で解釈する。

以下の 2 つは計測対象外である。

- **プラグインの `hooks/hooks.json`**: `claude plugin` CLI が管理するためラップできない。遅延確認にはトランスクリプト JSONL の `hook_success` を使う。ただし stdout と stderr が空のフックは記録されないため、記録が無いことは高速を意味しない。
- **プロジェクトの `.claude/settings.json`**: `CLAUDE_CODE_REMOTE`（Web 環境）向けであり `hook-timer.sh` が配備されないためラップしない。

集計には `~/.local/bin/hook-timing` を使う。

```bash
hook-timing                       # 直近 24 時間
hook-timing --since 3d            # 直近 3 日
hook-timing --session <id前方一致> # 特定セッションのみ
hook-timing --json                # {byHook, blocking} を JSON 出力
```

出力は次の 2 表で構成される。

- **フック別**: label ごとの count、p50、p95、max、合計 ms、および stderr 最大バイト数。
- **イベント別のブロック時間**: 並列実行される sync フックの最大値の分布（p50、p95、max）と `topBottleneck`。`async: true` のフックは対象外である。

## デバッグ

```bash
# 個別 hook の実行確認
echo '{"tool_name": "Bash", "tool_input": {"command": "ls"}}' | bun implementations/auto-approve.ts

# 型チェック（tsconfig.json 検出時はファイル直接指定不可のため引数なしで実行）
bunx tsc --noEmit
```
