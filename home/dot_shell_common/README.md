# Shell Common Configuration

Common shell configuration shared between zsh and bash, with a health-check suite. Run `git ls-files home/dot_shell_common` for the full file list.

## Structure

- `init.sh`: Common entry point detecting the shell. It sources PATH, aliases, functions, env vars, tool integrations, and OS settings.
- `test_suite.sh` / `executable_doctor` (deployed as `doctor`): Health-check suite. It has 8 categories under `core/` and adapters under `adapters/`.
- `human.sh` (human shells only): Aliases and five silent-unless-needed start-up checks:
  - `wslg_health.sh`: Warns when WSLg's compositor keeps crashing (hiding keyring dialogs).
  - `keyring_health.sh`: Warns if Secret Service misses `KEYRING_HEALTH_TIMEOUT` (default 1 s). Silent without a keyring.
  - `gh_auth_unlock.sh`: Reports gh agent status on start-up. Enabled via `promptOnShellStart` in `~/.config/gh-auth/config.json` (non-interactive).
  - `ssh_route_status.sh` (WSL / server Mac): Uses `promptOnShellStart` and `SSH_ROUTE_STATUS_TIMEOUT` (1 s). On WSL it checks `$XDG_RUNTIME_DIR/ssh-route/agent.sock` and stays silent with a forwarded key. On Mac it checks `$HOME/.cache/ssh-route/run/agent.sock` and names only `keys ssh unlock`. Both this file and `prompt/auth_status.sh` cache OS detection at load time.
  - `macos_updates.sh` (macOS SSH only): Prints cached macOS updates without network access.
- `apply_report.sh` (human shells): Wraps `chezmoi apply/update/init`. Runs `~/.local/bin/dotfiles-apply-report` to send failures and errors to `dotfiles-feedback`. An apply stopped with Ctrl-C is not sent unless it had printed an error. Also checks `bash -n` / `zsh -n` syntax errors. Pending reports wait in `~/.local/state/dotfiles-apply-report/pending/`. Disable per command with `DOTFILES_APPLY_REPORT=0`.
- Prompts (`prompt/bash.sh`, `~/.zsh/prompt.zsh`): Show `gh:mine✓ org✗ pat✓ ssh✗` via `prompt/auth_status.sh`. `ssh` checks the agent every prompt, including forwarded agents. `gh` caches bun checks for 30 s and refreshes after commands containing `keys gh`.
- Update checks (`updates/_common.sh`, `updates/worker.sh`): Print cached `~/.cache/shell-updates/` results. A detached worker refreshes expired intervals (24 h chezmoi/mise, 1 h dotfiles).
- SSH into WSL: `init.sh` keeps a forwarded agent (`ssh -A`) over the Windows 1Password bridge. When using the bridge, it sets `SHELL_SSH_AGENT_BRIDGE` and skips automatic dotfiles fetch over SSH.

## Entry Points & Load Order

1. **Linux `systemd --user`**: Source is `home/dot_config/environment.d/zz-dotfiles.conf.tmpl`. Deployed to `~/.config/environment.d/zz-dotfiles.conf` on non-VM Linux hosts. Excluded on macOS, Windows, and `agent_vm`. Sets expanded absolute `PATH`, `BASH_ENV`, `XDG_CONFIG_HOME`, `GOPATH`, and `PNPM_HOME`. Omits `ai.env.sh` vars and sorts after `99-environment.conf` and `990-snapd.conf`. Assumes default `~/.config`.
2. **Non-login, non-interactive `bash -c`**: Source is `home/dot_shell_common/bash_env.sh`. Loaded via `BASH_ENV="${HOME}/.shell_common/bash_env.sh"`. Exported by `home/dot_shell_common/env.sh.tmpl` and Linux `environment.d`. Loads `is_human.sh`, `env.sh`, `ai.env.sh` (AI), `path.sh`, `mise/shims`, and `functions.sh`. Runs in ~1 ms, `set -u` safe, and silent. Guarded by non-exported `_SHELL_COMMON_INIT_PID` and `_SHELL_COMMON_BASH_ENV_PID`.
3. **Login and interactive shells**:
   - `bash`: Uses `home/dot_bashrc` and `home/dot_shell_common/init.sh`. `bash -l` runs `.bash_profile` -> `init.sh` (`_SHELL_COMMON_INIT_PID=$$`) -> `.bashrc`. Non-login `bash -i` runs `.bashrc` and sources `init.sh` if `_SHELL_COMMON_INIT_PID != $$`. Interactive items in `.bashrc` (`human.sh`, prompts, completions) are guarded by `case $- in *i*)`.
   - `zsh` (`home/dot_zshenv`, `home/dot_zshrc`): Enters `~/.zshenv` -> `$SHELL_COMMON/init.sh`, then `~/.zshrc`.
   - Both shells share `apply_common_paths` and `promote_to_path` in `path.sh`.

