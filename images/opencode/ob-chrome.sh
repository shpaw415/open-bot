#!/bin/sh
set -eu
if [ "${1:-}" != "--session" ] || [ -z "${2:-}" ]; then
  echo "usage: ob-chrome --session SESSION navigate URL | tab [list [--full]|new [URL]|close [N] [--last]|switch N] | share protect SOURCE_ID RECEIVER_ID | share status | share publish SOURCE_ID RECEIVER_ID PLUGIN [--audio] | share release SOURCE_ID RECEIVER_ID | newtab URL | tabs [--full] | switch N | closetab [N] [--last] | dialog stay|leave [--text TEXT] | url [--frame[=MATCH]] | back | forward | reload [--fresh] [--frame[=MATCH]] | cache clear [--origin URL] [--cookies] [--reload] | console [--frame] [--level L] [--all | --since ISO|+5m] [--origin URL] [--limit N] [--clear] | network [--frame] [N] [--body] | metrics | dom | eval [--frame[=MATCH]] [--raw] [--timeout SEC] JS | storage idb ORIGIN [DB [STORE]] [--limit N] | viewport [list | mobile [PRESET] | PRESET | WxH [--dpr N] [--landscape] [--desktop] | rotate | off]" >&2
  echo "SESSION is the screen id in the system instructions. Every call prints one JSON line; on a typed receipt exit 1 is a definite refusal, 2 sent-but-unverified, 3 waitable (usage and connection errors exit 1 with no JSON line)." >&2
  echo "       ob-chrome --session SESSION emulate color-scheme light|dark|auto" >&2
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
mode=demand
case "${1:-}" in
  share)
    mode=existing
    case "${2:-}" in
      protect|release) guard_exclusive=1 ;;
      status|publish) ;;
      *) exit 1 ;;
    esac ;;
  tabs|closetab) mode=existing ;;
  tab)
    case "${2:-list}" in
      list|ls|close|rm|remove) mode=existing ;;
      new|open|create) ;;
      switch|select|use) [ "$#" -ge 3 ] || exit 1 ;;
      *) exit 1 ;;
    esac ;;
  navigate|dialog|eval) [ "$#" -ge 2 ] || exit 1 ;;
  viewport)
    case "${2:-status}" in status|off) mode=existing ;; esac
    if [ "${2:-}" = list ] && [ "$#" -eq 2 ]; then
      exec bun /opt/open-bot/nav/chrome.ts 0 "$session" "$@"
    fi ;;
  newtab|switch|url|back|forward|reload|console|network|metrics|dom|storage|cache|emulate) ;;
  *) exit 1 ;;
esac
file=/home/agent/.open-bot/vnc/$session
portfile=/home/agent/.open-bot/cdp/$session
check_screen_access() {
  if [ -f "${file}.login" ]; then
    echo "Screen reserved. Wait for the user to return control." >&2
    exit 1
  fi
  if [ -f "${file}.hold" ]; then
    echo "The user has this screen. Stop input until they say they are done on the screen." >&2
    exit 1
  fi
}
check_screen_access
if [ "$mode" = existing ]; then guard_no_wake=1; fi
. /opt/open-bot/screen-guard.sh
check_screen_access
# No pre-flight heal here: chrome.ts heals and retries on its own when the
# screen or browser is actually unreachable, so healthy calls stay lean.
portfile=/home/agent/.open-bot/cdp/$session
port=$(cat "$portfile" 2>/dev/null || echo 0)
case "$port" in
  922[4-9] | 923[01]) ;;
  *)
    echo "no screen for $session" >&2
    exit 1
    ;;
esac
# Keep tab selection and cleanup reservations under the same managed home
# as the verified screen bindings, even from a shell with a different HOME.
export HOME=/home/agent
if [ "$1" = share ] && [ "$2" = publish ]; then
  # Long-lived delivery must never hold up takeover or profile changes.
  exec 7<&-
  shift 2
  exec bun /opt/open-bot/nav/publish-tab.ts "$session" "$@"
fi
exec bun /opt/open-bot/nav/chrome.ts "$port" "$session" "$@"
