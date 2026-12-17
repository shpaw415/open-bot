#!/usr/bin/env bash
set -euo pipefail

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/ui-control"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is required}"

usage() {
  cat >&2 <<'EOF'
usage:
  ob-ui tabs [--session SID]
  ob-ui state [--session SID] [--tab ID]
  ob-ui read --session SID [--tab ID] [--pane primary|secondary] [--frame[=MATCH]] [--selector CSS] [--name TEXT] [--no-text]
  ob-ui navigate --session SID [--tab ID] [--pane primary|secondary] [--force] PATH
  ob-ui back --session SID [--tab ID] [--force]
  ob-ui forward --session SID [--tab ID] [--force]
  ob-ui reload --session SID [--tab ID] [--force]
  ob-ui click --session SID [--tab ID] [--pane primary|secondary] [--frame[=MATCH]] TARGET_ID
  ob-ui type --session SID [--tab ID] [--pane primary|secondary] [--frame[=MATCH]] TARGET_ID (TEXT | --stdin)
  ob-ui select --session SID [--tab ID] [--pane primary|secondary] [--frame[=MATCH]] TARGET_ID OPTION
  ob-ui scroll --session SID [--tab ID] [--pane primary|secondary] [--frame[=MATCH]] down|up [PAGES]
  ob-ui key --session SID [--tab ID] [--pane primary|secondary] [--frame[=MATCH]] KEY
  ob-ui wait --session SID [--tab ID] [--pane primary|secondary] [--frame[=MATCH]] [--selector CSS] [--name TEXT] [--route PATH] [--timeout SEC]
  ob-ui release --session SID [--tab ID]
EOF
}

verb="${1:-}"
if [[ -z "$verb" || "$verb" == "-h" || "$verb" == "--help" || "$verb" == "help" ]]; then
  usage
  [[ -n "$verb" ]] && exit 0 || exit 1
fi
shift

session="${OPEN_BOT_SESSION_ID:-${OB_SESSION_ID:-}}"
tab_id=""
pane=""
frame_mode=""
frame_match=""
selector=""
name_filter=""
route_filter=""
include_text="true"
force_flag="false"
timeout_sec=""
use_stdin="false"
saw_ddash="false"

