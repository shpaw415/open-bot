#!/bin/sh
set -eu
if [ "${1:-}" = switch ]; then
  shift
  [ "$#" -ge 5 ] && [ "$#" -le 6 ] || exit 1
  export OB_CHROME_SWITCH=1
  exec /opt/open-bot/screen-up.sh "$@"
fi
exec /usr/bin/python3 -I /opt/open-bot/chrome-profile.py "$@"
