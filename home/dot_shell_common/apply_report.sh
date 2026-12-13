# shellcheck shell=sh
# Human shells only (read from human.sh). Routes `chezmoi apply|update|init` through
# dotfiles-apply-report, which records stderr and sends failures to dotfiles-feedback.
# DOTFILES_APPLY_REPORT=0 runs chezmoi untouched. Agents call the chezmoi binary directly.

chezmoi() {
  if [ "${DOTFILES_APPLY_REPORT-}" != 0 ] && command -v dotfiles-apply-report >/dev/null 2>&1; then
    for _apply_report_arg in "$@"; do
      case "$_apply_report_arg" in
        -*) continue ;;
        apply | update | init)
          unset _apply_report_arg
          dotfiles-apply-report run "$@"
          return
          ;;
      esac
      break
    done
    unset _apply_report_arg
  fi
  command chezmoi "$@"
}

# Reports saved before dotfiles-feedback worked (a first install) go out from the next shell, in the
# background so start-up does not wait on gh.
_apply_report_pending="${XDG_STATE_HOME:-$HOME/.local/state}/dotfiles-apply-report/pending"
if [ -d "$_apply_report_pending" ] && command -v dotfiles-apply-report >/dev/null 2>&1 &&
  command -v dotfiles-feedback >/dev/null 2>&1; then
  # find instead of a glob: zsh prints an error when a glob matches nothing.
  if [ -n "$(find "$_apply_report_pending" -mindepth 1 -maxdepth 1 -type d 2>/dev/null)" ]; then
    (dotfiles-apply-report flush >/dev/null 2>&1 &)
  fi
fi
unset _apply_report_pending
