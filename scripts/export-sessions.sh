#!/usr/bin/env bash
# Copy this repository's Claude Code transcripts into sessions/raw/ (gitignored).
# Usage: scripts/export-sessions.sh [destination]
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
dest="${1:-$root/sessions/raw}"
slug="$(printf '%s' "$root" | sed 's|/|-|g')"
src="$HOME/.claude/projects/$slug"

mkdir -p "$dest"
if [ ! -d "$src" ]; then
  echo "no transcripts for project $slug; start a Claude session in $root first" >&2
  exit 0
fi

count=0
for file in "$src"/*.jsonl; do
  [ -e "$file" ] || continue
  cp "$file" "$dest/"
  count=$((count + 1))
done
echo "copied $count transcript file(s) to $dest"
