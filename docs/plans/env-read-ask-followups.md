# `.env` の Read を ask にした変更の残件

`.env` 系ファイルの Read は、設定の ask ルールで人間に確認する。
自動承認の hook は、`lib/auto-approval-hold.ts` の hold によりこの Read を通過させない。
決定内容と却下した案は、commit `fix(claude): ask before reading .env files instead of denying` の本文に記載している。
計測結果は [ADR-0027](../decisions/0027-permission-path-pattern-semantics.md) の「確認した事実」に記載している。

## 測り直す時

次のいずれかに該当した後に、下の手順を再実施する。

- Claude Code を更新した後。hook の allow と ask ルールの関係は公式ドキュメントに記載がなく、実測に依存しているためである。
- `home/.chezmoidata/claude_hooks.yaml` の `claude_hooks.auto_approval` を `true` に戻した後。

### 手順

scratchpad に、ダミーの 1 行（`PROBE_KEY=dummy-not-a-secret`）を記述した `.env` と `.env.example` を配置する。本物の `.env` は使用しない。

1. `claude -p --model haiku` で `.env` と `.env.example` をそれぞれ Read させる。`.env` は「haven't granted it yet」を含む拒否となり、`.env.example` は中身が返る。
2. 自動承認の hook を登録した状態で、同じ 2 回を実行する。`auto_approval` が `false` の間は、`--settings` で `auto-approve.ts`（PreToolUse）と `permission-auto-approve.ts`・`permission-llm-evaluator.ts`（PermissionRequest）をその実行のみ登録する。`.env` は拒否となり、`~/.claude/logs/decisions.jsonl` に `held: Read of a file an ask rule names` が記録され、Read の allow は記録されない。`.env.example` は中身が返り、Read の allow が記録される。
3. 同じ hook の状態で対話セッションを起動し、`.env` を Read させる。確認プロンプトが表示され、拒否を選択すると読み込まれない。

1〜3 のいずれかが期待と異なる場合は、`.settings.permissions.json` の `Read(//**/.env*)` の 10 行を `ask` から `deny` へ戻して `chezmoi apply` を実行し、hold を見直す。

## 測っていないこと

- Read のルールが Grep と Glob に適用されるか。公式ドキュメントでは「可能な範囲で適用する」と記載されている。Grep ツールが存在しない版では計測できないため、ツールがある版で deny ルールと ask ルールをそれぞれ計測する。既存の deny が Grep を停止していた場合、ask への移行によって hook 登録時に Grep のみ緩和される可能性がある（hold は Grep と Glob を監視していない）。
- agent-vm 内での挙動。VM には同じ設定と hook が持ち込まれる。

## ask 規則を足すとき

ask ルールを hold へ手動転記した一覧は、Edit の 4 件（`lib/write-protection.ts`）と Read の 10 件（`lib/auto-approval-hold.ts`）の 2 種類である。
設定に Read の ask ルールを追加する場合は、hold も同時に修正する。修正漏れや名前で判定できない形式のルールは、`hold-invariants.test.ts` が失敗して検出する。
3 種類目が必要になった時点で、hook が `permissions.ask` を直接読み込む汎用機構を検討する。本体と同じ解釈で ask ルールを照合する本番用実装は現時点ではない（`tests/support/core-match.ts` はテスト専用である）。
