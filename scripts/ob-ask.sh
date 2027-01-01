#!/bin/sh
# ob-ask — put one question to the user from inside a conversation and stop.
# Talks to the open-bot control plane; never prints the auth token.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-ask ui --session ID (--json FILE | --react FILE.tsx | --html FILE) [--title TITLE] [--message TEXT] [--size small|medium|large|fullscreen] [--display-only] [--ttl 30m|2h|1d]
  JSON example: {"title":"Design","components":[{"type":"color","id":"brand","label":"Color","default":"#336699"}]}
  Use 1-48 components. Fields need unique id and label. Optional default, required.
  text, textarea, date, color, checkbox, switch, number/slider (min,max),
  select/radio (options: string array), heading/paragraph (text only).
  For custom views prefer --react FILE.tsx --title TITLE. Export a default component receiving
  {dialog, language}. Import React and @open-bot/plugin-ui only. App and mount are supplied.
  Example: export default function View({dialog}) { return <button onClick={()=>dialog.submit({size:36})}>Review</button> }
  HTML needs --title. Self-contained inline JS/CSS only. Call openbot.dialog.submit({key:value})
  to propose JSON for user review. openbot.dialog.setDraft(object), getData(), resize(px), cancel().
  File <= 96 KB, HTML <= 65536 characters, reply <= 8192 characters. No secrets or approvals.
  --display-only posts a view without waiting or returning data. Otherwise stop as below.
  ob-ask help-mode --session ID --title TASK --lang en|fr
  ob-ask plugin-plan --session ID --plugin SLUG --effort minimal|medium|high --title TITLE --context PLAN [--ttl 30m|2h|1d]
  ob-ask question --session ID --title TITLE --message TEXT [--context DETAILS] [--ttl 30m|2h|1d]
  ob-ask choice --session ID --title TITLE --message TEXT [--context DETAILS] --option TEXT [--option TEXT]... [--recommended N] [--ttl 30m|2h|1d]
  ob-ask confirm --session ID --title TITLE --message TEXT [--context DETAILS] [--ttl 30m|2h|1d]
  ob-ask attention --session ID --title TITLE --message TEXT [--context DETAILS] [--ttl 30m|2h|1d]

Asks the user of thread ID (your own session id — a conversation, a council
member or a background job) and prints one JSON line. question is a free-text
answer; choice is 2 to 8 options with an optional 1-based recommended one;
help-mode asks who should do the named task, without granting approval;
plugin-plan asks in the foreground conversation to start this revision,
request changes or pause. Use a stable plugin ID and a complete plan of
at most 2000 characters. No permission to install or publish is granted.
confirm is ONE exact action — its targets and consequences in --message.
attention asks the user to take control of the VNC screen and confirm when
done. Never request a password, verification code, key or permission change.
Use it only when the user alone can unblock the work; otherwise decide and
continue. Ask in the user's language. --ttl bounds how long the request
waits (5 minutes to 7 days, default 7 days); an expired one is never answered.

File the request, then END YOUR TURN at once and wait: the answer arrives as
the thread's next prompt. Do not poll and do not act before it. One request
per turn, and nothing but that answer authorizes a confirmed action. A
council member's coordinator is told the member waits; the user answers in
the dashboard.

Exit 0 filed; 1 refused (the reason is printed); 2 usage; 3 no answer from
the control plane — the request may or may not have been filed, so do NOT
repeat it: end the turn and wait.
EOF
}

need() {
  echo "ob-ask: $1 needs a value" >&2
  usage
  exit 2
}

[ $# -ge 1 ] || { usage; exit 2; }
kind="$1"
shift
case "$kind" in
  help-mode) mapped=help-mode ;;
  plugin-plan) mapped=plugin-plan ;;
  ui) mapped=ui ;;
  question) mapped=information ;;
  choice) mapped=decision ;;
  confirm) mapped=approval ;;
  # The user's hands on this thread's screen: a plain question that names it.
  attention) mapped=information ;;
  -h|--help|help)
    usage
    exit 0
    ;;
  *)
    echo "ob-ask: unknown request kind: $kind" >&2
    usage
    exit 2
    ;;
esac

