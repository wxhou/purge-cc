#!/usr/bin/env bash
# Typecheck the hooks module. Claude Code writes .claude-plugin/types/ beside a
# plugin the first time it loads that folder; a fresh clone has none of it.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
types="$root/.claude-plugin/types/tsconfig.json"

if [ ! -f "$types" ]; then
  echo "missing $types" >&2
  echo "Claude Code generates it when it loads the plugin. Run this once, then retry:" >&2
  echo "  claude --plugin-dir \"$root\"" >&2
  exit 1
fi

exec npx --yes tsc -p "$root/tsconfig.json"
