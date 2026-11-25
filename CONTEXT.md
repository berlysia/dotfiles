<!--
このプロジェクト (dotfiles, solo) では root の `CONTEXT.md` を commit して使う。
AI は `.tmp/docs/CONTEXT.md` が無ければこのファイルを読む (読む順は仕様の「読む順」)。

他人のプロジェクト (team / OSS / client) では、`.tmp/docs/CONTEXT.md` (gitignored) に置き、
commit しない。commit して置くのは自分のリポジトリだけである。

機密 path (`.env*`, `secrets/`, `~/.ssh/` 等) は本ファイル内の `@path` 参照に含めないこと。
AI が follow した際に機密が context に取り込まれるリスク (R6) を回避するため (commit する版と個人用の版に共通)。

仕様: `~/.claude/rules/context-md.md`
ADR: `docs/decisions/0010-context-md-mechanism.md`
-->

# Project CONTEXT (personal) — dotfiles

このプロジェクトは chezmoi 管理の dotfiles リポジトリ。CONTEXT.md 機構 (ADR-0010) の最初の利用者として、eat-your-own-dog-food 検証を兼ねる。

## Authoritative references

- @CLAUDE.md — このプロジェクト固有 CLAUDE.md (chezmoi / hooks / skills 管理規約)
- @home/dot_claude/CLAUDE.md — グローバル CLAUDE.md (デプロイ先 `~/.claude/CLAUDE.md`)
- @home/dot_claude/rules/workflow.md — Document Workflow Protocol、Task Routing、Session Artifact Retention
- @home/dot_claude/rules/context-md.md — CONTEXT.md 機構の仕様 SSoT
- @home/dot_claude/rules/code-quality.md — naming / 関数型ドメインモデリング / セキュリティ
- @home/dot_claude/rules/developer-experience.md — git worktree convention、commit standards
- @home/dot_claude/rules/external-review.md — logic-validator / Codex review の使い分け
- @home/.chezmoiscripts/run_after_gc.sh.tmpl — GC スクリプト (R3/K4 の SAFE pattern 根拠)

## History

経緯の記録。拘束ではない。外部の事実（利用者が述べた要件、公開した契約、ツールの観察した挙動など）だけが前提で、その時点の選択は既定として読む（ADR-0094）。今の姿はコードと契約のテストが持つ。

- @docs/decisions/ — 全 ADR。Document Workflow / hooks 体系 / レビュアー / mechanical-lane / CONTEXT.md 機構ほか
- @docs/adr-facts.md — ADR-0001〜0094 の外部の事実と根拠の文の索引。ADR を読むときは該当の節から読み始める。索引に無い外部の事実を本文で見つけたら、拘束として扱い、索引に足す

## Personal observations

### Document Workflow 用語

- **モード判定**: `plan.md-only` (3-5 step + 単一判断) / `spec + plan-N` (3-5 step + 複数判断 OR 6+ step OR 複数サブシステム) / `mechanical-lane` (4 条件 AND で plan.md-only に縮約、ADR-0009)
- **三状態承認**: 各成果物は `Plan Status` (draft/complete) + `Review Status` (pending/pass/needs-work/blocker) + `Approval Status` (pending/approved、人間のみ) の三状態を満たすと実装可能
- **hash 機構**:
  - `auto-review hash`: 成果物全体のハッシュ (marker と実ファイルの照合)
  - `design-hash`: Key Decisions / Files / Scope / Tasks セクションのみのハッシュ
  - `review-hash`: Key Decisions / Alternative Approaches / Files / Scope / Tasks のハッシュ。同じ round の再 stamp を通すかの判定に使う (ADR-0090)
  - `parent-spec-hash`: plan-N.md が指す spec.md のハッシュ (K7 連鎖検証)
