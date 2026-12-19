# Dotfiles Project - Development Context

**Note:** This project inherits global development guidelines from `~/.claude/CLAUDE.md`. This file contains dotfiles-specific context only.

## Project Overview

This is a chezmoi-managed dotfiles repository for daily maintenance.

### Document Workflow 方針

- このプロジェクトでは Plan Mode より **Document Workflow** を優先する（`@~/.claude/rules/workflow.md` を参照）。
- 複数セッションを並行実行できる（セッション ID ごとに `.tmp/sessions/<id 先頭8桁>` で分離。現在のディレクトリは `workflow-cli dir` で確認する）。

### Chezmoi ファイル管理

#### 一般的なルール

- `apply` 前に設定上の source と再帰的な diff を確認する。worktree 内で実行しても適用元は変わらないため、他の作業途中の変更も配置先へ反映される。
- マージしただけでは配置先が変わらない。`~/.local/bin` の CLI や `~/.claude` の hook は、本体 checkout の master を更新して `apply` するまで旧バージョンで動作する。新しい挙動を前提とする場合は、先に配置先のバージョンを確認する。
- `home/.chezmoi.toml.tmpl` で `umask = 0o022` を固定しているため、`000`〜`022` のシェルなら `umask` 指定なしで `status` と `apply` を実行できる。配布後のパーミッションも照合する。

#### マシンごとの出し分け

- 私用と会社用の区別、Mac の用途、VM の判定は `home/.chezmoi.toml.tmpl` の `[data]` で分ける。使う値は `is_private_machine`、`mac_role`、`agent_vm`、`cloud_dev` である。意味と決め方は `README.md` の「マシンごとの設定」にある。新しいフラグやホスト名の判定を足す前に、これらで足りるかを確かめる。
- テンプレートでは `dig "is_private_machine" false .` のように既定値を付けて読む。`chezmoi init` を流し直していない機械では値が未設定の場合がある。

#### ディレクトリ構造

- **`.chezmoiroot`**: リポジトリルートの `.chezmoiroot` に `home` と記載している。
  - chezmoi source state は `${projectRoot}/home/` 配下に格納する。
  - `.chezmoi.sourceDir` → `${projectRoot}/home/`
  - `.chezmoi.workingTree` → `${projectRoot}/`（リポジトリルート、不変）
  - リポジトリルートにあるファイル（`package.json` 等）を参照するテンプレートでは `workingTree` を使用する。

#### このプロジェクト独自のルール

- **グローバル設定**: `${projectRoot}/home/dot_claude/CLAUDE.md` → `~/.claude/CLAUDE.md`。変更する場合はソースを編集してから `chezmoi apply` を実行する。
- **Settings.json 分割管理**: `home/.chezmoiscripts/run_onchange_update-settings-json.sh.tmpl` で `jq` 統合する。
  - 対象（`home/dot_claude/`）: `.settings.base.json.tmpl`、`.settings.permissions.json`、`.settings.hooks.json.tmpl`。
  - **重要**: hooks の変更は `.settings.hooks.json.tmpl` を編集し、`chezmoi apply` を実行する。
  - `enabledPlugins` は `claude plugin` CLI が管理しており、`settings.json` 更新時に保持される。
- **`~/.claude.json` 自動管理**: `package.json` の `dependencies` からバージョンを読み取り、`jq` でマージする。
- **プラグイン管理**: `home/.chezmoidata/claude_plugins.yaml` で宣言的に管理し、`chezmoi apply` で自動インストールと削除を行う。
- **グローバル textlint**: `home/dot_config/textlint/`（`package.json` + `dot_textlintrc.json`）→ `~/.config/textlint/`。`apply` 末尾で `home/.chezmoiscripts/run_after_10-install-textlint-deps.sh.tmpl` が動く。`bun install --frozen-lockfile --ignore-scripts` を実行し、`bun.lock` を追跡する。ここで実行するのはサードパーティの `preset-japanese` のみであり、`tanteki` の独自ルール 2 本は `japanese-check` の `check --profile` に含まれる。`~/.local/bin/textlint-global` ラッパーにより、どこからでも同一設定で実行できる（`--text "..."` または `-` で標準入力）。ルールを追加する場合は `package.json` と `dot_textlintrc.json` を編集し、`chezmoi apply` を実行する。
- **`japanese-check` の実行制約**: `japanese-check check --profile caller <file>` は 1 回の実行につき 1 ファイルのみ受け付ける。複数ファイルを並べるとエラーになるため、既存文書の改稿時は `--source <変更前ファイル>` を添えて 1 ファイルずつ実行する。
- **formal-check のランタイム**: `home/dot_config/formal-check/` を `~/.config/formal-check/` へ配置する。`package.json` と `bun.lock` で `z3-solver` を管理する。`home/.chezmoiscripts/run_after_10-install-formal-check-deps.sh.tmpl` が依存を導入する。`bun install --frozen-lockfile --ignore-scripts` を実行し、成功時に `.install-state` を出力する。`tla2tools.jar` は `home/.chezmoiexternal.toml.tmpl` の external として管理する。状態の読み込みは `.skills/formal-check/scripts/lib/runtime.mjs` が行う。
- **GitHub の共通管理（gh-infra）**: 自分の repository 群で共通にする GitHub の設定と配布ファイルは `infra/github/` の gh-infra manifest で宣言する。配るファイルの原本は dotfiles 内に置き、`source` で参照する。apply は master の作業ツリーで実行する。詳細は `infra/github/README.md` にある。
- **`ja-check-keep` の注記**: 理由の末尾に `shiori: JA-<番号>` を付与する（番号は台帳の最大値の次）。同じ番号を `.config/shiori/registry.json` へ `kind: intentional` で登録する。CI の「Lint」ワークフローにある shiori ステップは、台帳に存在しない番号や文書から消えた番号をエラーにする。記述例には実在する番号を書かない（ADR-0048）。

