#!/usr/bin/env bash
set -euo pipefail
call() {
  curl --max-time 20 --fail-with-body -sS -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" -H 'Content-Type: application/json' "$@" "${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/tours"
}
case ${1:-} in
  list) call | jq '.tours[]|{id,title,group}' ;;
  targets)
    if [[ ${2:-} == search ]]; then call -G --data-urlencode ui=search --data-urlencode "q=${3:?query}"
    else call | jq '{pages,names,targets,steps:[.tours[]|{id,steps:[.steps[]|{id,page,target}]}]}'
    fi ;;
  describe|page|path|related) call -G --data-urlencode "ui=$1" --data-urlencode "q=${2:?target or page}" ;;
  context) call -G --data-urlencode ui=context ;;
  draft)
    shift
    args=()
    for id in "$@"; do args+=(--data-urlencode "target=$id"); done
    call -G --data-urlencode ui=draft "${args[@]}" ;;
  search) call | jq --arg q "${2:?query}" '.tours[]|select(tostring|ascii_downcase|contains($q|ascii_downcase))' ;;
  create|validate) jq -ec --arg op "$1" '{op:$op,tour:.}' "${2:?file}" | call --data-binary @- ;;
  offer)
    id=${2:?tour id}
    if [[ $id != library ]]; then call | jq -e --arg id "$id" 'any(.tours[];.id==$id)' >/dev/null; fi
    suffix=''
    if [[ ${3:-} == --continue ]]; then suffix=:continue; fi
    printf '[[ob-tour:%s%s]]\n' "$id" "$suffix" ;;
  highlight)
    call | jq -er --arg n "${2:?target}" 'if any(.targets[]?;.id==$n) then "[[ob-tour:target.\($n):highlight]]" else
      [.tours[] as $t|$t.steps[]|select(.target==$n)|"[[ob-tour:\($t.id)/\(.id):highlight]]"] |
      if length==1 then .[0] else error("Unknown or ambiguous target; use targets search and a qualified ID") end end' ;;
  *) printf '%s\n' 'ob-tour list | targets [search TEXT] | describe ID | page PATH | related ID | path ID | context | draft ID... | search TEXT | validate FILE | create FILE | offer ID [--continue] | highlight TARGET' >&2; exit 2 ;;
esac