- **K7 連鎖検証**: `document-workflow-guard` hook が実装系書き込み時に (a) spec.md 三状態 + hash 一致、(b) 対象ファイルが属する plan-N.md 三状態 + hash 一致、(c) plan-N.md の parent-spec-hash と現 spec.md hash 一致、を検証。いずれか欠けると conservative deny
- **off-plan-writes 緩和**: 実装フェーズで Files セクション外への書き込みが、spec + plan の三状態 + hash 一致を満たしていれば deny ではなく warn + `<wfDir>/off-plan-writes.log` に降格
- **レビューは 1 round (ADR-0090)**: 1 文書のレビューは 1 round。次の round を起こせるのは、人が認めた `round --extend --reason` だけ。stamp は指摘を反映した後に pass で 1 回打つ
- **3 つの行き先**: 採用した指摘を「計画で決める」（戻せない決定、セキュリティの問題、目的を果たさないもの）、「テストを書く」（通常の使い方で頻繁に起きる欠陥）、「実装で拾う」（それ以外。`impl-notes.md`）に分ける
- **テストの証跡**: 実行層の文書の stamp の前提。`workflow-test-evidence` が、新しく書いたテストが落ちた記録か、理由つきのテスト無しの記録を `test-evidence.log` に書く
- **Reviewer Outputs (Round N)**: workflow.md 5.1 で MANDATORY、各 reviewer の verdict + 主指摘 1-2 文を auto-review marker 直前に追記
- **intent triage**: workflow.md step 6 で MANDATORY、divergent (本義を歪める指摘) を除外。「未実装機能のリスク対策」「dominant axis を勝手に変える」「先回り対応」が divergent の典型パターン
- **常時必須レビュアー (層別)**:
  - spec 層 4 名: logic-validator + scope-justification-reviewer + decision-quality-reviewer + greenfield-perspective-reviewer
  - plan 層 2 名 + コンテンツベース: logic-validator + scope-justification-reviewer + content-selected (architecture-boundary-analyzer / security-vulnerability-analyzer / data-contract-evolution-evaluator / test-quality-evaluator / 等から最大 3 名)
  - SSoT は `SPEC_REVIEWERS` / `PLAN_REVIEWERS` 定数（実体は `lib/workflow-review-core.ts`、`plan-review-automation.ts` が re-export）
- **ADR-0015 の語彙**:
  - **workflow-cli**: `status` / `round` / `stamp` / `triage` で Review Status・marker・Reviewer Outputs 骨格・triage marker を書く CLI。モデルは hash を転記しない。Approval 行には触れない
  - **reviewer-runs.log**: `reviewer-run-recorder`（PostToolUse `Agent`）が書く reviewer 起動台帳。`stamp` は必須 reviewer の証跡が無いと通らない
  - **workflow-bash-sync**: PostToolUse `Bash` で wfDir 文書の内容 hash 差分を検知して推奨を出す hook。subagent 由来（`agent_id` あり）は対象外
  - **tripwire**: gate 閉時の repo 内書換を rolling `git status` baseline で事後検知。`.tripwire-baseline` / `.tripwire-disabled`
  - **診断 deny**: guard の deny は「不成立条件・見つかった status 行・次にやること」。`lib/workflow-gate.ts` の `diagnoseGate` を CLI `status` と共有
  - **pointer**: 同一 round 内の 2 回目以降の推奨は ≤160B。全文は `## Reviewer Outputs (Round N)` 数が増えた最初の変更でのみ
  - **operator guide / reference skill**: `rules/workflow.md`（≤13KB、行動順）と `.skills/document-workflow-reference/SKILL.md`（機構仕様）の分離
- **ADR-0028 の語彙**:
  - **委任 (delegation)**: 人間が spec の承認時に選ぶと、spec の `## Scope` に収まる plan-N.md が自分の承認なしで gate を通る。記録は `approvals.log` の spec.md の行の `delegate: "plans-in-scope"`
  - **`## Scope`**: spec.md に書く、委任された plan-N.md が書き込んでよいパスの一覧。行の文字・長さ・形に制限があり、違反があると全体が無効
  - **保護対象**: Scope に書いても委任されないパス（承認機構の実装、設定、決定記録、model が従う指示）。`lib/workflow-files.ts` の定数
  - **classifyPlan**: plan-N.md を `approved` / `delegated` / `blocked` に分ける gate の関数。書き込みの判定、診断、`status` がこれを読む
  - **委任だけの実装フェーズ (delegated-only)**: 人間が承認した plan-N.md が無く、委任で通る plan だけがある状態。off-plan の緩和は Scope 内に限り、インタプリタ書き込みの検査と tripwire は残る
  - **delegation-uses.log**: 委任で通した書き込みを、利用者に知らせた記録。重複して知らせないための状態でもある

