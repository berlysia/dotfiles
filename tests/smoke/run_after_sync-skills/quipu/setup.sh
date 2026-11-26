#!/bin/bash
set -euo pipefail
for name in quipu quipu-card unapproved; do
  mkdir -p "$HOME/.local/share/quipu-builds/test/skills/$name"
  echo "$name" >"$HOME/.local/share/quipu-builds/test/skills/$name/SKILL.md"
done
for name in quipu quipu-card; do
  echo "Copyright (c) 2026 nanaism" >"$HOME/.local/share/quipu-builds/test/skills/$name/NOTICE.md"
done
ln -s "$HOME/.local/share/quipu-builds/test" "$HOME/.local/share/quipu-active"