engine="" file="" size="" display=false
session=""
plugin=""
effort=""
lang=""
title=""
message=""
context=""
options=""
recommended=""
ttl=""
extra=""
while [ $# -gt 0 ]; do
  case "$1" in
    --plugin|--effort)
      [ "$kind" = plugin-plan ] && [ $# -ge 2 ] || { usage; exit 2; }
      case "$1" in
        --plugin) plugin=$2 ;;
        --effort) effort=$2 ;;
      esac
      shift 2 ;;
    --html|--json|--react)
      [ "$kind" = ui ] && [ -z "$engine" ] && [ $# -ge 2 ] || { usage; exit 2; }
      engine=${1#--} file=$2
      shift 2 ;;
    --size)
      [ "$kind" = ui ] && [ $# -ge 2 ] || { usage; exit 2; }
      case "$2" in small|medium|large|fullscreen) size=$2 ;; *) usage; exit 2 ;; esac
      shift 2 ;;
    --display-only)
      [ "$kind" = ui ] || { usage; exit 2; }
      display=true
      shift ;;
    --lang)
      [ "$kind" = help-mode ] && [ $# -ge 2 ] || { usage; exit 2; }
      lang=$2
      shift 2
      ;;
    --session)
      [ $# -ge 2 ] || need "$1"
      session="$2"
      shift 2
      ;;
    --title)
      [ $# -ge 2 ] || need "$1"
      title="$2"
      shift 2
      ;;
    --message)
      [ "$kind" != plugin-plan ] || { usage; exit 2; }
      [ $# -ge 2 ] || need "$1"
      message="$2"
      extra=1
      shift 2
      ;;
    --context)
      [ $# -ge 2 ] || need "$1"
      context="$2"
      extra=1
      shift 2
      ;;
    --option)
      [ $# -ge 2 ] || need "$1"
      # Each option becomes its own JSON string as it arrives, so an option
      # may hold quotes, newlines or anything jq would otherwise read.
      options="${options:+$options,}$(jq -cn --arg text "$2" '$text')"
      extra=1
      shift 2
      ;;
    --recommended)
      [ $# -ge 2 ] || need "$1"
      case "$2" in
        '' | *[!0-9]*)
          echo "ob-ask: --recommended needs a whole option number (1, 2, ...)" >&2
          usage
          exit 2
          ;;
      esac
      recommended="$2"
      extra=1
      shift 2
      ;;
    --ttl)
      [ $# -ge 2 ] || need "$1"
      ttl="$2"
      extra=1
      shift 2
      ;;
    *)
      echo "ob-ask: unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
done
if [ "$kind" = help-mode ]; then
  [ -n "$session" ] && [ -n "$title" ] || {
    echo "ob-ask: help-mode requires --session, --title and --lang en|fr" >&2
    usage
    exit 2
  }
  [ -z "$extra" ] || {
    echo "ob-ask: help-mode only accepts --session, --title and --lang en|fr" >&2
    usage
    exit 2
  }
  case "$lang" in
    en|fr) ;;
    *)
      echo "ob-ask: help-mode requires --lang en or fr" >&2
      usage
      exit 2
      ;;
  esac
  body=$(jq -cn --arg session "$session" --arg title "$title" --arg lang "$lang" \
    '{kind:"help-mode",session:$session,title:$title,lang:$lang}')
else
if [ "$kind" = ui ]; then
  [ -n "$session" ] && [ -f "$file" ] && [ -r "$file" ] && [ "$(wc -c < "$file")" -le 96000 ] &&
    [ -z "$context$options$recommended" ] || { usage; exit 2; }
elif [ "$kind" = plugin-plan ]; then
  [ -n "$session" ] && [ -n "$title" ] && [ -n "$plugin" ] && [ -n "$context" ] &&
    [ -z "$options$recommended" ] || { usage; exit 2; }
  case "$effort" in minimal|medium|high) ;; *) usage; exit 2 ;; esac
elif [ -z "$session" ] || [ -z "$title" ] || [ -z "$message" ]; then
  echo "ob-ask: --session, --title and --message are required" >&2
  usage
  exit 2
