# dotfiles

depends on [chezmoi](https://github.com/twpayne/chezmoi) (`>= 2.73.2`, pinned in [`home/.chezmoiversion`](home/.chezmoiversion))

設計方針は [`CONCEPT.md`](CONCEPT.md) を参照する。
このリポジトリでの開発ルールや詳細手順は [`CLAUDE.md`](CLAUDE.md) を参照する。

## How to use (for me)

1. [install chezmoi](https://www.chezmoi.io/install/)
   - `sh -c "$(curl -fsLS get.chezmoi.io)" -- -b $HOME/.local/bin`
   - `winget install twpayne.chezmoi`
2. if you are in PowerShell, `Set-ExecutionPolicy -ExecutionPolicy ByPass -Scope Process`
3. 他の作業より先に、今のシェルの `$PATH` を通す（macOS / Linux）。初回のシェルには `~/.local/bin` も Homebrew もまだ無い。
   - `export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"`
4. 続けて SSH エージェントを使える状態にする（macOS / Linux）。private の external（`private-skills`、`quipu`、`casm`、`self-memory`）は apply の早い段階で `git@github.com:` から clone する（[`home/.chezmoiexternal.toml.tmpl`](home/.chezmoiexternal.toml.tmpl)）。
   - macOS で 1Password の鍵を使う場合は、1Password を公式サイトから入れてサインインし、設定 →「開発者」→「SSH エージェントを使用」をオンにする。apply が Homebrew で 1Password を入れるのは external の clone より後なので、ここで先に入れる。このスイッチはアプリ内に保存され、chezmoi では管理できない。
   - 鍵ファイルを使う場合は、GitHub に登録した鍵を `ssh-add` する。
   - 忘れても、macOS では apply の冒頭（[`run_before_20-check-ssh-agent-darwin`](home/.chezmoiscripts/run_before_20-check-ssh-agent-darwin.sh.tmpl)）が、未 clone の external があって agent に鍵が無いときに止まり、オンにするまで待つ。1Password の agent を見つけたら、clone に使う `SSH_AUTH_SOCK` をそこへつなぐ（ログイン後は [`home/dot_shell_common/darwin.sh`](home/dot_shell_common/darwin.sh) の LaunchAgent が同じことをする）。
5. `chezmoi init --apply berlysia`
   - run script は 3. を忘れても自分で `~/.local/bin` と Homebrew を `$PATH` に補う（[`home/.chezmoitemplates/script-path.sh`](home/.chezmoitemplates/script-path.sh)）。apply が補った場合は最後に `exec "$SHELL" -l` を促すので、開き直してから作業を続ける。

### マシンごとの設定

マシンによって変わる値は [`home/.chezmoi.toml.tmpl`](home/.chezmoi.toml.tmpl) の `[data]` だけで決める。「私用か」「サーバか」「VM か」で動作を分けるときは、新しい判定を作らずにここの値を使う。

| 値                   | 意味                                                        | 決め方                         |
| -------------------- | ----------------------------------------------------------- | ------------------------------ |
| `is_private_machine` | 私用の機械なら `true`。会社の機械などは `false`             | `chezmoi init` が聞く          |
| `mac_role`           | Mac の用途（`desktop` / `server`）                          | macOS で `chezmoi init` が聞く |
| `agent_vm`           | `agent-vm` の中なら `true`                                  | 自動                           |
| `cloud_dev`          | クラウドの開発機の種類（`vm` / `codespaces`、それ以外は空） | 自動                           |

- 質問は `chezmoi init` のたびに出る。前回の答えが既定値で、変えるときは `chezmoi init` を流し直す。初回の既定値は `is_private_machine` が `false`、`mac_role` が `desktop` である。VM とクラウドの開発機では `is_private_machine` を聞かず `false` にする。
- `is_private_machine` の旧名は `only_private` である。旧名のままの私用の機械では `apply` が止まるので、`chezmoi init` を流し直す。旧名の値が質問の既定値になる。
- 今の値は `chezmoi data`、使っている場所は `git grep <値の名前> -- home` で分かる。
- `is_private_machine` が `true` の macOS には、`packages.yaml` の `private_casks`（Tailscale のスタンドアロン版 `tailscale-app`、Dropbox、OrbStack）も入る。tailnet への参加（アプリでのサインイン）は手作業で行う（[`docs/tailnet-ssh.md`](docs/tailnet-ssh.md)）。
- `is_private_machine` が `true` で `mac_role` が `server` の Mac では、gh-auth の agent と共有の MCP サーバーが GUI ログインなしで動く。1Password の承認は、Mac を直接使っていればアプリに、SSH 経由なら端末に出る。端末で承認するには、Mac ごとに 1 回 `OP_BIOMETRIC_UNLOCK_ENABLED=false op account add` を実行する。アプリで承認するには、1Password の設定で CLI 連携をオンにする（[ADR-0077](docs/decisions/0077-gh-auth-token-reach.md) の K8）。
- `mac_role` が `server` の Mac には、`packages.yaml` の `desktop_casks`（Slack などのチャットアプリ）を入れない。CLI とブラウザはどちらにも入る。

### 初回の前提

- **macOS**: Xcode 本体は不要で、Command Line Tools で足りる。`chezmoi init` の `git` や Homebrew のインストーラが導入を求めたら、ダイアログでは「Xcode を入手」ではなく「インストール」を選ぶ。
  - 例外として、bottle が無い環境（Intel Mac など）では `terminal-notifier` と `mas` がソースからビルドになり、Xcode 本体を要求する。

chezmoi のソースルートは [`.chezmoiroot`](.chezmoiroot) により [`home/`](home/) 配下へ置いている。
GitHub Codespaces ではリポジトリルートの [`install.sh`](install.sh) から自動的にセットアップされる（詳細は [`docs/cloud-dev.md`](docs/cloud-dev.md)）。

## Notes & Guides

- `~/.local/bin` と `~/.local/.bin` が `$PATH` に追加される（[`home/dot_shell_common/path.sh`](home/dot_shell_common/path.sh)）。
- 配置後の自作 CLI や管理スクリプトの一覧は `dotfiles tools` で確認できる。
- 配置後の人のシェルでは、`chezmoi apply`・`update`・`init` の失敗を `dotfiles-feedback` に自動で送る（[`home/dot_shell_common/apply_report.sh`](home/dot_shell_common/apply_report.sh)）。
  - 送るのは stderr の末尾である。送れない間は手元に溜め、`dotfiles-feedback` が使えるようになった後の最初のシェルで送る。
  - 初回の apply も記録するには、`chezmoi init berlysia` の後に次のコマンドで apply する。
    - `bash ~/.local/share/chezmoi/home/dot_local/bin/executable_dotfiles-apply-report run apply`

主要な仕組みごとの詳細手順は次のドキュメントを参照する。

- [`home/dot_shell_common/README.md`](home/dot_shell_common/README.md) — zsh / bash 共通レイヤー、PATH 優先順位、`safe-chain`、起動時チェック
- [`WINDOWS.md`](WINDOWS.md) — Windows + WSL の SSH Agent と Windows Terminal Preview 通知（OSC 777）
- [`docs/tailnet-ssh.md`](docs/tailnet-ssh.md) — Tailscale 経由の SSH と端末ローカル鍵管理
- [`docs/ssh-route.md`](docs/ssh-route.md) — git の SSH 認証の振り分け（WSL と、サーバとして使う私用の Mac）、WSL での署名の振り分け
- [`docs/codex-config.md`](docs/codex-config.md) — `~/.codex/config.toml` の 3 層合成
- [`docs/agent-vm.md`](docs/agent-vm.md) — macOS で OrbStack の隔離マシン上に Claude / Codex を動かす `agent-vm`
- [`docs/cloud-dev.md`](docs/cloud-dev.md) — Oracle Cloud VM と GitHub Codespaces での利用
- [`docs/llm-gateway-sessions.md`](docs/llm-gateway-sessions.md) — LLM gateway 経由での Claude Code 利用
- [`docs/repository-settings.md`](docs/repository-settings.md) — GitHub リポジトリ設定の記録

## What Gets Set Up

OS パッケージと `mise` 管理ツール、シェル環境、各種外部ツールを `chezmoi apply` で構成する。

- **OS パッケージ**（[`home/.chezmoidata/packages.yaml`](home/.chezmoidata/packages.yaml)）:
  - macOS: Homebrew（`bat`, `fd`, `ripgrep`, `jq`, `ghq`, `age`, `shellcheck`, 1Password 等。私用の機械には OrbStack なども）と Starship。`mise` は公式インストーラで入れる
  - Linux: `apt`（`bat`, `fd-find`, `ripgrep`, `jq`, `gh`, `zsh`, `age`, `shellcheck` 等）、公式インストーラ経由の `mise`、Starship
  - Windows: `winget`（Git, VSCode, PowerShell, Windows Terminal Preview, `ripgrep`, `bat`, `fzf`, `jq`, `gh`, `mise` 等）
- **`mise` 管理ツール**（[`home/dot_config/mise/config.toml`](home/dot_config/mise/config.toml) / [`home/dot_config/mise/conf.d/`](home/dot_config/mise/conf.d/)）:
  - ランタイム・パッケージマネージャ: `bun`, `node`, `npm`, `pnpm`, `yarn`, `deno`, `python`, `uv`（ホスト専用設定に `go`, `rust`）
  - CLI・開発/セキュリティツール: `direnv`, `fzf`, `gh`, `gitleaks`, `safe-chain`（`~/.safe-chain/shims` を自動生成）, `apm`, `yq`, `shfmt`, `hyperfine`, `duckdb`, `ast-grep`, `gomi`, `claude-recall` 等
  - AI CLI: `codex`, `gemini-api-cli` 等
- **coding agent CLI**: `claude`（Claude Code）と `agy`（Antigravity CLI）は、macOS と Linux のパッケージ導入スクリプトが公式インストーラで `~/.local/bin` に入れる（未導入のときだけ）。Windows では入れない。
- **シェル環境**: zsh / bash 共通設定、カスタムプロンプト（`USE_STARSHIP=1` で Starship へ切替可能）、[`home/dot_local/bin/`](home/dot_local/bin/) 配下の自作 CLI 群
- **WSL 専用**: `wsl2-ssh-agent`（[`home/.chezmoiexternal.toml.tmpl`](home/.chezmoiexternal.toml.tmpl)）、`wsl-notify-send`（[`home/.chezmoiscripts/run_onchange_install-wsl-notify-send.sh.tmpl`](home/.chezmoiscripts/run_onchange_install-wsl-notify-send.sh.tmpl)）、`ssh-route`
- **補助ランタイム**: Claude hooks 依存、グローバル `textlint`、`japanese-check`、`formal-check`（Z3 / TLA+）などの依存を `run_after_10-*` スクリプトで導入する（詳細は [`CLAUDE.md`](CLAUDE.md)）

## Local CI

Local workflow verification uses `actrun` and pinned `shellcheck`, managed by this project's [`.mise.toml`](.mise.toml) (`packageManager` is `bun`).

```bash
mise install
bun run ci:local
bun run ci:local:typescript
bun run ci:local:codex
bun run ci:local:lint
```

`ci:local:codex` と `ci:local:shell` はどちらも [`.github/workflows/ci-lint.yml`](.github/workflows/ci-lint.yml) を実行する。
`actrun` は `jdx/mise-action` を実行できないため、ShellCheck の検証は `bun run lint:shell` で直接実行する。
If your shell is not activated by `mise`, run commands through `mise exec -- ...` instead.

## GitHub Environments

Claude workflow uses an environment-scoped secret instead of a repository-wide secret.

- `claude-manual`: used by [`.github/workflows/claude.yml`](.github/workflows/claude.yml)

Add `CLAUDE_CODE_OAUTH_TOKEN` to `claude-manual`.
If you want unattended automation, leave approvals and wait timers disabled.

## Claude Code Configuration

このリポジトリでは Claude Code 向けの設定・フック・スキル・Mod をまとめて管理している。

- **グローバル指針**: [`home/dot_claude/CLAUDE.md`](home/dot_claude/CLAUDE.md)（`~/.claude/CLAUDE.md` へ配置）
- **開発ルール**: [`home/dot_claude/rules/`](home/dot_claude/rules/)（`workflow.md`, `code-quality.md`, `developer-experience.md`, `external-review.md`, `model-offloading.md`, `adr.md`, `autonomous-lane.md`）
- **フック・権限モデル**: 詳細は [`home/dot_claude/hooks/README.md`](home/dot_claude/hooks/README.md) と [`home/dot_claude/README-permissions.md`](home/dot_claude/README-permissions.md) を参照する

### Settings.json Split Management

`~/.claude/settings.json` は次の 3 ファイルを [`home/.chezmoiscripts/run_onchange_update-settings-json.sh.tmpl`](home/.chezmoiscripts/run_onchange_update-settings-json.sh.tmpl) で統合して生成する（非 Windows）。

- [`home/dot_claude/.settings.base.json.tmpl`](home/dot_claude/.settings.base.json.tmpl): 基本設定（`statusLine`, `alwaysThinkingEnabled`, `language`, `defaultMode`, `skillOverrides`, `env` 等）
- [`home/dot_claude/.settings.permissions.json`](home/dot_claude/.settings.permissions.json): 権限設定（[`home/dot_claude/skill-approvals.md`](home/dot_claude/skill-approvals.md) から計算した `Skill(...)` 許可も自動統合される）
- [`home/dot_claude/.settings.hooks.json.tmpl`](home/dot_claude/.settings.hooks.json.tmpl): フック設定（`chezmoi` 変数で展開し、計測用ラッパーを付与する）

`enabledPlugins` やテンプレート外の既存キーはマージ時に保持される。
運用上の注意は [`CLAUDE.md`](CLAUDE.md) を参照する。

### `~/.claude.json` Automatic Management

`~/.claude.json` は [`home/.chezmoiscripts/run_onchange_update-claude-json.sh.tmpl`](home/.chezmoiscripts/run_onchange_update-claude-json.sh.tmpl) で自動マージする（非 Windows）。

- MCP サーバーのバージョンはルート [`package.json`](package.json)（`chrome-devtools-mcp`, `@playwright/mcp`, `@upstash/context7-mcp`）と [`home/dot_claude/package.json`](home/dot_claude/package.json)（`@mizchi/readability`）の `dependencies` から読み取る。
- `mcpServers`、`installMethod`、`preferredNotifChannel`（WSL は `ghostty`、それ以外は `terminal_bell`）、`defaultMode` を更新し、その他の既存キーは保持する。
- macOS で [`home/.chezmoidata/mcp.toml`](home/.chezmoidata/mcp.toml) の `shared_mode = true` が有効な場合、`readability` と `context7` はローカル SSE エンドポイント向けに設定される。
- 更新時は一時バックアップを作成し、`mcpServers` の差分を表示する。

### Skills Management

スキルは次の層で管理し、`chezmoi apply`（引数なし、非 Windows）で同期する。

- **手作りスキル（[`.skills/`](.skills/)）**: [`home/.chezmoiscripts/run_after_sync-skills.sh.tmpl`](home/.chezmoiscripts/run_after_sync-skills.sh.tmpl) が `~/.claude/skills/`・`~/.codex/skills/`・`~/.gemini/config/skills/` の 3 箇所へ `rsync` 同期する（private-skills・quipu 由来も併せて配置する）。
- **外部スキル（[`home/dot_apm/apm.yml`](home/dot_apm/apm.yml)）**: [`home/.chezmoiscripts/run_after_10-install-apm-skills.sh.tmpl`](home/.chezmoiscripts/run_after_10-install-apm-skills.sh.tmpl) が `apm install -g` で導入し、`~/.apm/apm.lock.yaml` で追跡する。
- **スキル許可管理**: [`home/dot_claude/skill-approvals.md`](home/dot_claude/skill-approvals.md) のチェック済み項目が `settings.json` の `permissions.allow` へ反映される（新規スキル追加時の手順は [`CLAUDE.md`](CLAUDE.md) を参照する）。

### Claude Code Mods (`mods/`)

Claude Code Mods のソースはリポジトリルートの [`mods/`](mods/) で管理している。
引数なしの `chezmoi apply`（非 Windows）で [`home/.chezmoiscripts/run_after_sync-mods.sh.tmpl`](home/.chezmoiscripts/run_after_sync-mods.sh.tmpl) が `~/.claude/mods/` へ `rsync` 同期し（テストファイルは除外）、`settings.json` の `env.CLAUDE_CODE_PLUGIN_DIRS` を自動生成する。
対象 Mod 一覧の定義と開発・検証手順（`claude --plugin-dir`、`claude plugin validate|test`、`workflow-band-preview`）は [`CLAUDE.md`](CLAUDE.md) を参照する。

### Plugin Management

Plugins and marketplaces are declared in [`home/.chezmoidata/claude_plugins.yaml`](home/.chezmoidata/claude_plugins.yaml).
`chezmoi apply` installs and removes them to match the declaration via [`home/.chezmoiscripts/run_onchange_install-claude-plugins-8.sh.tmpl`](home/.chezmoiscripts/run_onchange_install-claude-plugins-8.sh.tmpl) (non-Windows).

```bash
# Compare declared plugins (YAML) with the actual state of the claude CLI
~/.claude/scripts/show-missing-plugins.sh

# Print YAML generated from the installed plugins and diff it against the declaration
~/.claude/scripts/sync-enabled-plugins.sh
```

### Decision Log Analysis (`update-auto-approve.ts`)

[`home/dot_claude/scripts/update-auto-approve.ts`](home/dot_claude/scripts/update-auto-approve.ts) は `~/.claude/logs/decisions.jsonl` を分析し、リスク評価と対話レビュー（または安全なパターンの自動承認）で許可設定の更新を支援する。
`dot_claude/.settings.permissions.json` をカレントディレクトリ基準で読み書きするため、`home/` に移動して実行する。

```bash
cd home

# Preview changes without applying
bun dot_claude/scripts/update-auto-approve.ts --dry-run

# Analyze last 7 days with detailed summary
bun dot_claude/scripts/update-auto-approve.ts --dry-run --verbose --since 7d

# Interactive review (creates backup before updating)
bun dot_claude/scripts/update-auto-approve.ts

# Auto-approve low-risk patterns without interaction
bun dot_claude/scripts/update-auto-approve.ts --auto-approve-safe
```

ログ分析からルール・評価プロンプト・テストまで含めた改善手順は [`.skills/update-auto-approve/SKILL.md`](.skills/update-auto-approve/SKILL.md) を参照する。

### Using Skills in Remote / Web Projects

他のプロジェクトで Claude Code on the web などのリモート環境（`CLAUDE_CODE_REMOTE` が設定された環境）からこのリポジトリのスキルとルールを使う場合は、[`scripts/setup-claude-skills.sh`](scripts/setup-claude-skills.sh) を実行する。

```bash
cd /path/to/your/project
curl -fsSL https://raw.githubusercontent.com/berlysia/dotfiles/master/scripts/setup-claude-skills.sh | bash
```

このスクリプトは `.claude/settings.json` に `SessionStart` フック（[`scripts/install-skills.sh`](scripts/install-skills.sh) の実行）を追加する。
`scripts/install-skills.sh` は `CLAUDE_CODE_REMOTE` が設定されている場合のみ `.skills/` を `~/.claude/skills/` へ、`home/dot_claude/rules/` を `~/.claude/rules/` へコピーし、通常のローカル CLI 環境（chezmoi 管理）ではスキップする。
詳細は [`docs/external-usage.md`](docs/external-usage.md) を参照する。
