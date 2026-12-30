#!/bin/sh
set -eu
if [ "${1:-}" != "--session" ] || [ -z "${2:-}" ]; then
  echo "usage: ob-chrome --session SESSION navigate URL | tab [list [--full]|new [URL]|close [N] [--last]|switch N] | newtab URL | tabs [--full] | switch N | closetab [N] [--last] | dialog stay|leave [--text TEXT] | url [--frame[=MATCH]] | back | forward | reload [--fresh] [--frame[=MATCH]] | cache clear [--origin URL] [--cookies] [--reload] | console [--frame] [--level L] [--all | --since ISO|+5m] [--origin URL] [--limit N] [--clear] | network [--frame] [N] [--body] | metrics | dom | eval [--frame[=MATCH]] [--raw] [--timeout SEC] JS | storage idb ORIGIN [DB [STORE]] [--limit N] | viewport [list | mobile [PRESET] | PRESET | WxH [--dpr N] [--landscape] [--desktop] | rotate | off]" >&2
  echo "SESSION is the screen id in the system instructions. Every call prints one JSON line; on a typed receipt exit 1 is a definite refusal, 2 sent-but-unverified, 3 waitable (usage and connection errors exit 1 with no JSON line)." >&2
  echo "       ob-chrome --session SESSION emulate color-scheme light|dark|auto" >&2
  echo "       ob-chrome --session SESSION login --list (local service names, aliases and destinations)" >&2
  echo "       ob-chrome --session SESSION login SERVICE (e.g. outlook, outlook-work, etsy, aliexpress, alibaba, newegg-ca)" >&2
  echo "       Use openai for ChatGPT, anthropic for Claude and zai for Z.ai Chat. Use openai-platform or claude-console for developer sites. Website sign-in leaves model access unchanged." >&2
  echo "       Keep stores and accounts separate. Google Account only, never third-party OAuth." >&2
  echo "       Run once without searching for or opening a login page. No credentials or vault. When waiting=true, point to “Connect to [site]” and end the turn." >&2
  echo "       The guide adapts verified first-party forms and reports confirmed changes to Open-Bot automatically. Never repeat a login to test it." >&2
  echo "       The owner submits each step in Open-Bot's connection modal. Never give browser instructions, operate the screen or retry." >&2
  echo "       After the owner confirms the account, Open-Bot resumes the task automatically in this thread's regular Chrome. Leave the account signed in." >&2
  echo "       For other sites use ob-chrome --session SESSION login HTTPS_LOGIN_URL | vault REQUEST read|click X Y|type X Y TEXT|scroll DY|navigate /path|close" >&2
  echo "       ob-chrome --session SESSION login status OPERATION_ID (lost replies only, never retry or change the site)" >&2
  echo "       ob-chrome --session SESSION sign-in HTTPS_ORIGIN (one-time private report; end turn)" >&2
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
if [ "${1:-}" = login ]; then
  mode=auto
  case "${2:-}" in
    discover) mode=discover; shift ;;
    status) [ "$#" = 3 ] || exit 2; exec ob-ask website --session "$session" --mode status --operation "$3" ;;
    select) [ "$#" = 5 ] || exit 2; exec ob-ask website --session "$session" --mode select --discovery "$3" --revision "$4" --handle "$5" ;;
    request)
      [ "$#" -ge 8 ] || exit 2
      id=$3 revision=$4; shift 4
      case "$*" in *--session*|*--mode*|*--operation*|*--revision*|*--discovery*) exit 2;; esac
      exec ob-ask website --session "$session" --mode request --discovery "$id" --revision "$revision" "$@" ;;
  esac
  [ "$#" = 2 ] || exit 1
  cli=/opt/open-bot/nav/desktop-login-cli.ts
  # In the source checkout use the same module copied into the desktop image.
  if [ "${0##*/}" = ob-chrome.sh ]; then
    cli="$(dirname "$0")/../../apps/control/src/nav/desktop-login-cli.ts"
  fi
  if [ "$mode:$2" = auto:--list ]; then
    exec bun --no-env-file "$cli" --list
  fi
  url=$(bun --no-env-file "$cli" "$mode" "$2")
  site=${url#https://}
  origin=https://${site%%/*}
  path=${url#"$origin"}
  exec ob-ask website --session "$session" --mode "$mode" --origin "$origin" --path "${path:-/}"
fi
if [ "${1:-}" = vault ]; then
  [ "$#" -ge 3 ] || exit 1
  id=$2
  shift 2
  body=$(jq -cn --arg id "$id" --arg session "$session" '{kind:"website-action",$session,$id,args:$ARGS.positional}' --args -- "$@")
  exec curl --fail-with-body -sS --max-time 25 -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" -H "Content-Type: application/json" -d "$body" "${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/ask"
fi
if [ "${1:-}" = sign-in ]; then
  [ "$#" = 2 ] || exit 1
  exec ob-ask sign-in --session "$session" --origin "$2"
fi
mode=demand
case "${1:-}" in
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
    echo "Sign-in is in progress. Wait for Open-Bot to resume the task." >&2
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
exec bun /opt/open-bot/nav/chrome.ts "$port" "$session" "$@"
