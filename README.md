# dotfiles

depends on [chezmoi](https://github.com/twpayne/chezmoi) (`>= 2.73.2`, pinned in [`home/.chezmoiversion`](home/.chezmoiversion))

開発ルールと詳細手順は [`CLAUDE.md`](CLAUDE.md) を参照する。
ソースルートは [`.chezmoiroot`](.chezmoiroot) により [`home/`](home/) 配下へ置いている。

## How to use (for me)

### macOS / Linux

1. SSH エージェントを有効にする。private の external（`private-skills`、`quipu`、`casm`、`self-memory`）は apply 序盤に `git@github.com:` から clone する（[`home/.chezmoiexternal.toml.tmpl`](home/.chezmoiexternal.toml.tmpl)）。
   - macOS で 1Password の鍵を使う場合は、公式サイトから 1Password を導入してサインインする。設定から「開発者」の「SSH エージェントを使用」をオンにする（鍵ファイルなら `ssh-add`）。
   - 忘れても macOS では apply 冒頭の [`home/.chezmoiscripts/run_before_20-check-ssh-agent-darwin.sh.tmpl`](home/.chezmoiscripts/run_before_20-check-ssh-agent-darwin.sh.tmpl) がオンになるまで待機し、`SSH_AUTH_SOCK` をつなぐ。
2. [chezmoi](https://www.chezmoi.io/install/) の導入と初回 apply をまとめて実行し、完了後に新しいログインシェルへ切り替える。

   ```sh
   sh -c "$(curl -fsLS get.chezmoi.io)" -- -b "$HOME/.local/bin" init --apply berlysia && exec "$SHELL" -l
   ```

   - 事前の `export PATH=...` は不要である。apply 中は [`home/.chezmoitemplates/script-path.sh`](home/.chezmoitemplates/script-path.sh) が `$PATH` を補う。完了後は `exec "$SHELL" -l` で配置済みの設定を読み込む。
   - macOS は Command Line Tools で足り、Xcode 本体は不要である（ダイアログでは「インストール」を選ぶ）。
   - GitHub Codespaces では [`install.sh`](install.sh) から自動でセットアップされる（[`docs/cloud-dev.md`](docs/cloud-dev.md)）。

### Windows

1. `winget install twpayne.chezmoi`
2. PowerShell で `Set-ExecutionPolicy -ExecutionPolicy ByPass -Scope Process` を実行する。
3. `chezmoi init --apply berlysia`

### マシンごとの設定

マシンによって変わる値は [`home/.chezmoi.toml.tmpl`](home/.chezmoi.toml.tmpl) の `[data]` だけで決める。新しい判定を作らず、既存の値を使う。

| 値                        | 意味                                                           | 決め方                                |
| ------------------------- | -------------------------------------------------------------- | ------------------------------------- |
| `is_private_machine`      | 私用の機械なら `true`。会社の機械などは `false`                | `chezmoi init` が聞く                 |
| `mac_role`                | Mac の用途（`desktop` / `server`）                             | macOS で `chezmoi init` が聞く        |
| `casm_hub_max_concurrent` | casm の hub が同時に動かすスレッドの数（`0` は casm の既定値） | 私用の macOS で `chezmoi init` が聞く |
| `agent_vm`                | `agent-vm` の中なら `true`                                     | 自動                                  |
| `cloud_dev`               | クラウドの開発機の種類（`vm` / `codespaces`、それ以外は空）    | 自動                                  |

- 質問は `chezmoi init` のたびに出る（初回既定値は `is_private_machine` が `false`、`mac_role` が `desktop`）。VM とクラウドの開発機では `is_private_machine` を聞かず `false` にする。
- 旧名 `only_private` のままの私用機では `apply` が止まるため、`chezmoi init` を流し直す。確認は `chezmoi data`、参照箇所は `git grep <値の名前> -- home` を使う。
- `is_private_machine` が `true` の macOS には `private_casks`（`tailscale-app`、Dropbox、OrbStack）が入る。tailnet への参加は手作業で行う（[`docs/tailnet-ssh.md`](docs/tailnet-ssh.md)）。
- `mac_role` が `server` の Mac には `desktop_casks`（Slack 等）を入れない。CLI とブラウザはどちらにも入る。
- `is_private_machine` が `true` で `mac_role` が `server` の Mac では、gh-auth の agent が GUI ログインなしで動く。SSH 経由の承認は Mac ごとに 1 回 `OP_BIOMETRIC_UNLOCK_ENABLED=false op account add` を実行する。アプリ承認には 1Password の CLI 連携をオンにする（[ADR-0077](docs/decisions/0077-gh-auth-token-reach.md) の K8）。

## Notes & Guides

- `$PATH` に `~/.local/bin` と `~/.local/.bin` を追加する（[`home/dot_shell_common/path.sh`](home/dot_shell_common/path.sh)）。自作 CLI の一覧は `dotfiles tools` で確認できる。
- 配置後の人のシェルでは `chezmoi apply`、`update`、`init` の失敗（stderr の末尾）を `dotfiles-feedback` へ自動送信する（[`home/dot_shell_common/apply_report.sh`](home/dot_shell_common/apply_report.sh)）。初回も記録する場合は `chezmoi init berlysia` の後に次を実行する。
  - `bash ~/.local/share/chezmoi/home/dot_local/bin/executable_dotfiles-apply-report run apply`

主要なガイド:

- [`home/dot_shell_common/README.md`](home/dot_shell_common/README.md) — zsh と bash の共通レイヤー、PATH 優先順位、`safe-chain`、起動時チェック
- [`WINDOWS.md`](WINDOWS.md) — Windows と WSL の SSH Agent、Windows Terminal Preview 通知（OSC 777）
- [`docs/tailnet-ssh.md`](docs/tailnet-ssh.md) — Tailscale 経由の SSH と端末ローカルの鍵管理
- [`docs/ssh-route.md`](docs/ssh-route.md) — git の SSH 認証と署名の振り分け
- [`docs/codex-config.md`](docs/codex-config.md) — `~/.codex/config.toml` の 3 層合成
- [`docs/agent-vm.md`](docs/agent-vm.md) — OrbStack の隔離マシン上で Claude と Codex を動かす `agent-vm`
- [`docs/cloud-dev.md`](docs/cloud-dev.md) — Oracle Cloud VM と GitHub Codespaces での利用
- [`docs/llm-gateway-sessions.md`](docs/llm-gateway-sessions.md) — LLM gateway 経由での Claude Code 利用
- [`docs/repository-settings.md`](docs/repository-settings.md) — GitHub リポジトリ設定の記録

## What Gets Set Up

- **OS パッケージ**: [`home/.chezmoidata/packages.yaml`](home/.chezmoidata/packages.yaml)（macOS は Homebrew、Linux は `apt`、Windows は `winget`）
- **`mise` 管理ツール**: [`home/dot_config/mise/config.toml`](home/dot_config/mise/config.toml) と [`home/dot_config/mise/conf.d/`](home/dot_config/mise/conf.d/)。ランタイム、開発 CLI、AI CLI 等を導入する。
- **coding agent CLI**: `claude` と `agy` を macOS と Linux で `~/.local/bin` へ導入する。パッケージ導入スクリプトが未導入時のみ実行する（Windows は対象外）。
- **シェルと自作 CLI**: zsh と bash の共通設定（`USE_STARSHIP=1` で Starship へ切替可）、[`home/dot_local/bin/`](home/dot_local/bin/)
- **WSL 専用**: `wsl2-ssh-agent`（[`home/.chezmoiexternal.toml.tmpl`](home/.chezmoiexternal.toml.tmpl)）、`wsl-notify-send`、`ssh-route`
- **補助ランタイム**: hooks 依存、`textlint`、`japanese-check`、`formal-check` 等を `run_after_10-*` スクリプトで導入する（詳細は [`CLAUDE.md`](CLAUDE.md)）

## Local CI

[`.mise.toml`](.mise.toml) で固定した `actrun` と `shellcheck` を使う（`packageManager` は `bun`）。`mise` が有効でないシェルでは `mise exec -- ...` を付ける。

```bash
mise install
bun run ci:local          # すべて（個別: ci:local:typescript / ci:local:codex / ci:local:lint）
bun run lint:shell        # actrun は jdx/mise-action 非対応のため ShellCheck は直接実行
```

`ci:local:codex` と `ci:local:shell` はどちらも [`.github/workflows/ci-lint.yml`](.github/workflows/ci-lint.yml) を実行する。

## GitHub Environments

[`.github/workflows/claude.yml`](.github/workflows/claude.yml) は `claude-manual` 環境のシークレット `CLAUDE_CODE_OAUTH_TOKEN` を使う（リポジトリ共通のシークレットは使わない）。無人自動化する場合は承認と待機タイマーを無効のままにする。

## Claude Code Configuration

設定、フック、スキル、Mod の運用規約は [`CLAUDE.md`](CLAUDE.md) を参照する。

- **指針とルール**: [`home/dot_claude/CLAUDE.md`](home/dot_claude/CLAUDE.md)、[`home/dot_claude/rules/`](home/dot_claude/rules/)
- **フックと権限**: [`home/dot_claude/hooks/README.md`](home/dot_claude/hooks/README.md)、[`home/dot_claude/README-permissions.md`](home/dot_claude/README-permissions.md)
- **設定ファイルの生成（非 Windows）**:
  - `~/.claude/settings.json`: [`home/.chezmoiscripts/run_onchange_update-settings-json.sh.tmpl`](home/.chezmoiscripts/run_onchange_update-settings-json.sh.tmpl) で生成する。`.settings.base.json.tmpl` 等 3 ファイルと [`home/dot_claude/skill-approvals.md`](home/dot_claude/skill-approvals.md) を統合する。
  - `~/.claude.json`: [`home/.chezmoiscripts/run_onchange_update-claude-json.sh.tmpl`](home/.chezmoiscripts/run_onchange_update-claude-json.sh.tmpl) が [`package.json`](package.json) の MCP バージョン等をマージする（Web 本文と文書取得には `readability` と `ctx7` の CLI を使う）。
- **スキルと Mod（非 Windows）**: 手作りスキルは [`.skills/`](.skills/)、外部スキルは [`home/dot_apm/apm.yml`](home/dot_apm/apm.yml)、Mod は [`mods/`](mods/) で管理する。
- **プラグイン（非 Windows）**: [`home/.chezmoidata/claude_plugins.yaml`](home/.chezmoidata/claude_plugins.yaml) で宣言する。差分確認には `~/.claude/scripts/show-missing-plugins.sh` と `sync-enabled-plugins.sh` を使う。
- **許可ログの分析**: [`home/dot_claude/scripts/update-auto-approve.ts`](home/dot_claude/scripts/update-auto-approve.ts) で `~/.claude/logs/decisions.jsonl` を分析できる。改善手順は [`.skills/update-auto-approve/SKILL.md`](.skills/update-auto-approve/SKILL.md) を参照する。

### Using Skills in Remote / Web Projects

他プロジェクトの Claude Code on the web などリモート環境からスキルとルールを使う場合は、対象プロジェクトで次を実行する。

```bash
curl -fsSL https://raw.githubusercontent.com/berlysia/dotfiles/master/scripts/setup-claude-skills.sh | bash
```

[`scripts/setup-claude-skills.sh`](scripts/setup-claude-skills.sh) は `.claude/settings.json` に `SessionStart` フック（[`scripts/install-skills.sh`](scripts/install-skills.sh)）を追加する。
`scripts/install-skills.sh` は `CLAUDE_CODE_REMOTE` 設定時のみ動く。`.skills/` を `~/.claude/skills/` へ、`home/dot_claude/rules/` を `~/.claude/rules/` へコピーし、ローカル CLI 環境ではスキップする。