### Claude Code & Agent Skills Management

- **手作りスキル**: `${projectRoot}/.skills/` で一元管理し、`chezmoi apply` で `rsync` 同期する。同期先は `~/.claude/skills/`、`~/.codex/skills/`、`~/.gemini/config/skills/` である。
  - `rsync` は run script が実行するため、`chezmoi apply <path>` では反映されない。スキル変更後は引数なしの `chezmoi apply` を実行する。
  - 自作 CLI や MCP ツールの手順を `.skills/<name>/SKILL.md` へ書くときは、実装コードと入出力仕様を照合する。サブコマンド名、enum 値、入出力フィールド名、境界文字列の一致を確認し、コミット前に `textlint-global` と `bun run format:check` を通す。
  - スキルを新規追加する PR では、`home/dot_claude/skill-approvals.md` の `## Self-made` 末尾にも `- [x] <name>` を追加する。追加し忘れると、マージ後の `apply` が本体の作業ツリーへこの行を追記してしまい、それだけのための別 PR が必要になる。
  - スキルを追加・改名・削除する PR では、`home/dot_codex/AGENTS.md` の「スキルの選び方」も直す。Codex は description をモデルに見せず、この表で選ぶ。表と `.skills` のずれは `tests/codex-skill-table.test.mjs` が落とす。
- **外部スキル**: `home/dot_apm/apm.yml` で宣言的に管理し、APM（`apm install -g`）で導入する。`apm.lock.yaml` で追跡し、手作りスキルとの共存は `rsync` の除外設定で維持する。
  - 追加や削除は `home/dot_apm/apm.yml` を編集して `chezmoi apply` を実行する（検索は `apm search <query>`）。

### Claude Code Mods

- **ソース**: `mods/<name>/`（Mod のそのままの構成。名前は `^[a-z0-9][a-z0-9._-]*$` とし、違反すると `apply` が停止する）。対象 Mod 一覧は `home/.chezmoitemplates/claude-mod-names` で管理する。配布先は `home/.chezmoitemplates/claude-mods-dir` の 1 か所のみで管理する。
- **配布**: 引数なしの `chezmoi apply` で `home/.chezmoiscripts/run_after_sync-mods.sh.tmpl` が動く。`~/.claude/mods/` へ `rsync` 同期し（テスト除外）、`env.CLAUDE_CODE_PLUGIN_DIRS` を自動生成する。
- **開発と検証**: 開発中は `claude --plugin-dir mods/<name>` でホットリロードする。検証は必ず `claude plugin validate|test mods/<name>` で行う。`mods/<name>` 配下のテストは `claude-code/testing` を import するため、`bun test` や `node --test` では失敗する。CI は Mod を検証しない。
- **`workflow-band` の見た目**: `workflow-band-preview` でセッションなしに帯を描画できる（引数なしは状態一覧、`--live` は現在の workflow dir）。配備前は `bun mods/workflow-band/preview.ts` を実行する。

### Hooks Development

- 配置の成功と読み込みは分けて検証する。既存 hook の本体変更は次の呼び出しから反映されるが、新規登録や agent 定義の変更は新規セッションで確認する。
- フック（`~/.claude/hooks/`）は `bun` で絶対パス実行する（`bun ~/.claude/hooks/implementations/*.ts`）。
- **パッケージ管理**:
  - 依存の定義: `home/dot_claude/package.json`（bun workspace パッケージ）
  - 開発時は `bun install` で `home/dot_claude/node_modules/` へ、デプロイ後は `chezmoi apply` で `~/.claude/` へ導入する。
  - 依存パッケージの追加は `home/dot_claude/package.json` 編集 → `bun install` → `chezmoi apply` の順で行う。

### テストとコミットの実行（Antigravity / PTY 環境）

- Antigravity 等の仮想 PTY を持つ実行環境では `tests/prompt-auth-status.test.mjs` の `zsh -i` が制御端末待ちでハングする。全単体テストは `setsid -w bun run test < /dev/null` で実行し、コミットも `setsid -w git commit ... < /dev/null` を使う。
- 単体テストを個別に再実行する場合は素の `node --test` を避け、`scripts/run-unit-tests.mjs` を経由させる。`CLAUDE_TEST_FORBID_GIT=1 setsid -w node scripts/run-unit-tests.mjs <file> < /dev/null` で実行する。これで `home/dot_claude/hooks/tests/preload-test-env.mjs` と `safe-chain-fastpath` の経路が揃う。
- `japanese-check` 等の重い処理と全単体テストを並列実行すると PTY 系テストが競合失敗するため、全単体テストは単独で実行する。
- `npm run test:agent-vm` は `umask 002` 下だと作成ファイルが `0664` になり期待値 `0644` と不一致になる。実行時は `(umask 022 && setsid -w npm run test:agent-vm < /dev/null)` を使う。
- `antigravity-cli-daemon.service` の cgroup 配下で実行すると `tests/rc-sync.test.mjs` が `--no-block` 分岐に入り失敗することがある。CI 上の回帰と混同しない。`pre-commit` 等を別スコープで通す場合は `systemd-run --user --scope --quiet setsid -w <コマンド> < /dev/null` を使う。
