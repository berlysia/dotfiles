setopt PROMPT_SUBST

autoload -Uz add-zsh-hook

# Load shared helpers
[ -f "$HOME/.shell_common/prompt/git_info.sh" ] && . "$HOME/.shell_common/prompt/git_info.sh"
[ -f "$HOME/.shell_common/prompt/auth_status.sh" ] && . "$HOME/.shell_common/prompt/auth_status.sh"
[ -f "$HOME/.shell_common/time_limit.sh" ] && . "$HOME/.shell_common/time_limit.sh"
[ -f "$HOME/.shell_common/prompt/cmd_duration.sh" ] && . "$HOME/.shell_common/prompt/cmd_duration.sh"

# --- Command duration: preexec starts timer ---
__prompt_record_command() { _PROMPT_LAST_COMMAND=$1; }
add-zsh-hook preexec __prompt_record_command
add-zsh-hook preexec __prompt_cmd_timer_start

# --- Single precmd to capture $? before any other processing ---
__prompt_precmd() {
  local exit_code=$?

  # Stop timer and compute duration
  __prompt_cmd_timer_stop

  # Gather git info
  __prompt_git_info

  __prompt_auth_status "${_PROMPT_LAST_COMMAND-}"
  _PROMPT_LAST_COMMAND=

  # Build prompt
  __prompt_render "$exit_code"
}

add-zsh-hook precmd __prompt_precmd

# --- Prompt renderer ---
__prompt_render() {
  local exit_code=$1

  # Line 1: directory user@host status [duration]
  local dir='%F{green}%B%~%b%f'
  local user
  if [ $UID -eq 0 ]; then
    user='%F{red}%B%n%b%f'
  else
    user='%F{cyan}%B%n%b%f'
  fi
  local host='%F{blue}%B%m%b%f'
  local status_icon
  if [ "$exit_code" -eq 0 ]; then
    status_icon=$'\u2705'
  else
    status_icon=$'\u274c'" %F{red}${exit_code}%f"
  fi
  # Single quotes: $(date ...) stays literal in PROMPT, expanded at display time via PROMPT_SUBST
  local timestamp='%F{blue}at $(date "+%Y-%m-%d %H:%M:%S")%f'

  local duration=""
  if [ -n "$PROMPT_CMD_DURATION" ]; then
    duration=" %F{yellow}took ${PROMPT_CMD_DURATION}%f"
  fi

  local line1="${dir} ${user}%F{yellow}@%f${host} ${status_icon} ${timestamp}${duration}"

  local auth="" name value icon icon_ref color
  for name in mine org pat ssh; do
    case "$name" in
      mine) value=$PROMPT_AUTH_GH_MINE; icon_ref='${_PROMPT_AUTH_ICON_MINE}' ;;
      org) value=$PROMPT_AUTH_GH_ORG; icon_ref='${_PROMPT_AUTH_ICON_ORG}' ;;
      pat) value=$PROMPT_AUTH_GH_PAT; icon_ref='${_PROMPT_AUTH_ICON_PAT}' ;;
      ssh) value=$PROMPT_AUTH_SSH; icon_ref='${_PROMPT_AUTH_ICON_SSH}' ;;
    esac
    case "$value" in
      ok) icon=✓; color=green ;;
      off) icon=✗; color=red ;;
      warn) icon='?'; color=yellow ;;
      *) continue ;;
    esac
    case "$name" in
      mine) _PROMPT_AUTH_ICON_MINE=$icon ;;
      org) _PROMPT_AUTH_ICON_ORG=$icon ;;
      pat) _PROMPT_AUTH_ICON_PAT=$icon ;;
      ssh) _PROMPT_AUTH_ICON_SSH=$icon ;;
    esac
    if [ "$name" != ssh ] && [ -z "${auth}" ]; then auth=' gh:'; fi
    if [ "$name" = ssh ] || [ "$auth" != ' gh:' ]; then auth="${auth} "; fi
    auth="${auth}${name}%F{${color}}${icon_ref}%f"
  done
  line1="${line1}${auth}"

  # Line 2: git info (only in git repos)
  local line2=""
  if [ "$PROMPT_GIT_ACTIVE" = "1" ]; then
    _PROMPT_SAFE_BRANCH=${PROMPT_GIT_BRANCH//\%/\%\%}
    _PROMPT_SAFE_REMOTE=${PROMPT_GIT_REMOTE//\%/\%\%}
    _PROMPT_SAFE_STATE=${PROMPT_GIT_STATE//\%/\%\%}
    local git_parts='%F{cyan}%B${_PROMPT_SAFE_BRANCH}%b%f'
    if [ -n "$PROMPT_GIT_REMOTE" ]; then
      git_parts="${git_parts} %F{blue}→ "'${_PROMPT_SAFE_REMOTE}'"%f"
    fi

    if [ -n "$PROMPT_GIT_STATE" ]; then
      git_parts="${git_parts} %F{red}%B("'${_PROMPT_SAFE_STATE}'")%b%f"
    fi

    local ab=""
    if [ -n "$PROMPT_GIT_AHEAD" ] && [ -n "$PROMPT_GIT_BEHIND" ]; then
      ab="⇕⇡${PROMPT_GIT_AHEAD}⇣${PROMPT_GIT_BEHIND}"
    elif [ -n "$PROMPT_GIT_AHEAD" ]; then
      ab="⇡${PROMPT_GIT_AHEAD}"
    elif [ -n "$PROMPT_GIT_BEHIND" ]; then
      ab="⇣${PROMPT_GIT_BEHIND}"
    fi
    if [ -n "$ab" ]; then
      git_parts="${git_parts} %F{cyan}[${ab}]%f"
    fi

    if [ "$PROMPT_GIT_STAGED" -eq 0 ] && [ "$PROMPT_GIT_MODIFIED" -eq 0 ] && \
       [ "$PROMPT_GIT_UNTRACKED" -eq 0 ] && [ "$PROMPT_GIT_DELETED" -eq 0 ]; then
      git_parts="${git_parts} ✨"
    fi

    if [ "$PROMPT_GIT_STAGED" -gt 0 ]; then
      git_parts="${git_parts} %F{green}+${PROMPT_GIT_STAGED} staged%f"
    fi
    if [ "$PROMPT_GIT_MODIFIED" -gt 0 ]; then
      git_parts="${git_parts} %F{yellow}!${PROMPT_GIT_MODIFIED} modified%f"
    fi
    if [ "$PROMPT_GIT_DELETED" -gt 0 ]; then
      git_parts="${git_parts} %F{red}✘${PROMPT_GIT_DELETED} deleted%f"
    fi
    if [ "$PROMPT_GIT_UNTRACKED" -gt 0 ]; then
      git_parts="${git_parts} %F{red}?${PROMPT_GIT_UNTRACKED} untracked%f"
    fi

    line2=$'\n'"${git_parts}"
  fi

  # Line 3: prompt character
  local mark
  if [ "$exit_code" -eq 0 ]; then
    mark="%F{green}%B>%b%f "
  else
    mark="%F{red}%B>%b%f "
  fi

  PROMPT="${line1}${line2}"$'\n'"${mark}"
}

# Add newline before prompt (except first prompt)
__prompt_newline_precmd() {
  if [ -z "$_PROMPT_FIRST" ]; then
    _PROMPT_FIRST=1
  else
    print
  fi
}
add-zsh-hook precmd __prompt_newline_precmd

# --- Re-render prompt on Enter to update timestamp to command execution time ---
__prompt_accept_line() {
  zle reset-prompt
  zle .accept-line
}
zle -N accept-line __prompt_accept_line
