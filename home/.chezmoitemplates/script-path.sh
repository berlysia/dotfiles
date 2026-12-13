# Shared by every unix run script in .chezmoiscripts/. Each one includes it with a chezmoi template
# action naming this file: template "script-path.sh" .
# written inside the usual double-brace delimiters, right after the shebang and its leading comments.
# Never write that action with live delimiters in this file: chezmoi renders it as a template and does
# not treat "#" as a comment, so the partial would include itself (see record-provisioning-failure.sh).
#
# chezmoi runs scripts with the PATH of the shell that started apply. On a fresh machine that shell
# does not have ~/.local/bin (README installs chezmoi there, and mise.run puts mise there) or
# Homebrew's prefix on PATH yet, so scripts that call chezmoi, mise or brew tools by name failed until
# the user edited PATH and ran apply again. This appends the directories that are missing and never
# reorders the ones the user already has, so their order still decides which copy wins.
# The directory of the running chezmoi comes first: it is the binary that rendered this script.
# chezmoi passes its path in CHEZMOI_EXECUTABLE. No template data here: CI shellchecks this file as
# plain sh, so it must stay free of template actions.
# SCRIPT_PATH_ADDED lists the existing directories that the shell running apply lacked, separated
# by ":"; run_after_zz-verify-provisioning tells the user to open a new shell when it is not empty,
# because apply cannot change the PATH of the shell it returns to.
SCRIPT_PATH_ADDED=
script_path_chezmoi_dir=
if [ -n "${CHEZMOI_EXECUTABLE:-}" ]; then
    script_path_chezmoi_dir=$(dirname "$CHEZMOI_EXECUTABLE")
fi
for script_path_dir in "$script_path_chezmoi_dir" "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin; do
    if [ -z "$script_path_dir" ]; then
        continue
    fi
    case ":$PATH:" in
        *":$script_path_dir:"*) ;;
        *)
            PATH="$PATH:$script_path_dir"
            if [ -d "$script_path_dir" ]; then
                SCRIPT_PATH_ADDED="$SCRIPT_PATH_ADDED${SCRIPT_PATH_ADDED:+:}$script_path_dir"
            fi
            ;;
    esac
done
unset script_path_dir script_path_chezmoi_dir
export PATH SCRIPT_PATH_ADDED
