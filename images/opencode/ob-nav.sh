#!/bin/sh
set -eu
prev=""
session=""
for arg in "$@"; do
  if [ "$prev" = "--session" ]; then
    session=$arg
  fi
  prev=$arg
done
if [ -n "$session" ]; then
  [ ! -d /run/open-bot/screens/.commands ] || . /opt/open-bot/screen-guard.sh
  if [ -z "${OB_COMMAND_TICKET:-}" ]; then /opt/open-bot/screen-heal.sh "$session" >&2 || exit $?; fi
fi
exec bun /opt/open-bot/nav/ob-nav.ts "$@"
