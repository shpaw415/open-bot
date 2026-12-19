#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-db list
  ob-db state PACK_ID DB_ID
  ob-db query PACK_ID DB_ID SQL [PARAMS_JSON] [--limit N] [--objects]
  ob-db exec PACK_ID DB_ID SQL [PARAMS_JSON] [--source TAG] [--op-id ID]
  ob-db tx PACK_ID DB_ID STMTS_JSON|- [--source TAG] [--op-id ID]
  ob-db pull PACK_ID DB_ID [--since N] [--limit N]
  ob-db watch PACK_ID DB_ID [--tables t1,t2] [--since N] [--exclude-source TAG] [--once] [--timeout SEC]
EOF
}

urlencode() {
  jq -rn --arg v "$1" '$v | @uri'
}

call_json() {
  local path="$1"
  shift
  curl --max-time 90 --fail-with-body -sS \
    -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is required}" \
    -H 'Content-Type: application/json' \
    "$@" \
    "${BASE_URL}${path}"
}

validate_json_array() {
  local raw="$1"
  local label="$2"
  if ! printf '%s' "$raw" | jq -e 'type == "array"' >/dev/null 2>&1; then
    echo "ob-db: ${label} must be a JSON array" >&2
    exit 2
  fi
}

cmd="${1:-}"
[ -n "$cmd" ] || { usage; exit 2; }
shift

