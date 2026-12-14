#!/usr/bin/env bash
set -euo pipefail
call() {
  curl --max-time 20 --fail-with-body -sS -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" -H 'Content-Type: application/json' "$@" "${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/tours"
}
case ${1:-} in
  list) call | jq '.tours[]|{id,title,group}' ;;
  targets) call | jq '{pages,names,steps:[.tours[]|{id,steps:[.steps[]|{id,page,target}]}]}' ;;
  search) call | jq --arg q "${2:?query}" '.tours[]|select(tostring|ascii_downcase|contains($q|ascii_downcase))' ;;
  create|validate) jq -ec --arg op "$1" '{op:$op,tour:.}' "${2:?file}" | call --data-binary @- ;;
  offer)
    id=${2:?tour id}
    if [[ $id != library ]]; then call | jq -e --arg id "$id" 'any(.tours[];.id==$id)' >/dev/null; fi
    suffix=''
    if [[ ${3:-} == --continue ]]; then suffix=:continue; fi
    printf '[[ob-tour:%s%s]]\n' "$id" "$suffix" ;;
  highlight)
    call | jq -er --arg n "${2:?target}" 'first(.tours[] as $t|$t.steps[]|select(.target==$n)|"[[ob-tour:\($t.id)/\(.id):highlight]]") // error("No matching target")' ;;
  *) printf '%s\n' 'ob-tour list | targets | search TEXT | validate FILE | create FILE | offer ID [--continue] | highlight TARGET' >&2; exit 2 ;;
esac
