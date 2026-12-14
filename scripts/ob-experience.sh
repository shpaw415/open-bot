#!/bin/sh
set -eu
usage(){ printf '%s\n' 'ob-experience SESSION find QUERY | learn TITLE LESSON [PLUGIN] | result FILE ok|failed|invalid' >&2; exit 2; }
[ "$#" -ge 3 ] || usage
case "$2:$#" in
  find:3) data=$(jq -cn --arg query "$3" '{query:$query}');;
  learn:4|learn:5) data=$(jq -cn --arg title "$3" --arg body "$4" --arg plugin "${5:-}" '{title:$title,body:$body} + (if $plugin=="" then {} else {plugin:$plugin} end)');;
  result:4) data=$(jq -cn --arg id "$3" --arg result "$4" '{id:$id,result:$result}');;
  *) usage;;
esac
printf '%s' "$data" | jq -c --arg session "$1" --arg action "$2" '. + {session:$session,action:$action}' | curl -sS --max-time 15 --fail-with-body -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" -H 'Content-Type: application/json' --data-binary @- "${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/experiences/agent"
