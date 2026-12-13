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
_ope_in_herdr() {
	[ "${HERDR_ENV:-}" = 1 ] || [ -n "${HC_TERMINAL_SOCKET:-}" ] || [ -n "${HC_TERMINAL_ID:-}" ]
}

# Resolves a live interactive WSL_INTEROP socket into _ope_wsl_interop for
# op.exe without mutating the caller shell's WSL_INTEROP. Same rule as
# resolveWslInterop in home/dot_local/share/gh-auth/lib/onepassword.ts.
_ope_resolve_wsl_interop() {
	_ope_wsl_interop=${WSL_INTEROP:-}
	{ [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; } || return 0
	if _ope_in_herdr && command -v herdr-client-ssh >/dev/null 2>&1; then
		_ope_herdr_sock=$(herdr-client-ssh --interop 2>/dev/null)
		if [ -n "$_ope_herdr_sock" ] && [ -S "$_ope_herdr_sock" ]; then
			_ope_wsl_interop=$_ope_herdr_sock
			unset _ope_herdr_sock
			return 0
		fi
		unset _ope_herdr_sock
	fi
	if { [ -z "${WSL_DISTRO_NAME:-}" ] || [ -z "$_ope_wsl_interop" ] || [ ! -S "$_ope_wsl_interop" ]; } && [ -d /run/WSL ]; then
		# shellcheck disable=SC2012 # ls -t gives the newest first; names are read line by line
		_ope_sock=$(
			ls -t /run/WSL 2>/dev/null | while IFS= read -r _ope_name; do
				case "$_ope_name" in (*_interop) ;; (*) continue ;; esac
				_ope_pid=${_ope_name%_interop}
				case "$_ope_pid" in ('' | *[!0-9]*) continue ;; esac
				if [ -S "/run/WSL/$_ope_name" ] && [ -d "/proc/$_ope_pid" ]; then
					printf '%s\n' "/run/WSL/$_ope_name"
					break
				fi
			done
		)
		[ -n "$_ope_sock" ] && _ope_wsl_interop=$_ope_sock
		unset _ope_sock _ope_name _ope_pid
	fi
}

_ope_op_exe() {
	if [ -n "${_ope_wsl_interop:-}" ]; then
		env "WSL_INTEROP=$_ope_wsl_interop" op.exe "$@"
	else
		op.exe "$@"
	fi
}

_ope_probe_exe() {
	command -v op.exe >/dev/null 2>&1 || return 1
	# shellcheck source=/dev/null
	[ -f "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh" ] && . "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh"
	if command -v time_limit_available >/dev/null 2>&1 && time_limit_available; then
		if [ -n "${_ope_wsl_interop:-}" ]; then
			(
				WSL_INTEROP=$_ope_wsl_interop
				export WSL_INTEROP
				time_limit "${OPE_OP_PROBE_TIMEOUT:-15}" op.exe --version >/dev/null 2>&1
			)
		else
			time_limit "${OPE_OP_PROBE_TIMEOUT:-15}" op.exe --version >/dev/null 2>&1
		fi
	else
		_ope_op_exe --version >/dev/null 2>&1
	fi
}

# The SSH_CONNECTION that decides the choice, in _ope_ssh. Inside a Herdr pane
# the pane's own value is the one the Herdr server started with, so ask
# herdr-client-ssh for the client attached now; when it cannot tell, keep the
# pane's value. Same rule as clientSshConnection in
# home/dot_local/share/gh-auth/lib/onepassword.ts.
_ope_client_ssh() {
	_ope_ssh=${SSH_CONNECTION:-}
	_ope_in_herdr && command -v herdr-client-ssh >/dev/null 2>&1 || return 0
	_ope_herdr=$(herdr-client-ssh 2>/dev/null) && _ope_ssh=$_ope_herdr
	unset _ope_herdr
}

# Is this SSH session opened from the Windows of this same PC? True under WSL
# when the client address is a loopback or one of this host's own addresses
# (what WSL mirrored networking shows for a connection from Windows). Same
# rule as sshFromThisWindows in home/dot_local/share/gh-auth/lib/onepassword.ts;
# the NAT gateway is not counted, since a Windows port proxy makes other
# machines arrive from it too.
_ope_ssh_from_this_windows() {
	{ [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; } || return 1
	_ope_client=${_ope_ssh%% *}
	_ope_client=${_ope_client#::ffff:}
	case "$_ope_client" in
		"") return 1 ;;
		::1 | 127.*) return 0 ;;
	esac
	command -v ip >/dev/null 2>&1 || return 1
	ip -o addr show 2>/dev/null | awk '{ sub(/\/.*/, "", $4); sub(/^::ffff:/, "", $4); print $4 }' |
		grep -qixF -- "$_ope_client"
}

# Pick the 1Password CLI from OPE_OP and verify it. Sets _ope_bin and _ope_auto
# (1 when the choice was automatic); returns 2 without calling anything when
# OPE_OP is invalid or an explicit op.exe cannot run. An explicit value never
# falls back to the other CLI: a typo or a broken Windows interop must not
# silently route secrets through a different CLI.
# Unset or empty OPE_OP chooses automatically: op over SSH (SSH_CONNECTION, or
# in a Herdr pane that of the attached client, _ope_client_ssh; unless opened
# from this PC's Windows, _ope_ssh_from_this_windows) and
# in an AI session (the variables that is_human.sh checks, so no Windows approval is
# raised for an agent), else op.exe when `op.exe --version` succeeds within the
# limit, else op. When op.exe is on PATH one line says which CLI was chosen
# and why (in a Herdr pane, the attached client). This is the rule of resolveOpCommand in
# home/dot_local/share/gh-auth/lib/onepassword.ts (keys ssh and keys gh), kept in shell
# so no bun starts here. Differences: the AI-session condition exists only here
# (keys ssh unlock and keys gh unlock need a terminal and a person), and an explicit OPE_OP=op
# is not probed, as ope always behaved.
_ope_select_op() {
	_ope_auto=0
	_ope_wsl_interop=
	case "${OPE_OP:-}" in
		"")
			_ope_auto=1
			_ope_bin=op
			if ! command -v has_ai_env >/dev/null 2>&1 &&
				[ -r "${SHELL_COMMON:-$HOME/.shell_common}/is_human.sh" ]; then
				# shellcheck source=/dev/null
				. "${SHELL_COMMON:-$HOME/.shell_common}/is_human.sh"
			fi
			_ope_client_ssh
			_ope_who=SSH
			_ope_exe_ok=1
			_ope_in_herdr && _ope_who='Herdr client over SSH'
			if [ -z "$_ope_ssh" ]; then
				_ope_why='not over SSH'
				_ope_in_herdr && _ope_why='Herdr client on this PC'
			elif _ope_ssh_from_this_windows; then
				_ope_why="$_ope_who from this PC's Windows"
			else
				_ope_why="$_ope_who from ${_ope_ssh%% *}"
				_ope_exe_ok=0
			fi
			if [ "$_ope_exe_ok" = 1 ] &&
				if command -v has_ai_env >/dev/null 2>&1; then has_ai_env; else [ -n "${CLAUDECODE:-}${CODEX_SANDBOX:-}${GEMINI_CLI:-}${CURSOR_AGENT:-}${AI_AGENT:-}${ANTIGRAVITY_AGENT:-}" ]; fi; then
				_ope_why='AI session'
				_ope_exe_ok=0
			fi
			if [ "$_ope_exe_ok" = 1 ]; then
				command -v op.exe >/dev/null 2>&1 && _ope_resolve_wsl_interop
				if _ope_probe_exe; then
					_ope_bin=op.exe
				else
					_ope_why="$_ope_why, op.exe does not start"
				fi
			fi
			# Say which CLI was chosen and why whenever there was a choice to
			# make, that is, whenever op.exe is on PATH.
			if [ "$_ope_bin" = op.exe ]; then
				printf 'ope: using op.exe, chosen automatically (%s); set OPE_OP=op to use the Linux CLI\n' "$_ope_why" >&2
			elif command -v op.exe >/dev/null 2>&1; then
				printf 'ope: using the Linux op, chosen automatically (%s); set OPE_OP=op.exe to use op.exe\n' "$_ope_why" >&2
			fi
			unset _ope_who _ope_why _ope_exe_ok
			;;
		op) _ope_bin=op ;;
		op.exe)
			_ope_bin=op.exe
			command -v op.exe >/dev/null 2>&1 && _ope_resolve_wsl_interop
			if ! _ope_op_exe --version >/dev/null 2>&1; then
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
		_ope_op_exe inject < "$1" | sed "s/$(printf '\r')\$//"
	else
		op inject < "$1"
	fi
}

