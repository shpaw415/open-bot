#!/bin/sh
set -eu

usage() {
  cat <<'HELP'
Usage: ob-web-search [--limit 1-10] [--json] [--] QUERY...
Search the web using the provider in Settings → Providers → Web search.
Returns up to 5 ranked sources by default. --json prints {provider,results}.
Queries go to the provider and may cost credits. Keep secrets out of queries.
HELP
}

limit=5
json=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --json) json=true; shift ;;
    --limit)
      case "${2:-}" in
        [1-9]|10) limit="$2"; shift 2 ;;
        *) usage >&2; exit 2 ;;
      esac ;;
    --) shift; break ;;
    -*) usage >&2; exit 2 ;;
    *) break ;;
  esac
done

body=$(printf '%s' "$*" | jq -Rse --argjson limit "$limit" '
  gsub("^\\s+|\\s+$"; "") | select(length > 0 and length <= 1024) | {query: ., $limit}
') || { echo "ob-web-search: expected a query of 1–1024 characters" >&2; exit 2; }

base=${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}
token=${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}
response=$(printf 'Authorization: Bearer %s\n' "$token" |
  curl -q -sS --max-time 25 -H @- -H 'Content-Type: application/json' \
    --write-out '\n%{http_code}' --data-raw "$body" "${base%/}/api/web-search") || exit 1
# curl appends the HTTP status after the final newline, even for an empty body.
newline='
'
status=${response##*"$newline"}
out=${response%"$newline"*}
if [ "${status#2}" = "$status" ] || ! printf '%s' "$out" | jq -se '
  length == 1 and (.[0] | (.error // "") == "" and (.results | type == "array"))
' >/dev/null 2>&1; then
  message=$(printf '%s' "$out" | jq -r '.error // empty' 2>/dev/null) || message=""
  echo "ob-web-search: ${message:-unexpected response from control}" >&2
  exit 1
fi
if "$json"; then
  printf '%s\n' "$out"
else
  printf '%s' "$out" | jq -r '
    if .results == [] then "No results."
    else .results | to_entries[] |
      "\(.key + 1). \(.value.title)\n\(.value.url)\n\(.value.snippet)\n"
    end'
fi
