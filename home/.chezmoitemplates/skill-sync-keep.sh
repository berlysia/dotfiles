# Shared by run_after_10-install-apm-skills and run_after_sync-skills.
# Each caller includes this file with a chezmoi template action naming
# "skill-sync-keep.sh". Keep double-brace delimiters out of this file
# (ADR-0017: chezmoi renders partials as templates and does not treat "#"
# as a comment).
#
# Single source of truth for the top-level names under ~/.claude/skills that
# are owned outside handcrafted .skills/ directories:
#   - SKILL_TOOL_OWNED_NAMES: directories owned by tools or chezmoi externals
#   - collect_apm_skill_names: top-level skill names from ~/.apm/apm.lock.yaml
#   - collect_private_skill_names: directory names from ~/.local/share/private-skills
#   - collect_quipu_skill_names: quipu skill names via scripts/skill-inventory.sh
#
# prune_orphan_claude_skills removes any non-dot entry under ~/.claude/skills
# that belongs to none of the sources above and none of .skills/. That set
# matches what run_after_sync-skills deletes with `rsync --delete` moments
# later; removing it before `apm install -g` avoids a collision when a skill
# migrates from .skills/ to apm.yml while preserving collisions for mistakes
# where the handcrafted copy still exists in .skills/.

SKILL_TOOL_OWNED_NAMES=(ui-skills claude-recall .system synced .trash)

# collect_apm_skill_names LOCK_FILE
# Prints unique top-level skill names deployed under .claude/skills/ in LOCK_FILE.
collect_apm_skill_names() {
    local lock_file="$1"
    [ -f "$lock_file" ] && [ -r "$lock_file" ] || return 0
    local seen=$'\n' line rest name
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
        "  - .claude/skills/"*)
            rest="${line#  - .claude/skills/}"
            name="${rest%%/*}"
            case "$name" in
            "" | . | .. | */*) continue ;;
            esac
            case "$seen" in
            *$'\n'"$name"$'\n'*) continue ;;
            esac
            seen="${seen}${name}"$'\n'
            printf '%s\n' "$name"
            ;;
        esac
    done < "$lock_file"
}

# collect_private_skill_names PRIVATE_SKILLS_SOURCE
# Prints directory names directly under PRIVATE_SKILLS_SOURCE.
collect_private_skill_names() {
    local private_dir="$1"
    [ -d "$private_dir" ] || return 0
    local d name
    for d in "$private_dir"/*/; do
        [ -d "$d" ] || continue
        name="${d%/}"
        name="${name##*/}"
        case "$name" in
        "" | . | .. | */*) continue ;;
        esac
        printf '%s\n' "$name"
    done
}

# collect_quipu_skill_names SKILL_INVENTORY_SH
# Prints quipu skill names via scripts/skill-inventory.sh quipu-names.
# Returns non-zero if the helper is missing or fails, so callers fail safe.
collect_quipu_skill_names() {
    local inventory_sh="$1"
    [ -f "$inventory_sh" ] || return 1
    bash "$inventory_sh" quipu-names
}

# prune_orphan_claude_skills CLAUDE_SKILLS SKILLS_SOURCE PRIVATE_DIR LOCK_FILE INVENTORY_SH
# Removes non-dot entries in CLAUDE_SKILLS not owned by SKILLS_SOURCE,
# LOCK_FILE, PRIVATE_DIR, quipu, or SKILL_TOOL_OWNED_NAMES.
# Only runs when LOCK_FILE already exists (an APM-bootstrapped host) and all
# ownership sources are readable; otherwise returns 0 without deleting.
prune_orphan_claude_skills() {
    local claude_skills="$1"
    local skills_source="$2"
    local private_dir="$3"
    local lock_file="$4"
    local inventory_sh="$5"

    [ -d "$claude_skills" ] || return 0
    [ ! -L "$claude_skills" ] || return 0
    [ -d "$skills_source" ] || return 0
    [ -f "$lock_file" ] && [ -r "$lock_file" ] || return 0

    local quipu_out
    if ! quipu_out="$(collect_quipu_skill_names "$inventory_sh")"; then
        if declare -F log >/dev/null 2>&1; then
            log "Could not read quipu skill names from $inventory_sh; skipping pre-APM orphan prune" "WARNING"
        else
            echo "WARNING: could not read quipu skill names from $inventory_sh; skipping pre-APM orphan prune" >&2
        fi
        return 0
    fi

    local keep=$'\n' name entry
    for name in "${SKILL_TOOL_OWNED_NAMES[@]}"; do
        keep="${keep}${name}"$'\n'
    done

    for entry in "$skills_source"/*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        name="${entry##*/}"
        case "$name" in
        "" | . | .. | */*) continue ;;
        esac
        keep="${keep}${name}"$'\n'
    done

    while IFS= read -r name; do
        [ -n "$name" ] && keep="${keep}${name}"$'\n'
    done < <(collect_apm_skill_names "$lock_file")

    while IFS= read -r name; do
        [ -n "$name" ] && keep="${keep}${name}"$'\n'
    done < <(collect_private_skill_names "$private_dir")

    while IFS= read -r name; do
        [ -n "$name" ] && keep="${keep}${name}"$'\n'
    done <<< "$quipu_out"

    for entry in "$claude_skills"/*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        name="${entry##*/}"
        case "$name" in
        "" | . | .. | .* | */*) continue ;;
        esac
        case "$keep" in
        *$'\n'"$name"$'\n'*) continue ;;
        esac
        rm -rf -- "$entry"
        if declare -F log >/dev/null 2>&1; then
            log "Removed stale unmanaged skill before APM install: $name" "INFO"
        else
            echo "Removed stale unmanaged skill before APM install: $name"
        fi
    done
}
