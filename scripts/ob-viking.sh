#!/bin/sh
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-viking status [--session SESSION] [--json]
  ob-viking projects [--json]
  ob-viking use <SLUG|none> --session SESSION [--json]

Inspect shared company OpenViking status, list accessible company projects
(with your role and viking:// URI), or focus a thread on one project.
EOF
}

request() {
  method="$1"
  path="$2"
  body="${3:-}"
  rc=0
  if [ -n "$body" ]; then
    out=$(curl -sS --connect-timeout 5 --max-time 25 -X "$method" \
      -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
      -d "$body" --write-out '\n%{http_code}' "$BASE$path") || rc=$?
  else
    out=$(curl -sS --connect-timeout 5 --max-time 25 -X "$method" \
      -H "Authorization: Bearer $TOKEN" --write-out '\n%{http_code}' \
      "$BASE$path") || rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    retryable=false
    case "$rc" in 6|7|18|28|52|55|56) retryable=true ;; esac
    printf '{"code":"transport_unavailable","retryable":%s,"error":"request to the control plane failed (curl %s) — result NOT confirmed"}\n' "$retryable" "$rc"
    return 0
  fi
  nl='
'
  code=${out##*"$nl"}
  case "$code" in
    [1-5][0-9][0-9]) out=${out%"$nl"*} ;;
    *) code=0 ;;
  esac
  case "$code" in
    2[0-9][0-9])
      if ! printf '%s' "$out" | jq -e 'type == "object"' >/dev/null 2>&1; then
        out=$(jq -cn --argjson status "$code" '{code:"invalid_response",error:("control plane answered with a non-JSON body (HTTP " + ($status|tostring) + ")"),httpStatus:$status}')
      fi
      ;;
    [1-5][0-9][0-9])
      if printf '%s' "$out" | jq -e 'type == "object"' >/dev/null 2>&1; then
        out=$(printf '%s' "$out" | jq --argjson status "$code" '. + {httpStatus:$status} | if .error then . else . + {error:("HTTP " + ($status|tostring))} end')
      else
        out=$(jq -cn --argjson status "$code" '{code:"http_error",error:("HTTP " + ($status|tostring)),httpStatus:$status}')
      fi
      ;;
    *)
      out=$(jq -cn '{code:"transport_unavailable",retryable:true,error:"control plane returned no HTTP status — result NOT confirmed"}')
      ;;
  esac
  printf '%s' "$out"
}

fail_on_error() {
  msg=$(printf '%s' "$1" | jq -r '.error // empty' 2>/dev/null) || msg=""
  if [ -n "$msg" ]; then
    if [ "$json_output" = "true" ]; then
      printf '%s\n' "$1"
    fi
    echo "ob-viking: $msg" >&2
    exit 1
  fi
}

urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

[ $# -ge 1 ] || { usage; exit 2; }
cmd="$1"
shift

session_id=""
json_output="false"
target=""

while [ $# -gt 0 ]; do
  case "$1" in
    --session)
      [ $# -ge 2 ] || { usage; exit 2; }
      case "$2" in ""|-*) echo "ob-viking: --session requires a session id" >&2; exit 2 ;; esac
      session_id="$2"; shift 2 ;;
    --json)
      json_output="true"; shift 1 ;;
    -h|--help)
      usage; exit 0 ;;
    --*)
      echo "unknown option: $1" >&2; usage; exit 2 ;;
    *)
      if [ -n "$target" ]; then
        echo "unexpected argument: $1" >&2; usage; exit 2
      fi
      target="$1"; shift 1 ;;
  esac
done

case "$cmd" in
  projects)
    [ -z "$target" ] || { echo "unexpected argument: $target" >&2; usage; exit 2; }
    out=$(request GET /api/viking/projects)
    fail_on_error "$out"
    if [ "$json_output" = "true" ]; then
      printf '%s\n' "$out"
      exit 0
    fi
    shared=$(printf '%s' "$out" | jq -r '.shared // false')
    if [ "$shared" != "true" ]; then
      echo "shared OpenViking is not active (using personal desktop OpenViking)"
      exit 0
    fi
    count=$(printf '%s' "$out" | jq -r '.projects | length')
    if [ "$count" = "0" ]; then
      echo "no company projects assigned"
      exit 0
    fi
    printf '%s' "$out" | jq -r '.projects[]
      | .slug + " (" + .name + ") [" + (if .canWrite then .role else "read-only" end) + (if .archived then ", archived" else "" end) + "]  " + .uri + "/" + (if (.description // "") == "" then "" else " — " + .description end)'
    ;;
  status)
    [ -z "$target" ] || { echo "unexpected argument: $target" >&2; usage; exit 2; }
    proj=$(request GET /api/viking/projects)
    fail_on_error "$proj"
    bound="null"
    if [ -n "$session_id" ]; then
      b=$(request GET "/api/threads/$(urlencode "$session_id")/viking-project")
      fail_on_error "$b"
      bound=$(printf '%s' "$b" | jq '.project // null')
    fi
    if [ "$json_output" = "true" ]; then
      printf '%s' "$proj" | jq --argjson activeProject "$bound" '. + {activeProject: $activeProject}'
      exit 0
    fi
    shared=$(printf '%s' "$proj" | jq -r '.shared // false')
    if [ "$shared" != "true" ]; then
      echo "mode: personal (per-desktop OpenViking)"
      exit 0
    fi
    deployment=$(printf '%s' "$proj" | jq -r '.deployment // "managed"')
    company_write=$(printf '%s' "$proj" | jq -r 'if .companyWrite then "read-write" else "read-only" end')
    count=$(printf '%s' "$proj" | jq -r '.projects | length')
    echo "mode: shared ($deployment)"
    echo "company space: viking://resources/company/ ($company_write)"
    echo "accessible projects: $count"
    if [ "$bound" != "null" ]; then
      printf '%s' "$bound" | jq -r '"active thread project: " + .slug + " (" + .name + ", " + (if .canWrite then .role else "read-only" end) + ")  " + .uri + "/"'
    fi
    ;;
  use)
    [ -n "$target" ] && [ -n "$session_id" ] || { usage; exit 2; }
    if [ "$target" = "none" ]; then
      body='{"project":null}'
    else
      body=$(jq -cn --arg p "$target" '{project: $p}')
    fi
    out=$(request PUT "/api/threads/$(urlencode "$session_id")/viking-project" "$body")
    fail_on_error "$out"
    if [ "$json_output" = "true" ]; then
      printf '%s\n' "$out"
      exit 0
    fi
    if [ "$target" = "none" ]; then
      if [ "$(printf '%s' "$out" | jq -r '.project != null')" = "true" ]; then
        printf '%s' "$out" | jq -r --arg sid "$session_id" '"cleared thread binding for " + $sid + "; active project is inherited from its folder: " + .project.slug + " (" + .project.uri + "/)"'
      else
        echo "cleared active project for thread $session_id"
      fi
    else
      printf '%s' "$out" | jq -r '"active project set to " + .project.slug + " (" + .project.uri + "/, " + (if .project.canWrite then .project.role else "read-only" end) + ")"'
    fi
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "unknown command: $cmd" >&2; usage; exit 2
    ;;
esac