# Print a single-line env file as a template with a random prefix on every
# assignment. Run in command substitution to capture the template and status.
_ope_frame_env() {
	_ope_line_number=0
	while IFS= read -r _ope_line || [ -n "$_ope_line" ]; do
		_ope_line_number=$((_ope_line_number + 1))
		_ope_line=${_ope_line#"${_ope_line%%[![:space:]]*}"}
		case $_ope_line in
			""|"#"*) continue ;;
		esac

		_ope_name=${_ope_line%%=*}
		_ope_name=${_ope_name%"${_ope_name##*[![:space:]]}"}
		_ope_value=${_ope_line#*=}
		_ope_value=${_ope_value#"${_ope_value%%[![:space:]]*}"}
		_ope_value=${_ope_value%"${_ope_value##*[![:space:]]}"}
		if _ope_validate_env_assignment; then
			printf '%s%s=%s\n' "$1" "$_ope_name" "$_ope_value"
		else
			printf 'ope: env file %s has an invalid line at line %s; set OPE_OP=op for this syntax\n' "$2" "$_ope_line_number" >&2
			return 2
		fi
	done
	# Keep the final value's newlines distinguishable from the end of stdout.
	printf '%s.\n' "$1"
}

# Validate the name and remove the optional outer quotes from the value.
_ope_validate_env_assignment() {
	case $_ope_line in *=*) ;; *) return 2 ;; esac
	case $_ope_name in
		""|[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_]*|*[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_]*) return 2 ;;
	esac
	case $_ope_value in *\\*) return 2 ;; esac
	case $_ope_value in
		"'"*) ;;
		*'$'[abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_]*|*\$\{*) return 2 ;;
	esac
	case $_ope_value in
		"'"*)
			case ${_ope_value#?} in
				*"'"*"'"*) return 2 ;;
				*"'") _ope_value=${_ope_value#?}; _ope_value=${_ope_value%?} ;;
				*) return 2 ;;
			esac
			;;
		'"'*)
			case ${_ope_value#?} in
				*'"'*'"'*) return 2 ;;
				*'"') _ope_value=${_ope_value#?}; _ope_value=${_ope_value%?} ;;
				*) return 2 ;;
			esac
			;;
		*'#'*) return 2 ;;
		*) ;;
	esac
}