### Zsh Transitional Shim & History Search

- **`home/dot_zsh/dot_zshenv` shim**: Transitional shim for shells inheriting legacy `ZDOTDIR=$HOME/.zsh`. It sets `ZDOTDIR=$HOME` (not unset, so editors like VSCode adopt `$HOME`). It touches `${XDG_STATE_HOME:-$HOME/.local/state}/zshenv-shim-used`. Then it sources `~/.zshenv` with an `_ZSHENV_SHIM` guard.
- **`Ctrl-R` history search (`home/dot_zshrc`)**: Uses `fzf --zsh` with `FZF_CTRL_R_OPTS="--exact --no-sort ..."`. Entries appear newest first; `Ctrl-R` toggles relevance sort and `Ctrl-/` toggles line wrap. Override `FZF_CTRL_R_OPTS` in `~/.zshrc.local` to customize.

## Security Boundaries, `PATH` Precedence, and `safe-chain`

- **Trusted `BASH_ENV` & `is_human`**: `BASH_ENV` points to `~/.shell_common/bash_env.sh`. `is_human.sh` and `home/dot_local/share/gh-auth/lib/human.ts` are UX guards, **not** security boundaries. `isHuman()` includes `ANTIGRAVITY_AGENT`. `ai.env.sh` omits `BASH_ENV` for Codex config parity (`tests/shell-gate/run.sh`).
- **`PATH` precedence**: Order starts with `gh-auth/bin`, `safe-chain-fastpath`, and `safe-chain/shims`. Then `mise/shims` and `COMMON_PATHS`. In `home/dot_config/mise/config.toml`, `[env] _.path` merges ahead of `conf.d/gh-auth.toml`. This puts `safe-chain-fastpath:safe-chain/shims:gh-auth/bin` ahead of `mise` tool bins.
- **`safe-chain` shims**: `run_onchange_after_install-safe-chain.sh.tmpl` sets up shims. It runs `env -u GITHUB_PATH safe-chain setup-ci`. That creates 18 shims in `~/.safe-chain/shims/`. When present, `init.sh` skips `init-posix.sh`.
- **Fail-closed `bun` fastpath**: Wrapper is `home/dot_shell_common/safe-chain-fastpath/executable_bun`. It execs real `bun` without stripping `PATH` only for one narrow case. Argv must start with `--config=/dev/null --no-env-file --no-install` on a regular `.ts` file. The path must sit in permitted chezmoi dirs with no symlinks under `$HOME`. Other calls strip `safe-chain-fastpath` and exec `~/.safe-chain/shims/bun`. If shims are absent, it falls back to `safe-chain` or exits `127`. Symlink checks are startup snapshots. Same-UID TOCTOU, hard links, and direct real-`bun` paths are out of scope.
- **mise guard**: `block-mise-direct-exec.ts` (Claude Code) and `agy-mise-guard.ts` (Antigravity). These `PreToolUse` hooks block direct `~/.local/share/mise/(shims|installs)/` calls. They also block `PATH=` overrides before `~/.safe-chain/shims`. A 5-minute single-use retry escape hatch and `ask` fallback on state errors apply. This corrects agent habits and is **not** a security boundary.

## `systemd --user daemon-reload`

`home/.chezmoiscripts/run_onchange_after_reload-environment-d.sh.tmpl` reloads `systemd --user`. It runs `systemctl --user daemon-reload` when `zz-dotfiles.conf.tmpl` changes. New or restarted services inherit the updated env; running daemons keep the old env until restarted.

## Health Checks

```bash
./test_suite.sh                          # Full health check (all 8 categories)
./test_suite.sh --categories=core,tools  # Specific categories
./test_suite.sh -v                       # Verbose (-q for quiet)
```
