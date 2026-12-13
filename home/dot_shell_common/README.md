# Shell Common Configuration

This directory contains common shell configuration files that are shared between zsh and bash, along with a comprehensive testing suite.

## Structure

- `init.sh` is the common entry point for both shells. It detects the current shell and sources the other files in this directory (PATH, aliases, functions, environment variables, tool integrations, and per-OS settings).
- `test_suite.sh` is the testing and health check system. `core/` holds its engine (8 test categories), reporter, and validators, and `adapters/` holds the environment-specific adapters.
- `executable_doctor` is deployed as `doctor`, a thin wrapper around `test_suite.sh` that supplies default arguments.

- `human.sh` is read only by human shells. Besides aliases, it runs six start-up checks that print only when something needs attention:
  - `wslg_health.sh` warns when WSLg's compositor keeps crashing, which hides the keyring unlock dialog.
  - `keyring_health.sh` warns when the Secret Service does not answer within `KEYRING_HEALTH_TIMEOUT` seconds (default 1). It stays silent where there is no keyring.
  - `gh_auth_unlock.sh` reports the gh credential agents' status when `~/.config/gh-auth/config.json` sets `promptOnShellStart` to true; it does not prompt for input. The key keeps its old name so deployed configs need no migration.
  - `ssh_route_status.sh` (WSL and a server Mac) reports when the ssh-agent that git authenticates with holds no key, is stopped or does not answer within `SSH_ROUTE_STATUS_TIMEOUT` seconds (default 1). It uses the same `promptOnShellStart` switch. On WSL it asks `$XDG_RUNTIME_DIR/ssh-route/agent.sock` and stays silent over SSH when a forwarded agent holds a listed key; on a Mac it asks `$HOME/.cache/ssh-route/run/agent.sock`, never considers a forwarded agent, and names only `keys ssh unlock`. The OS is read once, when the file is loaded (`prompt/auth_status.sh` does the same, so a prompt starts no `uname`).
  - `mcp_launchd.sh` (a server Mac) registers the shared MCP servers with launchd when a reboot without a login on the screen left them out, and says so. It does nothing unless their plists under `~/Library/LaunchAgents` are limited to a Background session.
  - `macos_updates.sh` (macOS only) lists the updates macOS found in its last check, one per line, in a shell opened over SSH. It reads the saved result and never asks the network, so the list is as old as that check.
- `apply_report.sh` (also read only by human shells) defines a `chezmoi` function that runs `apply`, `update` and `init` through `~/.local/bin/dotfiles-apply-report`. It records chezmoi's stderr and sends a failed apply, error lines from an apply that succeeded, and syntax errors in the deployed start-up files (`bash -n` / `zsh -n`) to `dotfiles-feedback` without asking. Reports wait under `~/.local/state/dotfiles-apply-report/pending/` while `dotfiles-feedback` cannot run yet, and the next shell sends them in the background. `DOTFILES_APPLY_REPORT=0` turns it off for one command.
- The prompts (`prompt/bash.sh`, `~/.zsh/prompt.zsh`) also show the same states at the end of their first line, e.g. `gh:mine✓ org✗ pat✓ ssh✗` (✓ usable, ✗ closed or locked, ? stopped or not answering), through `prompt/auth_status.sh`. It uses the same `promptOnShellStart` switch. The ssh part asks the agent at every prompt, and reads ✓ when git can authenticate, including through a forwarded agent. The gh part starts bun, so it asks at most every 30 seconds, and again right after a command line that contains `keys gh`.
- Update checks (chezmoi and mise releases, dotfiles commits behind the remote) never make shell start wait. `updates/_common.sh` prints the results cached under `~/.cache/shell-updates/` and starts one detached `updates/worker.sh` for the checks whose interval (24 h, 24 h, 1 h) has passed; results appear at the next shell start.
- Over SSH into WSL, `init.sh` keeps a forwarded agent (`ssh -A`) instead of the Windows 1Password bridge, and records the bridge socket in `SHELL_SSH_AGENT_BRIDGE` when it uses the bridge. A shell on the bridge over SSH skips the automatic dotfiles fetch, because its 1Password approval would appear on the Windows screen where nobody is.

Use `git ls-files home/dot_shell_common` for the file list.

## Usage

### Entry Points & Load Order

