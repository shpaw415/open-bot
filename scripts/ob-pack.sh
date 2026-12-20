#!/usr/bin/env bash
set -euo pipefail
base="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/team-packs"
request(){ curl --max-time 90 --fail-with-body -sS -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" "$@"; }
call(){ request -H 'Content-Type: application/json' "$@" "$base"; }
usage(){
  printf '%s\n' 'ob-pack list | info ID | status | releases ID | audit | export ID | preview [--file] FILE|- | apply [--file] FILE|- [APPROVAL]' >&2
  printf '%s\n' 'Every edit op (create, save, snapshot, update, assign, publish, rollback, delete, ...) requires the current numeric catalog "version" from ob-pack list/status.' >&2
}
case ${1:-} in
 list) call | jq '{version,admin,packs:[.packs[]|del(.draft,.history)]}' ;;
 info) call | jq -e --arg id "${2:?pack ID}" '.packs[]|select(.id==$id)' ;;
 status) call | jq '{version,sync,users,groups,projects,sources,creators}' ;;
 audit) call | jq '.audit' ;;
 export) call | jq -ec --arg id "${2:?pack ID}" '{op:"export",id:$id,version}' | call --data-binary @- ;;
 releases) id="${2:?pack ID}"; request "${base}?releases=$(jq -rn --arg id "$id" '$id|@uri')" | jq '{id,plugins:[.plugins[]|{id,current,latest,error,frozen,releases:[(.releases//[])[]|{version,eligible}]}]}' ;;
 preview|apply)
  cmd="$1"
  shift
  if [ "${1:-}" = "--file" ]; then
    shift
  fi
  src="${1:-}"
  if [ -z "$src" ]; then
    echo "ob-pack: expected change.json or - (stdin)" >&2
    usage
    exit 2
  fi
  approval="${2:-}"
  if [ "$src" = "-" ]; then
    raw=$(cat)
  else
    if [ ! -r "$src" ]; then
      echo "ob-pack: cannot read input file: $src" >&2
      exit 2
    fi
    raw=$(cat -- "$src")
  fi
  if [ -z "${raw//[[:space:]]/}" ]; then
    echo "ob-pack: empty JSON input (expected object with \"op\" and numeric catalog \"version\")" >&2
    exit 2
  fi
  if ! printf '%s' "$raw" | jq -e 'type == "object"' >/dev/null 2>&1; then
    echo "ob-pack: invalid JSON input (expected a JSON object)" >&2
    exit 2
  fi
  if ! printf '%s' "$raw" | jq -e '(.op | type == "string") and (.op | length > 0)' >/dev/null 2>&1; then
    echo 'ob-pack: missing required field "op"' >&2
    exit 2
  fi
  if ! printf '%s' "$raw" | jq -e '(.version | type == "number") and (.version == (.version | floor))' >/dev/null 2>&1; then
    echo 'ob-pack: missing or invalid required catalog "version" field (run `ob-pack list` or `ob-pack status` to get the current catalog version)' >&2
    exit 2
  fi
  payload=$(printf '%s' "$raw" | jq -ec --arg cmd "$cmd" --arg approval "$approval" 'del(.preview,.approval)|if $cmd=="preview" then .preview=true elif $approval!="" then .approval=$approval else . end')
  printf '%s' "$payload" | call --data-binary @- | jq 'if .changed then {changed,version,users} else . end'
  ;;
 *) usage; exit 2 ;;
esac