# Parse leading flags ONLY before positional arguments; `--` ends flags.
while [[ $# -gt 0 ]]; do
  case "$1" in
    --)
      saw_ddash="true"
      shift
      break
      ;;
    --session)
      [[ $# -ge 2 ]] || { echo "ob-ui: --session requires a value" >&2; exit 1; }
      session="$2"
      shift 2
      ;;
    --tab)
      [[ $# -ge 2 ]] || { echo "ob-ui: --tab requires a value" >&2; exit 1; }
      tab_id="$2"
      shift 2
      ;;
    --pane)
      [[ $# -ge 2 ]] || { echo "ob-ui: --pane requires primary or secondary" >&2; exit 1; }
      if [[ "$2" != "primary" && "$2" != "secondary" ]]; then
        echo "ob-ui: --pane must be primary or secondary" >&2
        exit 1
      fi
      pane="$2"
      shift 2
      ;;
    --frame)
      frame_mode="true"
      frame_match=""
      shift
      ;;
    --frame=*)
      frame_mode="match"
      frame_match="${1#--frame=}"
      shift
      ;;
    --selector)
      [[ $# -ge 2 ]] || { echo "ob-ui: --selector requires CSS" >&2; exit 1; }
      selector="$2"
      shift 2
      ;;
    --name)
      [[ $# -ge 2 ]] || { echo "ob-ui: --name requires TEXT" >&2; exit 1; }
      name_filter="$2"
      shift 2
      ;;
    --route)
      [[ $# -ge 2 ]] || { echo "ob-ui: --route requires PATH" >&2; exit 1; }
      route_filter="$2"
      shift 2
      ;;
    --timeout)
      [[ $# -ge 2 ]] || { echo "ob-ui: --timeout requires SEC" >&2; exit 1; }
      if [[ ! "$2" =~ ^[0-9]+$ ]]; then
        echo "ob-ui: --timeout must be a whole number of seconds" >&2
        exit 1
      fi
      timeout_sec="$2"
      shift 2
      ;;
    --no-text)
      include_text="false"
      shift
      ;;
    --force)
      force_flag="true"
      shift
      ;;
    --stdin)
      use_stdin="true"
      shift
      ;;
    -*)
      echo "ob-ui: unknown flag: $1" >&2
      usage
      exit 1
      ;;
    *)
      break
      ;;
  esac
done

post_json() {
  local endpoint="$1"
  local max_time="$2"
  local payload="$3"
  local mutating="$4"
  local tmp_body
  tmp_body="$(mktemp)"
  trap 'rm -f "${tmp_body:-}"' RETURN

  local http_code=""
  local curl_rc=0
  http_code="$(curl -sS --max-time "$max_time" -o "$tmp_body" -w '%{http_code}' \
    -X POST \
    -H "Authorization: Bearer ${TOKEN}" \
    -H "Content-Type: application/json" \
    --data-binary "$payload" \
    "${BASE}${endpoint}")" || curl_rc=$?

  if [[ $curl_rc -ne 0 ]]; then
    if [[ "$mutating" == "1" ]]; then
      printf '{"ok":false,"code":"transport_unavailable","dispatch":"unknown","curlExit":%d}\n' "$curl_rc"
      return 2
    fi
    printf '{"ok":false,"code":"transport_unavailable","dispatch":"not_sent","curlExit":%d}\n' "$curl_rc"
    return 1
  fi

  local body
  body="$(cat "$tmp_body")"
  printf '%s\n' "$body"

  if [[ "$http_code" -ge 500 ]]; then
    local default_disp="not_sent"
    if [[ "$mutating" == "1" || "$http_code" == "502" || "$http_code" == "504" ]]; then
      default_disp="unknown"
    fi
    local disp
    disp="$(printf '%s' "$body" | jq -r --arg d "$default_disp" '.dispatch // .action.dispatch // .navigation.dispatch // $d' 2>/dev/null || printf '%s' "$default_disp")"
    [[ "$disp" == "not_sent" ]] && return 1
    return 2
  fi

  if [[ "$http_code" -lt 200 || "$http_code" -ge 300 ]]; then
    local disp
    disp="$(printf '%s' "$body" | jq -r '.dispatch // .action.dispatch // .navigation.dispatch // "not_sent"' 2>/dev/null || printf 'not_sent')"
    [[ "$disp" == "not_sent" ]] && return 1
    return 2
  fi

  # Evaluate honest receipt exit code (0 verified, 1 definite refusal, 2 inconclusive)
  if printf '%s' "$body" | jq -e '.action | type == "object"' >/dev/null 2>&1; then
    local ver disp
    ver="$(printf '%s' "$body" | jq -r '.action.verification // ""')"
    disp="$(printf '%s' "$body" | jq -r '.action.dispatch // "unknown"')"
    if [[ "$ver" == "observed_change" || "$ver" == "postcondition_met" ]]; then
      return 0
    fi
    [[ "$disp" == "not_sent" ]] && return 1
    return 2
  fi

  if printf '%s' "$body" | jq -e '.navigation | type == "object"' >/dev/null 2>&1; then
    local out disp
    out="$(printf '%s' "$body" | jq -r '.navigation.outcome // ""')"
    disp="$(printf '%s' "$body" | jq -r '.navigation.dispatch // "unknown"')"
    [[ "$out" == "ready" ]] && return 0
    [[ "$disp" == "not_sent" ]] && return 1
    return 2
  fi

  if printf '%s' "$body" | jq -e '.blocked == true or .paneHidden == true or .dispatch == "not_sent"' >/dev/null 2>&1; then
    return 1
  fi

  if printf '%s' "$body" | jq -e '.dispatch == "unknown" or .matched == false' >/dev/null 2>&1; then
    return 2
  fi

  return 0
}

get_json() {
  local endpoint="$1"
  local tmp_body
  tmp_body="$(mktemp)"
  trap 'rm -f "${tmp_body:-}"' RETURN
  local http_code=""
  local curl_rc=0
  http_code="$(curl -sS --max-time 15 -o "$tmp_body" -w '%{http_code}' \
    -H "Authorization: Bearer ${TOKEN}" \
    "${BASE}${endpoint}")" || curl_rc=$?
  if [[ $curl_rc -ne 0 ]]; then
    printf '{"ok":false,"code":"transport_unavailable","dispatch":"not_sent","curlExit":%d}\n' "$curl_rc"
    return 1
  fi
  cat "$tmp_body"
  printf '\n'
  [[ "$http_code" -ge 200 && "$http_code" -lt 300 ]] && return 0
  return 1
}

build_base_obj() {
  jq -cn \
    --arg session "$session" \
    --arg tabId "$tab_id" \
    --arg pane "$pane" \
    --arg frameMode "$frame_mode" \
    --arg frameMatch "$frame_match" \
    '{}
    | if $session != "" then . + {session: $session} else . end
    | if $tabId != "" then . + {tabId: $tabId} else . end
    | if $pane != "" then . + {pane: $pane} else . end
    | if $frameMode == "true" then . + {frame: true}
      elif $frameMode == "match" then . + {frame: $frameMatch}
      else . end'
}

case "$verb" in
  tabs)
    [[ $# -eq 0 ]] || { echo "ob-ui tabs: unexpected arguments" >&2; exit 1; }
    if [[ -n "$session" ]]; then
      qs="$(jq -rn --arg s "$session" '$s|@uri')"
      get_json "/tabs?session=${qs}"
    else
      get_json "/tabs"
    fi
    ;;
  state)
    [[ $# -eq 0 ]] || { echo "ob-ui state: unexpected arguments" >&2; exit 1; }
    query=""
    if [[ -n "$tab_id" ]]; then
      query="tabId=$(jq -rn --arg t "$tab_id" '$t|@uri')"
    fi
    if [[ -n "$session" ]]; then
      s_enc="$(jq -rn --arg s "$session" '$s|@uri')"
      query="${query:+${query}&}session=${s_enc}"
    fi
    if [[ -n "$query" ]]; then
      get_json "/state?${query}"
    else
      get_json "/state"
    fi
    ;;
  read)
    [[ $# -eq 0 ]] || { echo "ob-ui read: unexpected arguments" >&2; exit 1; }
    payload="$(build_base_obj | jq -c \
      --arg selector "$selector" \
      --arg name "$name_filter" \
      --argjson includeText "$include_text" \
      '. + {includeText: $includeText}
      | if $selector != "" then . + {selector: $selector} else . end
      | if $name != "" then . + {name: $name} else . end')"
    post_json "/read" 15 "$payload" 0
    ;;
  navigate)
    [[ $# -eq 1 ]] || { echo "ob-ui navigate: expected PATH" >&2; exit 1; }
    payload="$(build_base_obj | jq -c --arg path "$1" --argjson force "$force_flag" '. + {path: $path, force: $force}')"
    post_json "/navigate" 90 "$payload" 1
    ;;
  back|forward|reload)
    [[ $# -eq 0 ]] || { echo "ob-ui $verb: unexpected arguments" >&2; exit 1; }
    payload="$(build_base_obj | jq -c --arg action "$verb" --argjson force "$force_flag" '. + {action: $action, force: $force}')"
    post_json "/history" 90 "$payload" 1
    ;;
  click)
    [[ $# -eq 1 ]] || { echo "ob-ui click: expected TARGET_ID" >&2; exit 1; }
    payload="$(build_base_obj | jq -c --arg targetId "$1" '. + {action: {kind: "click", targetId: $targetId}}')"
    post_json "/act" 90 "$payload" 1
    ;;
  type)
    read_from_stdin="false"
    if [[ "$use_stdin" == "true" ]]; then
      [[ $# -eq 1 ]] || { echo "ob-ui type --stdin: expected TARGET_ID" >&2; exit 1; }
      target="$1"
      read_from_stdin="true"
    elif [[ "$saw_ddash" == "false" && $# -eq 2 && "$2" == "--stdin" ]]; then
      target="$1"
      read_from_stdin="true"
    else
      [[ $# -eq 2 ]] || { echo "ob-ui type: expected TARGET_ID TEXT (or --stdin)" >&2; exit 1; }
      target="$1"
      text="$2"
    fi
    if [[ "$read_from_stdin" == "true" ]]; then
      text_json="$(jq -Rs .)"
      payload="$(build_base_obj | jq -c --arg targetId "$target" --argjson text "$text_json" '. + {action: {kind: "type", targetId: $targetId, text: $text}}')"
    else
      payload="$(build_base_obj | jq -c --arg targetId "$target" --arg text "$text" '. + {action: {kind: "type", targetId: $targetId, text: $text}}')"
    fi
    post_json "/act" 90 "$payload" 1
    ;;
  select)
    [[ $# -eq 2 ]] || { echo "ob-ui select: expected TARGET_ID OPTION" >&2; exit 1; }
    payload="$(build_base_obj | jq -c --arg targetId "$1" --arg option "$2" '. + {action: {kind: "select", targetId: $targetId, option: $option}}')"
    post_json "/act" 90 "$payload" 1
    ;;
  scroll)
    [[ $# -ge 1 && $# -le 2 ]] || { echo "ob-ui scroll: expected down|up [PAGES]" >&2; exit 1; }
    dir="$1"
    if [[ "$dir" != "down" && "$dir" != "up" ]]; then
      echo "ob-ui scroll: direction must be down or up" >&2
      exit 1
    fi
    pages="${2:-}"
    if [[ -n "$pages" && ! "$pages" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
      echo "ob-ui scroll: PAGES must be a positive number" >&2
      exit 1
    fi
    payload="$(build_base_obj | jq -c --arg dir "$dir" --arg pages "$pages" --arg sel "$selector" \
      '. + {action: ({kind: "scroll", direction: $dir}
        | if $pages != "" then . + {pages: ($pages|tonumber)} else . end
        | if $sel != "" then . + {selector: $sel} else . end)}')"
    post_json "/act" 90 "$payload" 1
    ;;
  key)
    [[ $# -eq 1 ]] || { echo "ob-ui key: expected KEY" >&2; exit 1; }
    payload="$(build_base_obj | jq -c --arg key "$1" '. + {action: {kind: "key", key: $key}}')"
    post_json "/act" 90 "$payload" 1
    ;;
  wait)
    [[ $# -eq 0 ]] || { echo "ob-ui wait: unexpected arguments" >&2; exit 1; }
    t_sec=$(( 10#${timeout_sec:-10} ))
    max_t=$(( t_sec + 15 ))
    if [[ $max_t -gt 90 ]]; then max_t=90; fi
    payload="$(build_base_obj | jq -c \
      --arg selector "$selector" \
      --arg name "$name_filter" \
      --arg route "$route_filter" \
      --argjson timeoutSec "$t_sec" \
      '. + {action: ({kind: "wait", timeoutSec: $timeoutSec}
        | if $selector != "" then . + {selector: $selector} else . end
        | if $name != "" then . + {name: $name} else . end
        | if $route != "" then . + {route: $route} else . end)}')"
    post_json "/act" "$max_t" "$payload" 0
    ;;
  release)
    [[ $# -eq 0 ]] || { echo "ob-ui release: unexpected arguments" >&2; exit 1; }
    payload="$(build_base_obj)"
    post_json "/release" 15 "$payload" 0
    ;;
  *)
    echo "ob-ui: unknown command: $verb" >&2
    usage
    exit 1
    ;;
esac
