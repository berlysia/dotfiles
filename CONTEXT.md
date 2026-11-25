<!--
このプロジェクト（dotfiles, solo）ではルートの `CONTEXT.md` をコミットして運用する。
AI は `.tmp/docs/CONTEXT.md` が存在しなければこのファイルを読む（読み込み順は仕様の「読む順」を参照）。

他者のプロジェクト（team / OSS / client）では `.tmp/docs/CONTEXT.md`（gitignored）に配置し、
コミットしない。コミットして置くのは自身の個人リポジトリのみである。

機密パス（`.env*`、`secrets/`、`~/.ssh/` 等）は本ファイル内の `@path` 参照に含めないこと。
AI が参照を辿った際に機密情報がコンテキストへ取り込まれるリスク（R6）を回避するためである（コミット版・個人用版に共通）。

仕様: `~/.claude/rules/context-md.md`
ADR: `docs/decisions/0010-context-md-mechanism.md`
-->

# Project CONTEXT (personal) — dotfiles

このプロジェクトは chezmoi 管理の dotfiles リポジトリである。CONTEXT.md 機構（ADR-0010）の最初のユーザーとして、ドッグフーディング検証を兼ねている。

## Authoritative references

- @CLAUDE.md — このプロジェクト固有の CLAUDE.md（chezmoi / hooks / skills 管理規約）
- @home/dot_claude/CLAUDE.md — グローバル CLAUDE.md（デプロイ先 `~/.claude/CLAUDE.md`）
- @home/dot_claude/rules/workflow.md — Document Workflow Protocol、Task Routing、Session Artifact Retention
- @home/dot_claude/rules/context-md.md — CONTEXT.md 機構の仕様 SSoT
- @home/dot_claude/rules/code-quality.md — naming / 関数型ドメインモデリング / セキュリティ
- @home/dot_claude/rules/developer-experience.md — git worktree convention、commit standards
- @home/dot_claude/rules/external-review.md — logic-validator / Codex review の使い分け
- @home/.chezmoiscripts/run_after_gc.sh.tmpl — GC スクリプト（R3/K4 の SAFE pattern 根拠）

## History

経緯の記録。拘束ではない。外部の事実（利用者が述べた要件、公開した契約、ツールの観察した挙動など）だけが前提で、その時点の選択は既定として読む（ADR-0094）。今の姿はコードと契約のテストが持つ。

- @docs/decisions/ — 全 ADR。Document Workflow / hooks 体系 / レビュアー / mechanical-lane / CONTEXT.md 機構ほか
- @docs/adr-facts.md — ADR-0001〜0094 の外部の事実と根拠の文の索引。ADR を読むときは該当の節から読み始める。索引に無い外部の事実を本文で見つけたら、拘束として扱い、索引に足す

## Personal observations

### Document Workflow 用語

- **モード判定**: `plan.md-only`（3〜5 ステップ + 単一判断）／`spec + plan-N`（3〜5 ステップ + 複数判断、または 6 ステップ以上、または複数サブシステム）／`mechanical-lane`（4 条件 AND で `plan.md-only` に縮約、ADR-0009）
- **三状態承認**: 各成果物は `Plan Status`（draft/complete）+ `Review Status`（pending/pass/needs-work/blocker）+ `Approval Status`（pending/approved、人間のみ）の三状態を満たすことで実装可能になる。
- **hash 機構**:
  - `auto-review hash`: 成果物全体のハッシュ（marker と実ファイルの照合用）
  - `design-hash`: Key Decisions / Files / Scope / Tasks セクションのみのハッシュ
  - `review-hash`: Key Decisions / Alternative Approaches / Files / Scope / Tasks のハッシュ。同一 round での再 stamp 可否の判定に使う（ADR-0090）。
  - `parent-spec-hash`: `plan-N.md` が指す `spec.md` のハッシュ（K7 連鎖検証用）