### Chezmoi 用語

- **`.chezmoiroot`**: リポジトリルートに `home` と記載、chezmoi source state は `${projectRoot}/home/` 配下
- **ファイル名変換**: `dot_*` → `.*` / `private_*` → permission 600 / `.tmpl` → Go template (deploy 時に拡張子 strip、e.g. `context.md.tmpl` → `~/.claude/templates/context.md`)
- **`.tmp/` 配下のスコープ**:
  - `.tmp/sessions/` — GC 対象 (7日)、Document Workflow セッション中作業領域
  - `.tmp/docs/` — GC 対象外、永続。本 CONTEXT.md と WIP docs の置き場
  - 全体 gitignored

### Hooks 体系

- `~/.claude/hooks/implementations/` 配下の TypeScript hook
- bun で絶対パス実行 (`bun ~/.claude/hooks/implementations/*.ts`)
- 主要依存: `cc-hooks-ts` (フック定義ヘルパー) / `@anthropic-ai/claude-agent-sdk` (LLM 評価)
- 主要 hook: `document-workflow-guard` / `plan-review-automation` / `permission-auto-approve` / `workflow-bash-sync`

### GC スクリプト (R3/K4 根拠)

- `home/.chezmoiscripts/run_after_gc.sh.tmpl`
- 動作 3 段階: (1) `.tmp/sessions/` 7日 GC (SAFE pattern: `SESSIONS_DIR` hardcoded + `find -mindepth 1 -maxdepth 1 -type d -mtime +7`) / (2) CLAUDE.md path integrity check (`@~/`, `${projectRoot}/` パスの存在確認) / (3) fallow dead code 検出
- `.tmp/docs/` は構造的に対象外 (SAFE pattern (a))

### shellcheck の数え方

- 件数は `scripts/lint-shell.sh` で数える。`shellcheck a.sh b.sh ...` のように複数ファイルをまとめて渡すと、渡したファイルどうしの source が解決され、1 ファイルずつ検査するエディタや CI より少なく出る
- shellcheck の版は `.mise.toml` の `github:koalaman/shellcheck` で固定し、`scripts/lint-shell.sh`・pre-commit・CI がその版を使う（版が違えば lint-shell.sh は終了コード 2 で止まる）。template（`*.sh.tmpl`）は darwin・linux・linux-wsl の 3 通りに描画して検査する。初めて使う手元と、Renovate が版を上げた後は `mise install github:koalaman/shellcheck` を実行する
- CI と pre-commit は全 severity で落とす（info / style も含む）。`.shellcheckrc` の `shell=bash` は `#!/bin/sh` の shebang より優先されるので、通常の lint では bashism を検出しない。`dot_shell_common/` は zsh からも source されるため、bashism を入れない

## Open questions

- **ADR-0010 の Defer 節（grill skill / context-audit / session-start hook / allowlist 規約）の優先順位**: grill skill (Socratic 質問発火による未定義語検出) が次に自然な拡張だが、context-audit (R1 参照腐敗の検出) も実害が薄いわりに価値が高い。実運用で先に困る方を優先するのが筋
- **`.tmpl` 規約棚卸しの timing**: `templates/spec.md` / `plan-execution.md` は literal copy 用なのに拡張子なし、本件 `context.md.tmpl` だけ `.tmpl` を採用した理由を後日整理する必要
- **mechanical-lane criteria の運用実績**: ADR-0009 導入後の使用頻度と誤判定発生率を観測したい (運用ログから measurable proxy が取れるか未確認)
- **CONTEXT.md maturity の measurable proxy**: `docs/decisions/` の ADR 数 / CLAUDE.md の定義語数 / 本ファイル内の定義語数、のいずれが maturity の代理指標として適切か (会話で言及した仮説の検証)