1. **Linux `systemd --user` (`home/dot_config/environment.d/zz-dotfiles.conf.tmpl`)**: Deployed to `~/.config/environment.d/zz-dotfiles.conf` on non-VM Linux hosts (excluded on macOS, Windows, and `agent_vm`). Uses expanded absolute paths (no `~`, because `environment.d(5)` does not expand tilde) to provide `PATH`, `BASH_ENV`, `XDG_CONFIG_HOME`, `GOPATH`, and `PNPM_HOME`, without any `ai.env.sh` variables. Named `zz-dotfiles.conf` so it sorts after `/usr/lib/environment.d/99-environment.conf` (symlink to `/etc/environment`, which resets `PATH` without `${PATH}`) and `990-snapd.conf`. Assumes the user manager runs with default `~/.config`; custom `XDG_CONFIG_HOME` on the user manager is outside its scope.
2. **Non-login, non-interactive `bash -c` (`home/dot_shell_common/bash_env.sh`)**: Loaded via trusted absolute `BASH_ENV="${HOME}/.shell_common/bash_env.sh"` exported by `home/dot_shell_common/env.sh.tmpl` and Linux `environment.d`. Loads only `is_human.sh`, `env.sh`, `ai.env.sh` (when AI), `path.sh` + platform paths + `mise/shims`, `promote_to_path` wrapper precedence, and `functions.sh`—skipping `mise activate`, `tools.sh`, `wsl2-ssh-agent`, `human.sh`, and `init-posix.sh` so overhead stays ~1 ms, `set -u` safe, and silent on stdout/stderr. Guarded by non-exported `_SHELL_COMMON_INIT_PID` and `_SHELL_COMMON_BASH_ENV_PID` so already-initialized processes skip re-loading while narrowed-PATH child `bash -c` processes re-initialize.
3. **Login and interactive shells (`home/dot_shell_common/init.sh`, `home/dot_bashrc`, `home/dot_zshenv`)**: Login `bash -l` enters via `.bash_profile` -> `init.sh` (`_SHELL_COMMON_INIT_PID=$$`) -> `.bashrc`; non-login interactive `bash -i` enters `.bashrc` and sources `init.sh` when `_SHELL_COMMON_INIT_PID != $$`. On the human branch of `.bashrc`, interactive configuration (`human.sh`, prompts, completions) is guarded by `case $- in *i*)` so non-interactive `bash -l -c` never runs `human.sh`. `zsh` enters via `.zshenv` -> `.zsh/.zshenv` -> `init.sh`; both shells share `apply_common_paths` and `promote_to_path` in `path.sh` to prevent nested `PATH` duplication and ordering drift.

### Security Boundaries, `PATH` Precedence, and `safe-chain`

- **Trusted `BASH_ENV` & heuristic `is_human` boundary**: `BASH_ENV` points to a trusted chezmoi-managed absolute path (`~/.shell_common/bash_env.sh`). Both `is_human.sh` (shared via `has_ai_env()` in `gh_auth_unlock.sh`, `ssh_route_status.sh`, and `_ope_select_op`) and `home/dot_local/share/gh-auth/lib/human.ts` (`isHuman()`, including `ANTIGRAVITY_AGENT`) are UX accident guards, **not** authentication or security boundaries. `ai.env.sh` omits `BASH_ENV` to preserve Codex config parity (`tests/shell-gate/run.sh`), so uninitialized GUI-launched tools that bypass both `env.sh` and `environment.d` do not inherit `BASH_ENV`.
- **`PATH` precedence**: `gh-auth/bin` (`~/.local/share/gh-auth/bin`) -> `safe-chain-fastpath` (`~/.shell_common/safe-chain-fastpath`) -> `safe-chain/shims` (`~/.safe-chain/shims`) -> `mise/shims` (`~/.local/share/mise/shims`) -> `COMMON_PATHS`. In `home/dot_config/mise/config.toml`, `mise` merges `[env] _.path` ahead of `conf.d/gh-auth.toml`, yielding `safe-chain-fastpath:safe-chain/shims:gh-auth/bin` ahead of all `mise` tool bins (`gh-auth/bin` contains only `gh` and is disjoint from package managers).
- **`safe-chain` shims and fail-closed `bun` fastpath**: `run_onchange_after_install-safe-chain.sh.tmpl` runs `env -u GITHUB_PATH safe-chain setup-ci` to generate 18 shims under `~/.safe-chain/shims/`. When `~/.safe-chain/shims` exists, `init.sh` skips `init-posix.sh` to avoid double-wrapping and `cd` hook latency. `home/dot_shell_common/safe-chain-fastpath/executable_bun` directly `exec`s real `bun` **without** stripping `PATH` (keeping child processes protected by shims) only when argv starts with `--config=/dev/null --no-env-file --no-install` targeting a regular `.ts` file whose entire path under `$HOME` contains no symlinks under permitted chezmoi-managed directories. All other `bun` invocations strip `safe-chain-fastpath` from `PATH` and `exec ~/.safe-chain/shims/bun`, fall back to `safe-chain` binary if shims are absent, or fail closed with exit `127`. Symlink checks are startup snapshots: same-UID TOCTOU races, hard links, and direct invocation of real `bun` by absolute path remain outside this layer's threat model (mitigated via defense in depth with chezmoi management and Document Workflow guards).
- **`PreToolUse` mise direct-exec guard**: Claude Code (`block-mise-direct-exec.ts`) and Antigravity (`agy-mise-guard.ts`) guard `~/.local/share/mise/(shims|installs)/` direct execution and `PATH=` overrides before `~/.safe-chain/shims`, with a 5-minute single-use identical-command retry escape hatch for `PATH` outages and `ask` fallback on state errors. This hook layer corrects non-adversarial agent habits and is **not** a security boundary; OS sandboxes enforce isolation.

