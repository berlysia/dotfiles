# ADR-0100: Antigravity 起点の単独承認経路（PreInvocation hook と workflow-approve）

Antigravity 起点から Document Workflow の文書を単独で正式承認する経路を設ける。`PreInvocation` hook と端末専用コマンド `workflow-approve` を併用する。

## Status

accepted (2026-12-01)

## Context

ADR-0099 では `via=terminal` 相当の承認を Phase 2 へ送った。今回環境を実測し、次の事実を確認した。

- Antigravity の `run_command` は仮想 TTY を持つ。一方、コンテナ `PID 1` は `exe` であり、`ANTIGRAVITY_AGENT` 等の環境変数が注入される。また `~/.gemini/config/` は read-only だが、`transcript.jsonl` と `.tmp/sessions/<id>/` には書ける。
- `agy remote-control` のチャット UI からも承認できる必要がある。他方、Claude Code 側は `Bash(workflow-cli *)` を自動許可しているため、`workflow-cli` 配下へ承認コマンドを置けない。
- 実測した `transcript.jsonl` では人間入力が `type: "USER_INPUT"`・`source: "USER_EXPLICIT"` で記録される。`content` には `<USER_REQUEST>` と末尾 `<ADDITIONAL_METADATA>` が入る。

## Decision

### K1: Antigravity ライフサイクル hook によるチャット承認と境界保護

- `hooks.json` テンプレートを `~/.gemini/config/hooks.json` へ配備する。`PreInvocation` に `agy-approval-recorder.ts`、`PreToolUse` に `agy-workflow-guard.ts` を登録する。
- `agy-approval-recorder.ts` は `承認` / `approve`（末尾の `委任` / `--delegate` を含む）を受けると `CASM_SELF` を拒否する。続いて `transcriptPath`（所有者・非 symlink・32 MiB 上限・`USER_EXPLICIT` と本文一致）を照合する。次に `.agy-approval-consumed.json`（`0o600`）へ消費済みキーを保存する。その上で `approvals.log`（`via: "utterance"`）を記録する。
- `agy-workflow-guard.ts` は `schedule` / `invoke_subagent` / `send_message` の承認予約（DW-15）を拒否する。同様に台帳（`.agy-approval-consumed.json` 等）・`transcript*.jsonl`・`hooks.json`・`workflow-approve` への書込みも遮断する。あわせて `.tmp/sessions/<id>/` の承認行改変（DW-13）と `workflow-approve` 実行を止める。

### K2: 人間端末専用コマンド workflow-approve（via=terminal）と対称防御

- `workflow-cli` から分離した `~/.local/bin/workflow-approve` を新設する。`CASM_SELF`・AI 環境変数・sandbox `PID 1`・エージェント祖先・非 TTY を拒否する。確認には `/dev/tty` 上の 4 桁 hex 一致と TOCTOU 再検証を求め、`via: "terminal"` を記録する。`--delegate` と `--hash` にも対応する。
- `document-workflow-guard.ts` でも `.agy-approval-consumed.json` を保護する。さらに `workflow-approve` 実行（`eval` や `script` 経由を含む）も無条件に拒否する。同じ禁止規則は `home/dot_claude/.settings.permissions.json` の `deny` にも加える。

### K3: CLI 統合・環境隔離・契約

- `workflow.ts` は Claude/Codex 変数が無いとき `ANTIGRAVITY_CONVERSATION_ID` を使う。この ID から `.tmp/sessions/<id>/` を解決し、`stamp` では DW-9（`.log` 非参照）を保つ。`ask-approval` は Antigravity と端末向けの JSON を返す。
- `workflow-approval.ts` は `ApprovalVia` に `"terminal"` を加える。加えて `parseApprovalUtteranceWithDelegate` で委任発話を扱う（`home/dot_claude/hooks/lib/workflow-approval.ts`）。
- `reviewer-casm-run.ts` と `launch.ts` は Antigravity 識別変数を除外する（`CASM_ENV_DROP_KEYS`）。検証契約は `CONTRACTS.md` の DW-27 と DW-13 へ載せる（`home/dot_claude/hooks/tests/CONTRACTS.md`）。

### 決定しないこと

- `casm` 側の `agy` worker adapter 導入可否（`casm` の凍結領域のため本 ADR では扱わない）。
- 1Password / SSH 鍵による署名つき承認への移行（日常承認の摩擦が大きく `remote-control` で使えないため必須化しない）。

## 却下した代替案

- **1Password / `ssh-keygen -Y sign` による暗号署名必須化**: トークンや SSH agent を毎回要する。`agy remote-control` 非対応と運用の重さから却下した。
- **TTY + プロセス検査だけで `workflow-approve` のみを提供する案**: `remote-control` 等のチャット UI から単独承認できない。そのため `PreInvocation` と併用する。
- **`workflow-cli` のサブコマンドに `approve` を追加する案**: 自動許可規則 `Bash(workflow-cli *)` と衝突する。`home/dot_claude/.settings.permissions.json` との競合を避けて別バイナリへ分離した。

## Consequences

1. Antigravity の CLI・アプリ・`remote-control` はチャット返信だけで正式承認と `spec.md` 委任ができる。外部端末からも `workflow-approve` で `via=terminal` 承認できる。
2. チャット経路の非偽造性は、ホスト側が `~/.gemini/config/hooks.json` の保護と `USER_EXPLICIT` 付与を保つことに依拠する。作業ツリー内からの台帳や `transcript.jsonl` 改ざんは `PreToolUse` で防ぐ。

## References

- `docs/decisions/0099-document-workflow-casm-integration.md`
- `home/dot_claude/hooks/cli/workflow.ts`
- `home/dot_claude/hooks/lib/workflow-approval.ts`
- `home/dot_claude/hooks/implementations/document-workflow-guard.ts`
- `home/dot_claude/.settings.permissions.json`
- `home/dot_claude/hooks/tests/CONTRACTS.md`
- `.skills/document-workflow-operator/SKILL.md`
- `.skills/document-workflow-reference/SKILL.md`
