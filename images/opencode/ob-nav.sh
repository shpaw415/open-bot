#!/bin/sh
set -eu
session=""
goal=""
prev=""
for arg in "$@"; do
  case "$prev" in
    --session) [ -z "$session" ] || exit 1; session=$arg ;;
    --goal) goal=$arg ;;
  esac
  prev=$arg
done
[ -n "$session" ] && [ -n "$goal" ] || exit 1
. /opt/open-bot/screen-guard.sh
exec bun /opt/open-bot/nav/ob-nav.ts "$@"
