#!/usr/bin/env bash
set -euo pipefail
base="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/team-packs"
request(){ curl --max-time 90 --fail-with-body -sS -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?}" "$@"; }
call(){ request -H 'Content-Type: application/json' "$@" "$base"; }
usage(){
  printf '%s\n' 'ob-pack list | info ID | status | releases ID | audit | export ID | preview [--file] FILE|- | apply [--file] FILE|- [APPROVAL]' >&2
  printf '%s\n' 'ob-pack update ID PLUGIN [--to VERSION|latest] [--draft-only] [--trial GROUP] [APPROVAL]' >&2
  printf '%s\n' 'Every edit op (create, save, snapshot, update, assign, publish, rollback, delete, ...) requires the current numeric catalog "version" from ob-pack list/status.' >&2
}
case ${1:-} in
 list) call | jq '{version,admin,packs:[.packs[]|del(.draft,.history)]}' ;;
 info) call | jq -e --arg id "${2:?pack ID}" '.packs[]|select(.id==$id)' ;;
 status) call | jq '{version,sync,users,groups,projects,sources,creators}' ;;
 audit) call | jq '.audit' ;;
 export) call | jq -ec --arg id "${2:?pack ID}" '{op:"export",id:$id,version}' | call --data-binary @- ;;
 releases) id="${2:?pack ID}"; request "${base}?releases=$(jq -rn --arg id "$id" '$id|@uri')" | jq 'if (.plugins | type) == "array" then {id,plugins:[.plugins[]|{id,current,latest,error,frozen,releases:[(.releases//[])[]|{version,eligible}]}]} else . end' ;;
 update)
  # Move a marketplace pin of the pack to another approved release. Without
  # APPROVAL this only previews: it prints the exact change for the user's
  # confirmation (`ob-ask confirm`) and nothing is written. With the approved
  # question's ID the same request is applied. The catalog version is read
  # afresh each time, so a catalog that moved in between is refused by the
  # control plane rather than applied blind.
  [ $# -ge 3 ] || { echo "ob-pack: update needs the pack ID and the plugin ID" >&2; usage; exit 2; }
  id="$2"; plugin="$3"
  shift 3
  target="latest"; publish=true; trial=""; approval=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) [ $# -ge 2 ] || { usage; exit 2; }; target="$2"; shift 2 ;;
      --draft-only) publish=false; shift ;;
      --trial) [ $# -ge 2 ] || { usage; exit 2; }; trial="$2"; shift 2 ;;
      -*) echo "ob-pack: unknown option: $1" >&2; usage; exit 2 ;;
      *) [ -z "$approval" ] || { echo "ob-pack: unexpected argument: $1" >&2; usage; exit 2; }; approval="$1"; shift ;;
    esac
  done
  [ -n "$target" ] || { echo 'ob-pack: --to needs a stable version or "latest"' >&2; exit 2; }
  version=$(call | jq -r '.version // empty')
  [ -n "$version" ] || { echo "ob-pack: the control plane did not answer with a catalog version" >&2; exit 3; }
  body=$(jq -n --arg id "$id" --arg plugin "$plugin" --arg target "$target" --argjson publish "$publish" --arg trial "$trial" --argjson version "$version" --arg approval "$approval" '{op:"update",id:$id,plugin:$plugin,target:$target,publish:$publish,version:$version} + (if $trial != "" then {trial:$trial} else {} end) + (if $approval != "" then {approval:$approval} else {preview:true} end)')
  # A refusal — an unconfirmed move, a release the marketplace does not
  # vouch for, a catalog that moved — is printed as the control plane wrote
  # it, and nothing else is claimed.
  if ! out=$(printf '%s' "$body" | call --data-binary @-); then
    printf '%s\n' "$out"
    exit 1
  fi
  if [ -n "$approval" ]; then
    printf '%s\n' "$out" | jq 'if .changed then {changed,version,users} else . end'
  else
    again="ob-pack update $id $plugin --to $target"
    [ "$publish" = "true" ] || again="$again --draft-only"
    [ -z "$trial" ] || again="$again --trial $trial"
    printf '%s\n' "$out" | jq '{context,update,version}'
    echo "ob-pack: nothing was changed. Confirm the exact change with the user, then end the turn:" >&2
    echo "  ob-ask confirm --session SESSION --title 'Team Packs' --message '<the move and its recipients, in the language the user writes in>' --context '<the context above, verbatim>'" >&2
    echo "  once approved (the [ob-answer] marker): $again QUESTION_ID" >&2
  fi
  ;;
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
