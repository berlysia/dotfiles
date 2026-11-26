#!/bin/bash
set -euo pipefail
bash "$HOME/__rendered.sh"
for dest in "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.gemini/config/skills"; do
  for name in quipu quipu-card tanteki; do [ -f "$dest/$name/SKILL.md" ]; done
  [ ! -e "$dest/unapproved" ]
  # quipu ships the MIT notice for the card next to SKILL.md; the whole directory is synced.
  for name in quipu quipu-card; do grep -q "Copyright" "$dest/$name/NOTICE.md"; done
done
