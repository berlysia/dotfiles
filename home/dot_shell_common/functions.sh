#!/bin/sh
# Common functions for all shells

# shellcheck disable=SC2154,SC2046
# Extract various archive formats
extract() {
  if [ -f "$1" ]; then
    case "$1" in
      *.tar.bz2)   tar xjf "$1"     ;;
      *.tar.gz)    tar xzf "$1"     ;;
      *.bz2)       bunzip2 "$1"     ;;
      *.rar)       unrar e "$1"     ;;
      *.gz)        gunzip "$1"      ;;
      *.tar)       tar xf "$1"      ;;
      *.tbz2)      tar xjf "$1"     ;;
      *.tgz)       tar xzf "$1"     ;;
      *.zip)       unzip "$1"       ;;
      *.Z)         uncompress "$1"  ;;
      *.7z)        7z x "$1"        ;;
      *)           echo "'$1' cannot be extracted via extract()" ;;
    esac
  else
    echo "'$1' is not a valid file"
  fi
}

# 1Password helper functions
# Does op.exe work here? Used only by the automatic choice, so nothing runs at
# shell startup. The 15 s limit is for a Windows interop that hangs. time_limit.sh
# is sourced here, the way wsl_ssh_agent.sh does; when no limiting method exists
# the probe runs without a limit (never treated as "op.exe is broken").
_ope_probe_exe() {
	command -v op.exe >/dev/null 2>&1 || return 1
	# shellcheck source=/dev/null
	[ -f "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh" ] && . "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh"
	if command -v time_limit_available >/dev/null 2>&1 && time_limit_available; then
		time_limit "${OPE_OP_PROBE_TIMEOUT:-15}" op.exe --version >/dev/null 2>&1
	else
		op.exe --version >/dev/null 2>&1
	fi
}

# Pick the 1Password CLI from OPE_OP and verify it. Sets _ope_bin and _ope_auto
# (1 when the choice was automatic); returns 2 without calling anything when
# OPE_OP is invalid or an explicit op.exe cannot run. An explicit value never
# falls back to the other CLI: a typo or a broken Windows interop must not
# silently route secrets through a different CLI.
# Unset or empty OPE_OP chooses automatically: op over SSH (SSH_CONNECTION) and
# in an AI session (the variables that is_human.sh checks, so no Windows approval is
# raised for an agent), else op.exe when `op.exe --version` succeeds within the
# limit, else op, silently. This is the rule of resolveOpCommand in
# home/dot_local/share/gh-auth/lib/onepassword.ts (sshk and ghk), kept in shell
# so no bun starts here. Differences: the AI-session condition exists only here
# (sshk and ghk unlock need a terminal and a person), and an explicit OPE_OP=op
# is not probed, as ope always behaved.
_ope_select_op() {
	_ope_auto=0
	case "${OPE_OP:-}" in
		"")
			_ope_auto=1
			_ope_bin=op
			if [ -z "${SSH_CONNECTION:-}" ] \
				&& [ -z "${CLAUDECODE:-}${CODEX_SANDBOX:-}${GEMINI_CLI:-}${CURSOR_AGENT:-}${AI_AGENT:-}" ] \
				&& _ope_probe_exe; then
				_ope_bin=op.exe
			fi
			;;
		op) _ope_bin=op ;;
		op.exe)
			_ope_bin=op.exe
			if ! op.exe --version >/dev/null 2>&1; then
				echo 'ope: OPE_OP=op.exe but op.exe cannot run here' >&2
				return 2
			fi
			;;
		*)
			echo 'ope: OPE_OP must be "op" or "op.exe"' >&2
			return 2
			;;
	esac
}

# op.exe is not asked whether it is signed in: `whoami` and `signin` would pop
# up a Windows Hello approval of their own, and `inject` asks for it anyway.
_ope_auth_check() {
	[ "$_ope_bin" = op.exe ] && return 0
	op whoami >/dev/null 2>&1 || eval $(op signin)
}

# Print the resolved content of an env file for the load path.
# Why not the same parsing as _ope_run_exe: the load path sources this output,
# which is how it has always worked for op, and op.exe keeps that on purpose
# so both CLIs behave identically. Only the CR that Windows adds is removed.
_ope_inject_for_load() {
	if [ "$_ope_bin" = op.exe ]; then
		op.exe inject < "$1" | sed "s/$(printf '\r')\$//"
	else
		op inject < "$1"
	fi
}