### `systemd --user daemon-reload` vs Running Daemons

`home/.chezmoiscripts/run_onchange_after_reload-environment-d.sh.tmpl` executes `systemctl --user daemon-reload` whenever `zz-dotfiles.conf.tmpl` changes. This updates the `systemd --user` manager environment block and applies to any newly started or restarted services (such as subsequent starts of `antigravity-cli-daemon.service`), while intentionally leaving already-running daemons untouched so active sessions do not disconnect; restart running daemons manually when ready to pick up the new environment.

### Rollback

To revert to the legacy shell-hook setup:

1. Remove `~/.safe-chain/shims/` and run `safe-chain setup` (`init.sh` automatically falls back to `~/.safe-chain/scripts/init-posix.sh` once `~/.safe-chain/shims` is absent).
2. Remove `safe-chain-fastpath` and `~/.safe-chain/shims` from `home/dot_config/mise/config.toml`, `home/dot_shell_common/bash_env.sh`, and `home/dot_shell_common/init.sh` (and drop `export BASH_ENV` from `home/dot_shell_common/env.sh.tmpl` if disabling `bash_env.sh`).
3. On Linux hosts, delete `~/.config/environment.d/zz-dotfiles.conf` (and stop deploying `home/dot_config/environment.d/zz-dotfiles.conf.tmpl` / `home/.chezmoiscripts/run_onchange_after_reload-environment-d.sh.tmpl`), run `systemctl --user daemon-reload`, and restart user daemons manually if desired.

### Loading Configuration

The common configuration is loaded from the shell-specific configuration files:

- For zsh: `~/.zshrc` (source: `home/dot_zshrc`)
- For bash: `~/.bashrc`

### Health Checks

Run comprehensive health checks on your dotfiles setup:

```bash
# Full health check
./test_suite.sh

# Check specific categories
./test_suite.sh --categories=core,tools

# Verbose output
./test_suite.sh -v

# Quiet mode
./test_suite.sh -q
```

### Test Categories

- **core** - Essential commands (sh, bash, git, curl, chezmoi)
- **tools** - Development tools (rg, fzf, bat, jq, mise)
- **languages** - Programming language runtimes
- **development** - Development environment (starship, gh, vim)
- **security** - Security tools (age, 1password-cli)
- **config** - Configuration files and directories
- **shell** - Shell compatibility and features
- **integration** - Shell functions and aliases integration

## Design Principles

1. **Shell Detection**: The `init.sh` file detects the current shell and applies appropriate shell-specific handling.
2. **Minimal Duplication**: Common settings are defined once and used by both shells.
3. **Shell-Specific Optimizations**: Each shell can still use its own optimized implementations for certain features.
4. **Maintainability**: Changes to common settings only need to be made in one place.
5. **Testing-First**: Comprehensive testing ensures reliability across environments.

## Adding New Settings

To add new common settings:

1. Identify if the setting is truly common or shell-specific
2. For common settings, add them to the appropriate common file
3. For shell-specific settings, keep them in the shell-specific configuration files
4. Add appropriate tests to the test suite for verification

## Troubleshooting

If you encounter issues with the common configuration:

1. Run `./test_suite.sh` to identify problems
2. Check that `$HOME/.shell_common/init.sh` is being sourced correctly
3. Verify that the shell detection is working properly
4. Check for syntax errors in the common configuration files
5. Ensure that shell-specific features are properly handled

Use the testing suite to validate your configuration and get actionable recommendations for fixes.
