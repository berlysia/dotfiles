<!--
このリポジトリ（dotfiles, solo）ではルート直下の `CONTEXT.md` をコミットして運用する（`.tmp/docs/CONTEXT.md` が無いときに読む）。
他者のプロジェクトでは `.tmp/docs/CONTEXT.md`（gitignored）に置きコミットしない。
機密パス（`.env*`、`secrets/`、`~/.ssh/` 等）は `@path` 参照に含めないこと（R6 対策）。
仕様: `.skills/context-md/SKILL.md` / ADR: `docs/decisions/0010-context-md-mechanism.md`
-->

# Project CONTEXT (personal) — dotfiles

chezmoi 管理の dotfiles リポジトリであり、CONTEXT.md 機構（ADR-0010）のドッグフーディング対象である。

## Authoritative references

- @CLAUDE.md — このプロジェクト固有の CLAUDE.md（chezmoi、hooks、skills の管理規約）
- @home/dot_claude/CLAUDE.md — グローバル CLAUDE.md（デプロイ先 `~/.claude/CLAUDE.md`）
- @home/dot_claude/rules/workflow.md — Document Workflow、Task Routing、Session Artifact Retention
- @.skills/context-md/SKILL.md — CONTEXT.md 機構の仕様 SSoT
- @home/dot_claude/rules/code-quality.md — naming、関数型ドメインモデリング、セキュリティ
- @home/dot_claude/rules/developer-experience.md — git worktree convention、commit standards
- @home/dot_claude/rules/external-review.md — logic-validator と Codex review の使い分け
- @home/.chezmoiscripts/run_after_gc.sh.tmpl — GC スクリプト（R3 と K4 の SAFE pattern 根拠）

## History

経緯の記録。拘束しない。外部の事実（利用者が述べた要件、公開した契約、ツールの観察した挙動など）だけが前提で、その時点の選択は既定として読む（ADR-0094）。今の姿はコードと契約のテストが持つ。

- @docs/decisions/ — 全 ADR。Document Workflow、hooks 体系、レビュアー、mechanical-lane、CONTEXT.md 機構ほか
- @docs/adr-facts.md — ADR-0001〜0094 の外部の事実と根拠の文の索引。ADR を読むときは該当の節から読み始め、索引に無い外部の事実を見つけたら拘束として扱い索引へ足す

## Personal observations

### Document Workflow 用語

仕組みは `@home/dot_claude/rules/workflow.md` と `@.skills/document-workflow-reference/SKILL.md` にある。守る契約は `@home/dot_claude/hooks/tests/CONTRACTS.md` が持つ。gate の性質と残る反例は `@docs/formal/dw-gate/ledger.md` を参照する。ここには語の意味だけを置く。

- **Contract Delta**: 設計層（spec.md、単層 plan.md）の中心の節。足す・変える・消す契約と、それを守るテストや性質を書く。承認はこの差分に対して行う
- **三状態**: `Plan Status`、`Review Status`、`Approval Status`。Approval を承認にするのは人だけ
- **hash の連鎖**: 文書の hash、design-hash、review-hash、`parent-spec-hash`。承認後の本文変更を検出し、人が見た証明は `approvals.log` の行だけが持つ
- **委任**: spec の承認で、Scope に収まる plan-N を個別の承認なしで通すこと
- **off-plan**: 二層で承認の後、どの plan-N.md の Files にも無いファイルへの書き込み。拒まず警告する（単層には無い）
- **3 つの行き先**: 採用した指摘を「計画で決める」「テストを書く」「実装で拾う」に分けること
- **tripwire**: gate が閉じている間のリポジトリ書き換えを事後に検知する仕組み

### Chezmoi、Hooks、GC の補足

基本規約は `@CLAUDE.md` にある。

- **ファイル名変換**: `dot_*` は `.*`、`private_*` は permission 600、`.tmpl` は Go テンプレートへ変換される。デプロイ時に `.tmpl` は外れる（例: `context.md.tmpl` → `~/.claude/templates/context.md`）。
- **`.tmp/` 配下のスコープ**（全体が gitignored）: `.tmp/sessions/` は 7 日 GC 対象の Document Workflow 作業領域。`.tmp/docs/` は GC 対象外の永続領域（WIP docs の配置先。なお本 `CONTEXT.md` はルート直下に配置している）。
- **Hooks 主要構成**: 主要依存は `cc-hooks-ts` と `@anthropic-ai/claude-agent-sdk`。主要 hook は `document-workflow-guard`、`plan-review-automation`、`permission-auto-approve`、`workflow-bash-sync`。
- **GC スクリプト**: `home/.chezmoiscripts/run_after_gc.sh.tmpl` が 3 段階で動く。(1) `.tmp/sessions/` の 7 日 GC（`SESSIONS_DIR` をハードコードし、`.tmp/docs/` は対象外）。(2) `CLAUDE.md` のパス整合チェック。(3) `fallow` によるデッドコード検出。

### shellcheck の数え方

- 指摘件数は `scripts/lint-shell.sh` で集計する。`shellcheck a.sh b.sh ...` の一括指定はファイル間の `source` が解決され、1 ファイルずつ検査するエディタや CI より件数が少なく出る。
- `shellcheck` は `.mise.toml` の `github:koalaman/shellcheck` で版を固定する。`scripts/lint-shell.sh`、pre-commit、CI が同一版を使い、不一致時は終了コード 2 で止まる。テンプレート（`*.sh.tmpl`）は `darwin`、`linux`、`linux-wsl` の 3 パターンへ展開して検査する。
- CI と pre-commit は全 severity（info と style を含む）で失敗とする。`.shellcheckrc` の `shell=bash` が `#!/bin/sh` より優先されるため通常 lint では bashism を検出しない。`home/dot_shell_common/` は zsh からも `source` されるため bashism を含めないこと。

## Open questions

- **ADR-0010 の Defer 節の優先順位**: grill skill（未定義語検出）と context-audit（参照腐敗検出）は実運用で困った順に着手する。
- **`.tmpl` 規約の棚卸し**: `home/dot_claude/templates/` の `spec.md` と `plan-execution.md` は拡張子なしである。`context.md.tmpl` のみ `.tmpl` としている理由を整理する。