# Run a command with the secrets of up to two env files, through op.exe.
# Usage: _ope_run_exe <env_file1> <env_file2-or-empty> command [args...]
# op.exe cannot start a Linux command (`op.exe run` would try to run it on
# Windows), so only `inject` is used: its output is parsed into variables that
# are set in a subshell, which then execs the command. Why not the alternatives:
# - `env NAME=value cmd` would put the value in argv, visible to `ps`;
# - sourcing or eval would let the shell evaluate the value;
# - a temp file would leave the secrets on disk.
# Each line is NAME=value (a CR from Windows is dropped, blank lines and # lines
# are skipped); anything else, including the second line of a multi-line value,
# aborts with exit 2 and a message that names only the file and line number.
_ope_run_exe() {
	_ope_f1="$1"
	_ope_f2="$2"
	shift 2
	echo 'ope: op.exe mode: secrets in the command output are not masked' >&2
	if [ "$_ope_auto" = 1 ]; then
		echo 'ope: op.exe was chosen automatically; set OPE_OP=op to use the Linux CLI' >&2
	fi
	(
		_ope_cr=$(printf '\r')
		_ope_nl='
'
		_ope_n=0
		for _ope_f in "$_ope_f1" "$_ope_f2"; do
			[ -n "$_ope_f" ] || continue
			_ope_n=$((_ope_n + 1))
			# Comment lines are blanked before inject: inject resolves every
			# reference in its input, comments included, while `op run --env-file`
			# ignores them, so a comment that mentions op:// would fail here only.
			# Blanking (not deleting) keeps the line numbers in the error below.
			_ope_out=$(sed 's/^[[:space:]]*#.*$//' "$_ope_f" | op.exe inject) || exit $?
			_ope_rest=$_ope_out
			_ope_ln=0
			while [ -n "$_ope_rest" ]; do
				case $_ope_rest in
					*"$_ope_nl"*)
						_ope_line=${_ope_rest%%"$_ope_nl"*}
						_ope_rest=${_ope_rest#*"$_ope_nl"}
						;;
					*)
						_ope_line=$_ope_rest
						_ope_rest=
						;;
				esac
				_ope_ln=$((_ope_ln + 1))
				_ope_line=${_ope_line%"$_ope_cr"}
				case $_ope_line in
					""|"#"*) continue ;;
				esac
				case $_ope_line in
					*=*) _ope_name=${_ope_line%%=*} ;;
					*) _ope_name= ;;
				esac
				case $_ope_name in
					""|[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_]*|*[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_]*)
						echo "ope: op.exe inject output of env file $_ope_n has an invalid line at line $_ope_ln" >&2
						if [ "$_ope_auto" = 1 ]; then
							echo 'ope: op.exe was chosen automatically; set OPE_OP=op if a value spans lines' >&2
						fi
						exit 2
						;;
				esac
				# NAME=value is exported as one word without evaluation; the name was validated above.
				# shellcheck disable=SC2163
				export "$_ope_line"
			done
		done
		exec "$@"
	)
}

_ope_update_paths() {
	path="$1"
	case ":${OP_COMMAND_PATHS}:" in
		*":${path}:"*) ;;  # Already in path
		*) export OP_COMMAND_PATHS="${OP_COMMAND_PATHS:+$OP_COMMAND_PATHS:}$path" ;;
	esac
}

# Get env files based on scope (outputs file paths, one per line)
_ope_get_env_files() {
	scope="$1"
	if [ "$scope" = "global" ]; then
		[ -f "$HOME/.env.1password" ] && echo "$HOME/.env.1password"
		[ -f "$HOME/.env.1password.local" ] && echo "$HOME/.env.1password.local"
	else
		[ -f "$PWD/.env" ] && echo "$PWD/.env"
		[ -f "$PWD/.env.local" ] && echo "$PWD/.env.local"
	fi
}