# Run a Linux command with up to two env files through op.exe inject.
# Builtins and pipes keep values out of external argv and temporary files.
_ope_run_exe() (
	set +ax
	_ope_f1=$1
	_ope_f2=$2
	shift 2
	echo 'ope: op.exe mode: secrets in the command output are not masked' >&2

	_ope_marker=$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')
	if [ "${#_ope_marker}" -ne 32 ]; then
		echo 'ope: could not generate a marker for op.exe inject' >&2
		exit 2
	fi
	_ope_marker="__ope_${_ope_marker}_"
	_ope_cr=$(printf '\r')
	_ope_nl='
'
	_ope_input1=$(_ope_frame_env "$_ope_marker" 1 < "$_ope_f1") || exit $?
	_ope_input2=
	if [ -n "$_ope_f2" ]; then
		_ope_input2=$(_ope_frame_env "$_ope_marker" 2 < "$_ope_f2") || exit $?
	fi

	_ope_argc=$#
	set -- "$@" --
	_ope_n=0
	for _ope_input in "$_ope_input1" "$_ope_input2"; do
		[ -n "$_ope_input" ] || continue
		_ope_n=$((_ope_n + 1))
		_ope_out=$(printf '%s\n' "$_ope_input" | _ope_op_exe inject 2>/dev/null) || {
			_ope_status=$?
			printf 'ope: op.exe inject failed for env file %s\n' "$_ope_n" >&2
			exit "$_ope_status"
		}

		_ope_assignment=
		while [ -n "$_ope_out" ]; do
			case $_ope_out in
				*"$_ope_nl"*)
					_ope_line=${_ope_out%%"$_ope_nl"*}
					_ope_out=${_ope_out#*"$_ope_nl"}
					;;
				*) _ope_line=$_ope_out; _ope_out= ;;
			esac
			_ope_line=${_ope_line%"$_ope_cr"}
			case $_ope_line in
				"$_ope_marker"*)
					# Match the next input key before accepting a new value.
					_ope_expected=${_ope_input%%"$_ope_nl"*}
					case $_ope_line in
						"$_ope_marker.")
							[ "$_ope_input" = "$_ope_line" ] && [ -z "$_ope_out" ] || break
							[ -z "$_ope_assignment" ] || set -- "$@" "$_ope_assignment"
							_ope_input=
							break
							;;
						"${_ope_expected%%=*}="*)
							[ "$_ope_expected" != "$_ope_input" ] || break
							_ope_input=${_ope_input#*"$_ope_nl"}
							[ -z "$_ope_assignment" ] || set -- "$@" "$_ope_assignment"
							_ope_assignment=${_ope_line#"$_ope_marker"}
							;;
						*) break ;;
					esac
					;;
				*)
					[ -n "$_ope_assignment" ] || break
					_ope_assignment=$_ope_assignment$_ope_nl$_ope_line
					;;
			esac
		done
		if [ -n "$_ope_input" ]; then
			printf 'ope: op.exe inject returned invalid framing for env file %s\n' "$_ope_n" >&2
			exit 2
		fi
	done

	# Move the command behind the assignments. Export only after parsing so
	# an env key can never overwrite parser state, even if names collide.
	set -- "$@" --
	while [ "$_ope_argc" -gt 0 ]; do
		set -- "$@" "$1"
		shift
		_ope_argc=$((_ope_argc - 1))
	done
	shift
	while [ "$1" != -- ]; do
		# shellcheck disable=SC2163
		export "$1" 2>/dev/null || exit 2
		shift
	done
	shift
	exec "$@"
)

_ope_update_paths() {
	path="$1"
	case ":${OP_COMMAND_PATHS:-}:" in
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

export OP_COMMAND_PATHS="${OP_COMMAND_PATHS:-}" # Preserve existing values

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
	if [ -z "${LLM_GATEWAY_API_KEY:-}" ] || [ -z "${ANTHROPIC_BASE_URL:-}" ]; then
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
  case "${1:-}" in
    install|upgrade|self-update|use)
      if [ -z "${GITHUB_TOKEN:-}" ] && type gh >/dev/null 2>&1; then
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
  local script_path="${SHELL_COMMON:-$HOME/.shell_common}/test_suite.sh"
  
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
