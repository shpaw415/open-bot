#!/bin/sh
set -eu
if [ "${1:-}" != "--session" ] || [ -z "${2:-}" ]; then
  echo "usage: ob-page --session SESSION read [--frame[=MATCH]] [--selector CSS] [--name TEXT] | scroll [--frame[=MATCH]] down|up [pages] | click [--frame[=MATCH]] ID | type [--frame[=MATCH]] ID TEXT | type-secret ID --origin ORIGIN [--kind otp|password] (secret on stdin) | upload [--frame[=MATCH]] ID PATH [PATH...]" >&2
  echo "SESSION is the screen id in the system instructions." >&2
  exit 1
fi
session=$2
shift 2
if [ "${#session}" -gt 128 ]; then
  echo "bad session" >&2
  exit 1
fi
case "$session" in
  *[!A-Za-z0-9_-]* | "")
    echo "bad session" >&2
    exit 1
    ;;
esac
[ ! -d /run/open-bot/screens/.commands ] || . /opt/open-bot/screen-guard.sh
file=/home/agent/.open-bot/vnc/$session
portfile=/home/agent/.open-bot/cdp/$session
# The vnc file disappears when a screen is stopped, but the cdp port file
# survives — that combination is a healable dead screen, not "no screen".
if [ ! -s "$file" ] || [ ! -s "$portfile" ]; then
  /opt/open-bot/screen-ensure.sh "$session" || exit $?
fi
if [ -f "${file}.login" ]; then
  echo "Sign-in is in progress. Wait for Open-Bot to resume the task." >&2
  exit 1
fi
if [ -f "${file}.hold" ]; then
  echo "The user has this screen. Stop input until they say they are done on the screen." >&2
  exit 1
fi
# No pre-flight heal here: page.ts heals and retries on its own when the
# screen or browser is actually unreachable, so healthy calls stay lean.
port=$(cat "$portfile" 2>/dev/null || echo 0)
case "$port" in
  922[4-9] | 923[01]) ;;
  *)
    echo "no screen for $session" >&2
    exit 1
    ;;
esac
exec bun /opt/open-bot/nav/page.ts "$port" "$session" "$@"