# Unified 1Password environment helper
# Usage: ope [-g|--global] [-i|--interactive] [-l|--load] [command...]
#   -g, --global       Use global env files (~/.env.1password*)
#   -i, --interactive  Interactive mode (PTY for commands like claude)
#   -l, --load         Load/inject secrets into current shell
#   -h, --help         Show help
ope() {
	global=false
	interactive=false
	load=false

	# Parse flags
	while [ $# -gt 0 ]; do
		case "$1" in
			-g|--global)  global=true; shift ;;
			-i|--interactive)  interactive=true; shift ;;
			-l|--load)  load=true; shift ;;
			-gi|-ig) global=true; interactive=true; shift ;;
			-gl|-lg) global=true; load=true; shift ;;
			-il|-li) interactive=true; load=true; shift ;;  # Invalid but handle gracefully
			-h|--help)
				echo "Usage: ope [-g|--global] [-i|--interactive] [-l|--load] [command...]"
				echo ""
				echo "Flags:"
				echo "  -g, --global       Use global env files (~/.env.1password, ~/.env.1password.local)"
				echo "  -i, --interactive  Interactive mode (uses PTY for commands like claude)"
				echo "  -l, --load         Load/inject secrets into current shell environment"
				echo "  -h, --help         Show this help"
				echo ""
				echo "Examples:"
				echo "  ope npm start          # Run with local .env"
				echo "  ope -g npm start       # Run with global env"
				echo "  ope -i claude          # Interactive command with local env"
				echo "  ope -gi claude         # Interactive command with global env"
				echo "  ope -l                 # Load local env into shell"
				echo "  ope -gl                # Load global env into shell"
				echo ""
				echo "Aliases: opr, opri, opl, oprg, oprgi, oplg (for backward compatibility)"
				return 0
				;;
			-*) echo "❌ Unknown flag: $1"; ope -h; return 1 ;;
			*)  break ;;
		esac
	done

	# Require command when not in load mode
	if ! $load && [ $# -eq 0 ]; then
		echo "❌ No command specified. Use 'ope -l' to load secrets, or provide a command."
		ope -h
		return 1
	fi

	_ope_select_op || return $?
	_ope_auth_check

	# Determine scope
	scope="local"
	$global && scope="global"

	# Get env files (newline-separated string instead of array)
	env_files=$(_ope_get_env_files "$scope")

	# Check if env files exist
	if [ -z "$env_files" ]; then
		if $global; then
			echo "❌ Neither ~/.env.1password nor ~/.env.1password.local found"
		else
			echo "❌ Neither .env nor .env.local found in current directory ($PWD)"
			echo "   Use 'ope -g' to use global env files"
		fi
		return 1
	fi

	# Execute based on mode
	if $load; then
		scope_label="local"
		update_path="$PWD"
		if $global; then
			scope_label="global"
			update_path="$HOME"
		fi

		echo "⏳ Setting $scope_label secrets in environment..."
		echo "$env_files" | while IFS= read -r env_file; do
			[ -n "$env_file" ] || continue
			echo "📁 Loading $(basename "$env_file")"
			# shellcheck disable=SC1090
			# shellcheck source=/dev/null
			. /dev/stdin <<EOF
$(_ope_inject_for_load "$env_file")
EOF
		done
		_ope_update_paths "$update_path"
		echo "☑️ Done!"
	else
		# Parse env files into variables using here-doc to avoid subshell
		# Note: Scopes are exclusive (global OR local), so max 2 files per invocation
		env_file1=""
		env_file2=""
		while IFS= read -r _env_file || [ -n "$_env_file" ]; do
			[ -n "$_env_file" ] || continue
			if [ -z "$env_file1" ]; then
				env_file1="$_env_file"
			else
				env_file2="$_env_file"
			fi
		done <<EOF
$env_files
EOF

		if $interactive; then
			# Launch shell in interactive mode (-i) to ensure rc files are loaded
			# This preserves PATH and tool initialization (mise/asdf) naturally
			current_shell="${SHELL:-/bin/sh}"
			# script command syntax differs between Linux and macOS
			if [ "$_ope_bin" = op.exe ]; then
				if [ "$(uname)" = "Darwin" ]; then
					_ope_run_exe "$env_file1" "$env_file2" script -q /dev/null "$current_shell" -i -c "$*"
				else
					_ope_run_exe "$env_file1" "$env_file2" script -q /dev/null -c "$current_shell -i -c \"$*\""
				fi
			elif [ "$(uname)" = "Darwin" ]; then
				# macOS: script [-q] file command
				if [ -n "$env_file2" ]; then
					op run --env-file="$env_file1" --env-file="$env_file2" -- script -q /dev/null "$current_shell" -i -c "$*"
				else
					op run --env-file="$env_file1" -- script -q /dev/null "$current_shell" -i -c "$*"
				fi
			else
				# Linux: script [-q] -c command file
				if [ -n "$env_file2" ]; then
					op run --env-file="$env_file1" --env-file="$env_file2" -- script -q /dev/null -c "$current_shell -i -c \"$*\""
				else
					op run --env-file="$env_file1" -- script -q /dev/null -c "$current_shell -i -c \"$*\""
				fi
			fi
		elif [ "$_ope_bin" = op.exe ]; then
			_ope_run_exe "$env_file1" "$env_file2" "$@"
		else
			if [ -n "$env_file2" ]; then
				op run --env-file="$env_file1" --env-file="$env_file2" -- "$@"
			else
				op run --env-file="$env_file1" -- "$@"
			fi
		fi
	fi
}

