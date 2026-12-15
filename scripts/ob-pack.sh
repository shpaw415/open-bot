#!/usr/bin/env bash
set -euo pipefail
call(){ curl --max-time 90 --fail-with-body -sS -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" -H 'Content-Type: application/json' "$@" "${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/team-packs"; }
case ${1:-} in
 list) call | jq '{version,admin,packs:[.packs[]|del(.draft,.history)]}' ;;
 info) call | jq -e --arg id "${2:?pack ID}" '.packs[]|select(.id==$id)' ;;
 status) call | jq '{version,sync,users,groups,projects,sources,creators}' ;;
 audit) call | jq '.audit' ;;
 export) call | jq -ec --arg id "${2:?pack ID}" '{op:"export",id:$id,version}' | call --data-binary @- ;;
 preview|apply) jq -ec --arg cmd "$1" --arg approval "${3:-}" 'select(.op and (.version!=null))|del(.preview,.approval)|if $cmd=="preview" then .preview=true elif $approval!="" then .approval=$approval else . end' "${2:?change.json or -}" | call --data-binary @- | jq 'if .changed then {changed,version,users} else . end' ;;
 *) printf '%s\n' 'ob-pack list | info ID | status | audit | export ID | apply FILE|-' >&2; exit 2 ;;
esac
