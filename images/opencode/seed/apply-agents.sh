#!/bin/sh
# The skill stays installed so an already running OpenCode can load it after
# a mode switch. Only the Team desktop advertises it in AGENTS.md.
set -eu
seed=$(dirname "$0")/AGENTS.md
target="$HOME/.config/opencode/AGENTS.md"
mode=${1:-personal}
tmp=$(mktemp "$target.XXXXXX")
trap 'rm -f "$tmp"' EXIT

# Boot refreshes the seed. A live switch replaces only the generated index,
# preserving any other instructions on the desktop.
source=$target
if [ "${2:-}" = boot ] || [ ! -f "$target" ]; then source=$seed; fi
awk -v mode="$mode" '
  NR == FNR {
    if (/^<!-- skills:auto:start/) { capture = 1 }
    if (capture && /^- `team` — /) {
      if (mode != "team") next
      sub(/In Team mode, load/, "Team mode is enabled. Load")
    }
    if (capture) { catalog = catalog $0 ORS }
    if (/^<!-- skills:auto:end/) { capture = 0 }
    next
  }
  /^<!-- skills:auto:start/ { replacing = 1; printf "%s", catalog }
  !replacing { print }
  /^<!-- skills:auto:end/ { replacing = 0; done = 1 }
  END { if (!done || replacing || !catalog) exit 1 }
' "$seed" "$source" > "$tmp"
if ! cmp -s "$tmp" "$target"; then
  mv -f "$tmp" "$target"
fi