export OP_COMMAND_PATHS=$OP_COMMAND_PATHS # Preserve existing values

# Backward-compatible aliases for ope
opr()   { ope "$@"; }
opri()  { ope -i "$@"; }
opl()   { ope -l; }
oprg()  { ope -g "$@"; }
oprgi() { ope -gi "$@"; }
oplg()  { ope -gl; }

# LLM gateway sessions carry LLM_GATEWAY_API_KEY and ANTHROPIC_BASE_URL (injected
# by `ope -gi claude` from ~/.env.1password.local). Claude Code reads the key as
# ANTHROPIC_AUTH_TOKEN, so it is handed over only to the claude process, and
# gateway MCP servers that use the same key are attached when the machine has a
# local config for them. Machine-local plugins (each directory, or symlink to one,
# directly under ~/.config/claude-local/plugins) are attached the same way, in name
# order, ahead of the MCP config. Without a base URL the key is not passed on, so it is
# never sent to the default Anthropic API. See docs/llm-gateway-sessions.md.
claude() {
	if [ -z "$LLM_GATEWAY_API_KEY" ] || [ -z "$ANTHROPIC_BASE_URL" ]; then
		command claude "$@"
		return
	fi
	if [ -f "$HOME/.config/claude-local/gateway-mcp.json" ]; then
		# The `=` form keeps the variadic --mcp-config from swallowing the following
		# arguments, and only a leading root option is accepted by every subcommand.
		set -- --mcp-config="$HOME/.config/claude-local/gateway-mcp.json" "$@"
	fi
	# find + sort instead of a glob: an unmatched glob is an error in zsh but a
	# literal in bash, and nullglob would have to be toggled in the user's shell.
	# Iterating in reverse order and prepending yields name order in argv.
	local plugin_dir
	while IFS= read -r plugin_dir; do
		[ -d "$plugin_dir" ] && set -- --plugin-dir="$plugin_dir" "$@"
	done <<EOF_PLUGINS
$(find "$HOME/.config/claude-local/plugins" -mindepth 1 -maxdepth 1 2>/dev/null | LC_ALL=C sort -r)
EOF_PLUGINS
	ANTHROPIC_AUTH_TOKEN="$LLM_GATEWAY_API_KEY" command claude "$@"
}

# mise wrapper — injects GITHUB_TOKEN only for subcommands that need GitHub access
# Token is passed inline to the command environment and never persists in the shell
mise() {
  case "$1" in
    install|upgrade|self-update|use)
      if [ -z "$GITHUB_TOKEN" ] && type gh >/dev/null 2>&1; then
        GITHUB_TOKEN="$(gh auth token 2>/dev/null)" command mise "$@"
      else
        command mise "$@"
      fi
      ;;
    *)
      command mise "$@"
      ;;
  esac
}

# Enhanced dotfiles health check function - now using unified test suite
dotfiles_doctor() {
  local script_path="$SHELL_COMMON/test_suite.sh"
  
  # Check if new unified test suite exists
  if [ -f "$script_path" ]; then
    # Show upgrade notice for interactive sessions (not in quiet mode)
    local show_notice=1
    for arg in "$@"; do
      case "$arg" in
        -q|--quiet) show_notice=0 ;;
      esac
    done
    
    if [ "$show_notice" -eq 1 ] && [ -t 1 ]; then
      echo "🚀 dotfiles_doctor() upgraded with enhanced features:" >&2
      echo "   • Weighted health scoring" >&2
      echo "   • Actionable recommendations" >&2
      echo "   • Chezmoi apply readiness status" >&2
      echo "" >&2
    fi
    
    # Execute new test suite with all arguments
    "$SHELL" "$script_path" "$@"
  elif [ -f "$SHELL_COMMON/dotfiles_doctor.sh" ]; then
    # Fallback to legacy if new suite not found
    echo "⚠️  Using legacy dotfiles_doctor.sh (consider upgrading)" >&2
    "$SHELL" "$SHELL_COMMON/dotfiles_doctor.sh" "$@"
  else
    echo "❌ Neither test_suite.sh nor dotfiles_doctor.sh found at $SHELL_COMMON/" >&2
    echo "   Please ensure dotfiles are properly installed." >&2
    return 1
  fi
}
