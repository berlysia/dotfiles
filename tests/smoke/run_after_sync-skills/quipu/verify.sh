#!/bin/bash
set -euo pipefail
bash "$HOME/__rendered.sh"
for dest in "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.gemini/config/skills"; do
  for name in quipu quipu-card tanteki; do [ -f "$dest/$name/SKILL.md" ]; done
  [ ! -e "$dest/unapproved" ]
done
