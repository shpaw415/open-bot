#!/usr/bin/env bash
set -euo pipefail
call() {
  curl --max-time 20 --fail-with-body -sS -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" -H 'Content-Type: application/json' "$@" "${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/tours"
}
usage() {
  printf '%s\n' 'ob-tour list | targets [search TEXT] | describe ID | page PATH | related ID | path ID | context | draft ID... | search TEXT | validate FILE [--plugin DIR] | create FILE | offer ID [--continue] | highlight TARGET' >&2
}
case ${1:-} in
  -h|--help|help) usage; exit 0 ;;
  list) call | jq '.tours[]|{id,title,group}' ;;
  targets)
    if [[ ${2:-} == search ]]; then
      shift 2
      IFS=' '; q="$*"
      if [[ $# -eq 0 || -z ${q//[[:space:]]/} ]]; then usage; exit 2; fi
      call -G --data-urlencode ui=search --data-urlencode "q=$q"
    elif [[ $# -gt 1 ]]; then usage; exit 2
    else call | jq '{pages,names,targets,steps:[.tours[]|{id,steps:[.steps[]|{id,page,target}]}]}'
    fi ;;
  describe|page|path|related) call -G --data-urlencode "ui=$1" --data-urlencode "q=${2:?target or page}" ;;
  context) call -G --data-urlencode ui=context ;;
  draft)
    shift
    if [[ $# -eq 0 ]]; then echo 'ob-tour draft: supply at least one target ID' >&2; exit 2; fi
    args=()
    for id in "$@"; do
      if [[ -z ${id//[[:space:]]/} ]]; then echo 'ob-tour draft: target ID must not be empty' >&2; exit 2; fi
      args+=(--data-urlencode "target=$id")
    done
    call -G --data-urlencode ui=draft "${args[@]}" ;;
  search)
    shift
    IFS=' '; q="$*"
    if [[ $# -eq 0 || -z ${q//[[:space:]]/} ]]; then usage; exit 2; fi
    call | jq --arg q "$q" '.tours[]|select(tostring|ascii_downcase|contains($q|ascii_downcase))' ;;
  create|validate)
    file=${2:?file}
    context='{}'
    if [[ $# -gt 2 ]]; then
      if [[ $1 != validate || $# -ne 4 || $3 != --plugin || -z $4 ]]; then usage; exit 2; fi
      path=${4%/}/open-bot.plugin.json
      # Only app tabs can host plugin tour steps.
      if [[ ! -f $path ]] || ! context=$(jq -ec '
        select((.id | type == "string" and length > 0) and ((.dashboard.tabs // []) | type == "array"))
        | {plugin:{id, tabs:[.dashboard.tabs[]? | select(.kind == "app") | .id]}}
      ' "$path"); then
        printf 'ob-tour validate: %s has no valid open-bot.plugin.json with a plugin id and app tabs\n' "$4" >&2
        exit 2
      fi
    fi
    # Read the whole file before sending a request. Keep the tour off argv.
    payload=$(jq -ec --arg op "$1" --argjson context "$context" '{op:$op,tour:.} + $context' -- "$file")
    call --data-binary @- <<<"$payload"
    ;;
  offer)
    id=${2:?tour id}
    if [[ -z ${id//[[:space:]]/} || $# -gt 3 || ( $# -eq 3 && ( $3 != --continue || $id == library ) ) ]]; then usage; exit 2; fi
    if [[ $id != library ]] && ! call | jq -e --arg id "$id" 'any(.tours[];.id==$id)' >/dev/null; then
      printf 'ob-tour offer: unknown or unavailable tour: %s\n' "$id" >&2
      exit 1
    fi
    suffix=''
    if [[ ${3:-} == --continue ]]; then suffix=:continue; fi
    printf '[[ob-tour:%s%s]]\n' "$id" "$suffix" ;;
  highlight)
    call | jq -er --arg n "${2:?target}" 'if any(.targets[]?;.id==$n) then "[[ob-tour:target.\($n):highlight]]" else
      [.tours[] as $t|$t.steps[]|select(.target==$n)|"[[ob-tour:\($t.id)/\(.id):highlight]]"] |
      if length==1 then .[0] else error("Unknown or ambiguous target; use targets search and a qualified ID") end end' ;;
  *) usage; exit 2 ;;
esac
