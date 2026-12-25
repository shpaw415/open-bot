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
  ob-ask website --session ID --origin HTTPS_ORIGIN [--path /login] (website sign-in)
  ob-ask sign-in --session ID --origin HTTPS_ORIGIN (configured report only; no secrets)
  ob-ask help-mode --session ID --title TASK --lang en|fr
  ob-ask question --session ID --title TITLE --message TEXT [--context DETAILS] [--ttl 30m|2h|1d]
  ob-ask choice --session ID --title TITLE --message TEXT [--context DETAILS] --option TEXT [--option TEXT]... [--recommended N] [--ttl 30m|2h|1d]
  ob-ask confirm --session ID --title TITLE --message TEXT [--context DETAILS] [--ttl 30m|2h|1d]
  ob-ask attention --session ID --title TITLE --message TEXT [--context DETAILS] [--ttl 30m|2h|1d]

Asks the user of thread ID (your own session id — a conversation, a council
member or a background job) and prints one JSON line. question is a free-text
answer; choice is 2 to 8 options with an optional 1-based recommended one;
help-mode asks who should do the named task, without granting approval;
confirm is ONE exact action — its targets and consequences in --message.
For website login use ob-chrome --session ID login SERVICE once. Run
ob-chrome --session ID login --list locally for names, aliases and destinations.
Keep stores separate. Use outlook for personal mail and outlook-work for work
or school. Google Account only, never third-party OAuth. Do not search for
or open a login page, use the vault or ask for credentials. When waiting=true,
point to “Connect to [site]” and end the turn. The owner signs in through Open-Bot's
connection modal. Never give browser instructions or operate the screen.
After the owner confirms the account, Open-Bot resumes the task automatically
in this thread's Chrome. For other sites use an HTTPS login URL instead of SERVICE.
For a lost reply use login status OPERATION_ID. On a blocker, stop without
trying another path or a shared-screen login.
attention hands the user the screen for a non-secret human check and their
answer says it is done. Never ask for a secret, a key or a permission change.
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
  sign-in|website) mapped=$kind ;;
  help-mode) mapped=help-mode ;;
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
lang=""
origin=""
login_path="/"
mode=auto operation="" discovery="" revision="" handle="" identifier="" password_field="" submit=""
title=""
message=""
context=""
options=""
recommended=""
ttl=""
extra=""
while [ $# -gt 0 ]; do
  case "$1" in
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
    --mode|--operation|--discovery|--revision|--handle|--identifier|--password|--submit)
      [ "$kind" = website ] && [ $# -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
      case "$1" in
        --mode) mode=$2 ;;
        --operation) operation=$2 ;;
        --discovery) discovery=$2 ;;
        --revision) revision=$2 ;;
        --handle) handle=$2 ;;
        --identifier) identifier=$2 ;;
        --password) password_field=$2 ;;
        --submit) submit=$2 ;;
      esac
      shift 2 ;;
    --path)
      [ "$kind" = website ] && [ $# -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
      login_path=$2
      shift 2
      ;;
    --origin)
      [ $# -ge 2 ] || need "$1"
      origin=$2
      extra=1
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
elif [ "$kind" = website ]; then
  [ -n "$session" ] || { usage; exit 2; }
  case "$mode" in
    auto|discover) [ -n "$origin" ] || exit 2 ;;
    select) [ -n "$discovery" ] && [ -n "$revision" ] && [ -n "$handle" ] || exit 2 ;;
    request) [ -n "$discovery" ] && [ -n "$revision" ] && [ -n "$identifier" ] && [ -n "$submit" ] || exit 2 ;;
    status) [ -n "$operation" ] || exit 2 ;;
    *) exit 2 ;;
  esac
  [ -n "$operation" ] || operation=$(cat /proc/sys/kernel/random/uuid)
  for opaque in "$operation" "$discovery" "$revision" "$handle" "$identifier" "$password_field" "$submit"; do
    [ -z "$opaque" ] && continue
    [ "${#opaque}" = 36 ] && printf '%s' "$opaque" | grep -Eq '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' || exit 2
  done
  body=$(jq -cn --arg session "$session" --arg origin "$origin" --arg path "$login_path" \
    --arg mode "$mode" --arg operation "$operation" --arg discovery "$discovery" --arg revision "$revision" \
    --arg handle "$handle" --arg identifier "$identifier" --arg password "$password_field" --arg submit "$submit" '
    {kind:"website",version:2,$session,$mode,$operation} +
    (if $mode=="status" then {} elif $mode=="select" then {$discovery,$revision,$handle}
     elif $mode=="request" then {$discovery,$revision,mapping:({$identifier,$submit} + (if $password=="" then {} else {$password} end))}
     else {$origin,$path} end)')
elif [ "$kind" = sign-in ]; then
  [ -n "$session" ] && [ -n "$origin" ] || { usage; exit 2; }
  body=$(jq -cn --arg session "$session" --arg origin "$origin" --arg kind "$kind" '{$kind,$session,$origin}')
else
if [ "$kind" = ui ]; then
  [ -n "$session" ] && [ -f "$file" ] && [ -r "$file" ] && [ "$(wc -c < "$file")" -le 96000 ] &&
    [ -z "$context$options$recommended$origin" ] || { usage; exit 2; }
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
  if [ "$kind" = website ]; then
    jq -cn --arg operation "$operation" '{state:"unknown",$operation,next:"Use login status with this operation ID. Never repeat the action."}'
    exit 3
  fi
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
if [ "$kind" = website ]; then
  case "$http" in
    2*) printf '%s' "$out" | jq -e 'type == "object" and (.waiting | type == "boolean")' >/dev/null 2>&1 || transport 0 ;;
    5*) transport 0 ;;
  esac
fi
case "$http" in
  2*)
    if [ "$kind" = website ]; then
      printf '%s' "$out" | jq -c --arg operation "$operation" '. + {$operation}'
    else
      printf '%s' "$out" | jq '{waiting, question, thread, next}'
    fi
    ;;
  *)
    reason=$(printf '%s' "$out" | jq -r '.error // empty' 2>/dev/null) || reason=""
    [ -n "$reason" ] || reason="the control plane refused the request (HTTP $http)"
    echo "ob-ask: $reason" >&2
    exit 1
    ;;
esac