fi
[ -n "$recommended" ] && recommended_json="$recommended" || recommended_json=null
# --ttl as whole minutes: a bare number, or one followed by m, h or d.
ttl_json=null
if [ -n "$ttl" ]; then
  number="${ttl%[mhd]}"
  unit="${ttl#"$number"}"
  case "$number" in
    '' | *[!0-9]*)
      echo "ob-ask: --ttl is a number of minutes, or one with m, h or d (30m, 2h, 1d)" >&2
      usage
      exit 2
      ;;
  esac
  case "$unit" in
    '' | m) minutes=$number ;;
    h) minutes=$((number * 60)) ;;
    d) minutes=$((number * 1440)) ;;
  esac
  ttl_json=$minutes
fi
if [ "$kind" = ui ]; then
  if [ "$engine" = react ]; then
    [ -n "$title" ] || { usage; exit 2; }
    compiled=$(mktemp)
    trap 'rm -f "$compiled"' EXIT
    bun --install=disable --no-env-file --config=/opt/open-bot/empty-bunfig.toml /opt/open-bot/react-dialog.js < "$file" > "$compiled" || exit 2
    file=$compiled
  fi
  body=$(jq -cne --arg session "$session" --arg engine "$engine" --arg title "$title" --arg message "$message" \
    --arg size "$size" --argjson ttl "$ttl_json" --argjson display "$display" --rawfile input "$file" '
    (if $engine=="json" then ($input|fromjson) else {html:$input} end) as $doc |
    {kind:"ui",session:$session,ttl:$ttl,
     title:(if $title!="" then $title else $doc.title end),
     question:(if $message!="" then $message else ($doc.message // "") end),
     ui:(($doc|del(.title,.message)) + {engine:$engine,displayOnly:$display,
      size:(if $size!="" then $size else ($doc.size // "medium") end)})}
    | select((.title|type)=="string" and (.title|length)>0)') || { usage; exit 2; }
elif [ "$kind" = plugin-plan ]; then
  body=$(jq -cn --arg session "$session" --arg plugin "$plugin" --arg effort "$effort" \
    --arg title "$title" --arg context "$context" --argjson ttl "$ttl_json" \
    '{kind:"plugin-plan",session:$session,plugin:$plugin,effort:$effort,title:$title,context:$context,ttl:$ttl}')
else
screen_json=false
[ "$kind" = attention ] && screen_json=true

body=$(jq -cn --arg session "$session" --arg kind "$mapped" \
  --arg title "$title" --arg question "$message" --arg context "$context" \
  --argjson options "[$options]" --argjson recommended "$recommended_json" \
  --argjson ttl "$ttl_json" --argjson screen "$screen_json" \
  '{session:$session, kind:$kind, title:$title, question:$question,
    context:$context, options:$options, recommended:$recommended,
    ttl:$ttl, screen:$screen}')
fi
fi

# One request, never replayed: a lost answer is an unknown outcome, not a
# failure, and repeating the ask could file it twice.
out=""
rc=0
if [ "$kind" = ui ]; then
  set -- --data-binary @-
else
  set -- -d "$body"
fi
out=$(printf '%s' "$body" | curl -sS --connect-timeout 5 --max-time 35 -X POST \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  "$@" --write-out '\n%{http_code}' "$BASE/api/ask") || rc=$?
transport() {
  retryable=false
  case "$1" in 6|7|18|28|52|55|56) retryable=true ;; esac
  printf '{"code":"transport_unavailable","retryable":%s,"error":"request to the control plane failed or timed out (curl %s) — the request may or may not have been filed; do NOT repeat it: end the turn and wait for the answer in the conversation"}\n' \
    "$retryable" "$1"
  echo "ob-ask: no answer from the control plane; do not repeat the request — end the turn and wait" >&2
  exit 3
}
[ "$rc" -ne 0 ] && transport "$rc"
newline='
'
http=${out##*"$newline"}
case "$http" in
  [1-5][0-9][0-9]) out=${out%"$newline"*} ;;
  *) transport 0 ;;
esac
case "$http" in
  2*)
    printf '%s' "$out" | jq '{waiting, question, thread, next}'
    ;;
  *)
    reason=$(printf '%s' "$out" | jq -r '.error // empty' 2>/dev/null) || reason=""
    [ -n "$reason" ] || reason="the control plane refused the request (HTTP $http)"
    echo "ob-ask: $reason" >&2
    exit 1
    ;;
esac