- **K7 連鎖検証**: `document-workflow-guard` hook が実装系書き込み時に、(a) `spec.md` の三状態 + hash 一致、(b) 対象ファイルが属する `plan-N.md` の三状態 + hash 一致、(c) `plan-N.md` の `parent-spec-hash` と現在の `spec.md` hash 一致を検証する。いずれか欠けると conservative deny とする。
- **off-plan-writes 緩和**: 実装フェーズで `Files` セクション外へ書き込む際、`spec` + `plan` の三状態 + hash 一致を満たしていれば deny ではなく warn + `<wfDir>/off-plan-writes.log` 記録へ降格する。
- **レビューは 1 round（ADR-0090）**: 1 文書のレビューは 1 round までとする。次の round を起こせるのは、人間が認めた `round --extend --reason` のみである。`stamp` は指摘を反映した後に `pass` で 1 回実行する。
- **3 つの行き先**: 採用した指摘を「計画で決める」（戻せない決定、セキュリティ上の問題、目的を果たさないもの）、「テストを書く」（通常の使い方で頻繁に発生する欠陥）、「実装で拾う」（それ以外。`impl-notes.md`）の 3 つに分類する。
- **テストの証跡**: 実行層文書の `stamp` の前提条件。`workflow-test-evidence` が、新規テストの失敗記録または理由付きのテストなし記録を `test-evidence.log` に出力する。
- **Reviewer Outputs (Round N)**: `workflow.md` 5.1 で MANDATORY。各 reviewer の verdict と主指摘（1〜2 文）を auto-review marker 直前に追記する。
- **intent triage**: `workflow.md` step 6 で MANDATORY。divergent（本来の意図を歪める指摘）を除外する。「未実装機能のリスク対策」「dominant axis を勝手に変える」「先回り対応」が典型パターンである。
- **常時必須レビュアー（層別）**:
  - spec 層 4 名: `logic-validator` + `scope-justification-reviewer` + `decision-quality-reviewer` + `greenfield-perspective-reviewer`
  - plan 層 2 名 + コンテンツベース: `logic-validator` + `scope-justification-reviewer` + content-selected（`architecture-boundary-analyzer` / `security-vulnerability-analyzer` / `data-contract-evolution-evaluator` / `test-quality-evaluator` 等から最大 3 名）
  - SSoT は `SPEC_REVIEWERS` / `PLAN_REVIEWERS` 定数（実体は `lib/workflow-review-core.ts`、`plan-review-automation.ts` が re-export）。
- **ADR-0015 の語彙**:
  - **workflow-cli**: `status` / `round` / `stamp` / `triage` で Review Status・marker・Reviewer Outputs 骨格・triage marker を書き込む CLI。モデルは hash を転記せず、Approval 行には触れない。
  - **reviewer-runs.log**: `reviewer-run-recorder`（PostToolUse `Agent`）が記録する reviewer 起動台帳。`stamp` は必須 reviewer の証跡がなければ通過しない。
  - **workflow-bash-sync**: PostToolUse `Bash` で wfDir 文書の内容 hash 差分を検知して推奨を出す hook。subagent 由来（`agent_id` あり）は対象外とする。
  - **tripwire**: gate 閉時のリポジトリ内書き換えを rolling `git status` baseline で事後検知する機構（`.tripwire-baseline` / `.tripwire-disabled`）。
  - **診断 deny**: guard の deny 出力は「不成立条件・検出した status 行・次にやるべきこと」で構成する。`lib/workflow-gate.ts` の `diagnoseGate` を CLI `status` と共有している。
  - **pointer**: 同一 round 内の 2 回目以降の推奨は 160B 以下に収める。全文表示は `## Reviewer Outputs (Round N)` の数が増えた最初の変更時のみ行う。
  - **operator guide / reference skill**: `rules/workflow.md`（13KB 以下、行動順）と `.skills/document-workflow-reference/SKILL.md`（機構仕様）の分離。
- **ADR-0028 の語彙**:
  - **委任（delegation）**: 人間が spec の承認時に選択すると、spec の `## Scope` に収まる `plan-N.md` が個別の承認なしで gate を通過する。記録は `approvals.log` の `spec.md` 行における `delegate: "plans-in-scope"` である。
  - **`## Scope`**: `spec.md` に記載する、委任された `plan-N.md` が書き込み可能なパスの一覧。行の文字・長さ・形式に制約があり、違反があると全体が無効になる。
  - **保護対象**: `Scope` に記載しても委任されないパス（承認機構の実装、設定、決定記録、モデルが従う指示）。`lib/workflow-files.ts` の定数で定義している。
  - **classifyPlan**: `plan-N.md` を `approved` / `delegated` / `blocked` に分類する gate の関数。書き込み判定・診断・`status` がこれを参照する。
  - **委任のみの実装フェーズ（delegated-only）**: 人間が承認した `plan-N.md` がなく、委任で通る plan のみが存在する状態。off-plan 緩和は `Scope` 内に限定され、インタプリタ書き込み検査と tripwire は有効なまま残る。
  - **delegation-uses.log**: 委任で通過させた書き込みをユーザーへ通知した記録。重複通知を防ぐための状態管理も兼ねる。

