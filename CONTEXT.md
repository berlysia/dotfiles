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

機構の今の姿は書き写さない。仕組みは `@home/dot_claude/rules/workflow.md` と `@.skills/document-workflow-reference/SKILL.md`、守る契約は `@home/dot_claude/hooks/tests/CONTRACTS.md`、gate が保証する性質と残る反例は `@docs/formal/dw-gate/ledger.md` が持つ。ここには語の意味だけを置く。

- **Contract Delta**: 設計層（spec.md、単層 plan.md）の中心の節。足す・変える・消す契約と、それを守るテストや性質を書く。承認はこの差分に対して行う
- **三状態**: `Plan Status`・`Review Status`・`Approval Status`。Approval を承認にするのは人だけ
- **hash の連鎖**: 文書の hash、design-hash、review-hash、`parent-spec-hash`。承認の後に本文が変わったことを検出する。人が見たことの証明は `approvals.log` の行だけが持つ
- **委任**: spec の承認で、Scope に収まる plan-N を個別の承認なしで通すこと
- **off-plan**: 二層で承認の後、どの plan-N.md の Files にも無いファイルへの書き込み。拒まず警告する。単層には無い
- **3 つの行き先**: 採用した指摘を「計画で決める」「テストを書く」「実装で拾う」に分けること
- **tripwire**: gate が閉じている間のリポジトリの書き換えを事後に検知する仕組み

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