case "$cmd" in
  list)
    call_json "/api/pack-db" | jq '.'
    ;;

  state)
    pack_id="${1:-}"; db_id="${2:-}"
    [ -n "$pack_id" ] && [ -n "$db_id" ] || { usage; exit 2; }
    call_json "/api/pack-db/$(urlencode "$pack_id")/$(urlencode "$db_id")/state" | jq '.'
    ;;

  query)
    pack_id="${1:-}"; db_id="${2:-}"; sql="${3:-}"
    [ -n "$pack_id" ] && [ -n "$db_id" ] && [ -n "$sql" ] || { usage; exit 2; }
    shift 3
    params="[]"
    limit=""
    as_objects="0"
    if [ $# -gt 0 ] && [[ "${1}" != --* ]]; then
      params="$1"
      shift
    fi
    while [ $# -gt 0 ]; do
      case "$1" in
        --limit)
          [ $# -ge 2 ] || { echo "ob-db: --limit requires a number" >&2; exit 2; }
          limit="$2"
          shift 2
          ;;
        --objects)
          as_objects="1"
          shift
          ;;
        *)
          echo "ob-db: unknown option: $1" >&2
          usage
          exit 2
          ;;
      esac
    done
    validate_json_array "$params" "PARAMS_JSON"
    payload=$(jq -nc --arg sql "$sql" --argjson params "$params" --arg limit "$limit" '
      { sql: $sql, params: $params }
      + (if $limit != "" then { limit: ($limit | tonumber) } else {} end)
    ')
    res=$(printf '%s' "$payload" | call_json "/api/pack-db/$(urlencode "$pack_id")/$(urlencode "$db_id")/query" --data-binary @-)
    if [ "$as_objects" = "1" ]; then
      printf '%s' "$res" | jq '
        .columns as $cols |
        [.rows[] | [range(0; $cols | length) as $i | {key: $cols[$i], value: .[$i]}] | from_entries]
      '
    else
      printf '%s' "$res" | jq '.'
    fi
    ;;

  exec)
    pack_id="${1:-}"; db_id="${2:-}"; sql="${3:-}"
    [ -n "$pack_id" ] && [ -n "$db_id" ] && [ -n "$sql" ] || { usage; exit 2; }
    shift 3
    params="[]"
    source_tag=""
    op_id=""
    if [ $# -gt 0 ] && [[ "${1}" != --* ]]; then
      params="$1"
      shift
    fi
    while [ $# -gt 0 ]; do
      case "$1" in
        --source)
          [ $# -ge 2 ] || { echo "ob-db: --source requires a tag" >&2; exit 2; }
          source_tag="$2"
          shift 2
          ;;
        --op-id)
          [ $# -ge 2 ] || { echo "ob-db: --op-id requires an id" >&2; exit 2; }
          op_id="$2"
          shift 2
          ;;
        *)
          echo "ob-db: unknown option: $1" >&2
          usage
          exit 2
          ;;
      esac
    done
    validate_json_array "$params" "PARAMS_JSON"
    payload=$(jq -nc --arg sql "$sql" --argjson params "$params" --arg source "$source_tag" --arg opId "$op_id" '
      { sql: $sql, params: $params }
      + (if $source != "" then { source: $source } else {} end)
      + (if $opId != "" then { opId: $opId } else {} end)
    ')
    printf '%s' "$payload" | call_json "/api/pack-db/$(urlencode "$pack_id")/$(urlencode "$db_id")/exec" --data-binary @- | jq '.'
    ;;

  tx)
    pack_id="${1:-}"; db_id="${2:-}"; src="${3:-}"
    [ -n "$pack_id" ] && [ -n "$db_id" ] && [ -n "$src" ] || { usage; exit 2; }
    shift 3
    source_tag=""
    op_id=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --source)
          [ $# -ge 2 ] || { echo "ob-db: --source requires a tag" >&2; exit 2; }
          source_tag="$2"
          shift 2
          ;;
        --op-id)
          [ $# -ge 2 ] || { echo "ob-db: --op-id requires an id" >&2; exit 2; }
          op_id="$2"
          shift 2
          ;;
        *)
          echo "ob-db: unknown option: $1" >&2
          usage
          exit 2
          ;;
      esac
    done
    if [ "$src" = "-" ]; then
      stmts=$(cat)
    else
      stmts="$src"
    fi
    validate_json_array "$stmts" "STMTS_JSON"
    payload=$(jq -nc --argjson stmts "$stmts" --arg source "$source_tag" --arg opId "$op_id" '
      { stmts: $stmts }
      + (if $source != "" then { source: $source } else {} end)
      + (if $opId != "" then { opId: $opId } else {} end)
    ')
    printf '%s' "$payload" | call_json "/api/pack-db/$(urlencode "$pack_id")/$(urlencode "$db_id")/exec" --data-binary @- | jq '.'
    ;;

  pull)
    pack_id="${1:-}"; db_id="${2:-}"
    [ -n "$pack_id" ] && [ -n "$db_id" ] || { usage; exit 2; }
    shift 2
    since="0"
    limit="200"
    while [ $# -gt 0 ]; do
      case "$1" in
        --since)
          [ $# -ge 2 ] || { echo "ob-db: --since requires a number" >&2; exit 2; }
          since="$2"
          shift 2
          ;;
        --limit)
          [ $# -ge 2 ] || { echo "ob-db: --limit requires a number" >&2; exit 2; }
          limit="$2"
          shift 2
          ;;
        *)
          echo "ob-db: unknown option: $1" >&2
          usage
          exit 2
          ;;
      esac
    done
    call_json "/api/pack-db/$(urlencode "$pack_id")/$(urlencode "$db_id")/pull?since=$(urlencode "$since")&limit=$(urlencode "$limit")" | jq '.'
    ;;

  watch)
    pack_id="${1:-}"; db_id="${2:-}"
    [ -n "$pack_id" ] && [ -n "$db_id" ] || { usage; exit 2; }
    shift 2
    tables=""
    since=""
    exclude_source=""
    once="0"
    timeout=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --tables)
          [ $# -ge 2 ] || { echo "ob-db: --tables requires a comma-separated list" >&2; exit 2; }
          tables="$2"
          shift 2
          ;;
        --since)
          [ $# -ge 2 ] || { echo "ob-db: --since requires a number" >&2; exit 2; }
          since="$2"
          shift 2
          ;;
        --exclude-source)
          [ $# -ge 2 ] || { echo "ob-db: --exclude-source requires a tag" >&2; exit 2; }
          exclude_source="$2"
          shift 2
          ;;
        --once)
          once="1"
          shift
          ;;
        --timeout)
          [ $# -ge 2 ] || { echo "ob-db: --timeout requires seconds" >&2; exit 2; }
          timeout="$2"
          shift 2
          ;;
        *)
          echo "ob-db: unknown option: $1" >&2
          usage
          exit 2
          ;;
      esac
    done
    qs=""
    if [ -n "$tables" ]; then qs="${qs:+${qs}&}tables=$(urlencode "$tables")"; fi
    if [ -n "$since" ]; then qs="${qs:+${qs}&}since=$(urlencode "$since")"; fi
    if [ -n "$exclude_source" ]; then qs="${qs:+${qs}&}excludeSource=$(urlencode "$exclude_source")"; fi
    url="${BASE_URL}/api/pack-db/$(urlencode "$pack_id")/$(urlencode "$db_id")/events${qs:+?${qs}}"
    curl_args=(
      -N -sS --fail-with-body
      -H "Authorization: Bearer ${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is required}"
      -H 'Accept: text/event-stream'
    )
    if [ -n "$timeout" ]; then
      curl_args+=(--max-time "$timeout")
    fi
    event_type=""
    data_buf=""
    status=0
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      if [ -z "$line" ]; then
        if [ -n "$data_buf" ]; then
          if [ "$event_type" = "change" ]; then
            printf '%s\n' "$data_buf"
            if [ "$once" = "1" ]; then
              break
            fi
          elif [ "$event_type" = "revoked" ]; then
            printf '%s\n' "$data_buf" >&2
            status=3
            break
          fi
        fi
        event_type=""
        data_buf=""
        continue
      fi
      case "$line" in
        :*) ;;
        event:*)
          event_type="${line#event:}"
          event_type="${event_type# }"
          ;;
        data:*)
          chunk="${line#data:}"
          chunk="${chunk# }"
          if [ -n "$data_buf" ]; then
            data_buf="${data_buf}"$'\n'"${chunk}"
          else
            data_buf="$chunk"
          fi
          ;;
      esac
    done < <(curl "${curl_args[@]}" "$url") || {
      rc=$?
      if [ "$status" -eq 0 ] && [ "$once" = "0" -o "$rc" -ne 141 ]; then
        exit "$rc"
      fi
    }
    exit "$status"
    ;;

  *)
    usage
    exit 2
    ;;
esac