### Chezmoi 用語

- **`.chezmoiroot`**: リポジトリルートに `home` と記載。chezmoi source state は `${projectRoot}/home/` 配下に置く。
- **ファイル名変換**: `dot_*` → `.*` / `private_*` → permission 600 / `.tmpl` → Go テンプレート（デプロイ時に拡張子を除去。例: `context.md.tmpl` → `~/.claude/templates/context.md`）
- **`.tmp/` 配下のスコープ**:
  - `.tmp/sessions/` — GC 対象（7 日）、Document Workflow セッション中の作業領域
  - `.tmp/docs/` — GC 対象外（永続）。本 `CONTEXT.md` と WIP docs の配置先
  - 全体が gitignored

### Hooks 体系

- `~/.claude/hooks/implementations/` 配下の TypeScript hook
- `bun` で絶対パス実行する（`bun ~/.claude/hooks/implementations/*.ts`）
- 主要依存: `cc-hooks-ts`（フック定義ヘルパー）／`@anthropic-ai/claude-agent-sdk`（LLM 評価）
- 主要 hook: `document-workflow-guard` / `plan-review-automation` / `permission-auto-approve` / `workflow-bash-sync`

### GC スクリプト (R3/K4 根拠)

- `home/.chezmoiscripts/run_after_gc.sh.tmpl`
- 3 段階で動作する：(1) `.tmp/sessions/` の 7 日 GC（SAFE pattern: `SESSIONS_DIR` をハードコードし、`find -mindepth 1 -maxdepth 1 -type d -mtime +7` を実行）／(2) `CLAUDE.md` のパス整合チェック（`@~/`・`${projectRoot}/` パスの存在確認）／(3) fallow によるデッドコード検出
- `.tmp/docs/` は構造的に対象外である（SAFE pattern (a)）。

### shellcheck の数え方

- 指摘件数は `scripts/lint-shell.sh` で集計する。`shellcheck a.sh b.sh ...` のように複数ファイルを一括指定するとファイル間の `source` が解決され、1 ファイルずつ検査するエディタや CI より件数が少なく出る。
- `shellcheck` のバージョンは `.mise.toml` の `github:koalaman/shellcheck` で固定しており、`scripts/lint-shell.sh`・pre-commit・CI が同一バージョンを使用する（バージョンが一致しない場合、`lint-shell.sh` は終了コード 2 で停止する）。テンプレート（`*.sh.tmpl`）は `darwin`・`linux`・`linux-wsl` の 3 パターンに展開して検査する。初回利用時や Renovate によるバージョン更新後は `mise install github:koalaman/shellcheck` を実行する。
- CI と pre-commit は全 severity（info / style を含む）で失敗とする。`.shellcheckrc` の `shell=bash` は `#!/bin/sh` の shebang より優先されるため、通常の lint では bashism を検出しない。`dot_shell_common/` は zsh からも `source` されるため、bashism を含めないこと。

## Open questions

- **ADR-0010 の Defer 節（grill skill / context-audit / session-start hook / allowlist 規約）の優先順位**: grill skill（Socratic 質問発火による未定義語検出）が次に自然な拡張だが、context-audit（R1 参照腐敗の検出）も実害が少ない割に価値が高い。実運用で先に困るほうを優先するのが妥当である。
- **`.tmpl` 規約棚卸しのタイミング**: `templates/spec.md` や `plan-execution.md` はリテラルコピー用途のため拡張子なしである一方、本件の `context.md.tmpl` のみ `.tmpl` を採用した理由を後日整理する必要がある。
- **mechanical-lane criteria の運用実績**: ADR-0009 導入後の使用頻度と誤判定発生率を観測したい（運用ログから測定可能な代理指標を取得できるか未確認）。
- **CONTEXT.md maturity の測定可能な代理指標**: `docs/decisions/` の ADR 数、`CLAUDE.md` の定義語数、本ファイル内の定義語数のうち、どれが成熟度の代理指標として適切かを検証する（会話で言及した仮説の検証）。
