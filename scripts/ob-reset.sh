#!/bin/sh
# ob-reset — factory-reset this desktop from inside the container.
# Talks to the open-bot control plane; never prints the auth token.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"
CONNECT_TIMEOUT="${OB_RESET_CONNECT_TIMEOUT:-10}"
MAX_TIME="${OB_RESET_MAX_TIME:-30}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-reset desktop [--no-wait]   factory-reset this desktop.

A factory reset destroys every container and volume of this desktop (chat
history, installed packages, browser logins, workspace files, private synced
plugin databases, this desktop's memory) and starts a fresh one. A desktop
backup is taken first by default.

The reset only runs after the user approves it in the open-bot dashboard with
their account password. Ask them in plain language first; never reset without
that confirmation. With --no-wait the command returns immediately after the
request is created.

Once approved, the desktop is destroyed and this session ends with it.
EOF
}

HTTP_STATUS=""
REQ_BODY=""

request() {
  method="$1"
  path="$2"
  body="${3:-}"
  req_tmp="$(mktemp)"
  if [ -n "$body" ]; then
    HTTP_STATUS=$(curl -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$MAX_TIME" \
      -X "$method" -H "Authorization: Bearer $TOKEN" \
      -H "content-type: application/json" -d "$body" \
      -o "$req_tmp" -w '%{http_code}' "$BASE$path") || {
      rm -f "$req_tmp"
      echo "ob-reset: control plane request failed" >&2
      exit 1
    }
  else
    HTTP_STATUS=$(curl -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$MAX_TIME" \
      -X "$method" -H "Authorization: Bearer $TOKEN" \
      -o "$req_tmp" -w '%{http_code}' "$BASE$path") || {
      rm -f "$req_tmp"
      echo "ob-reset: control plane request failed" >&2
      exit 1
    }
  fi
  REQ_BODY=$(cat "$req_tmp")
  rm -f "$req_tmp"
}

fail_on_error() {
  msg=$(printf '%s' "$REQ_BODY" | jq -r '.error // empty' 2>/dev/null) || msg=""
  if [ -n "$msg" ]; then
    echo "ob-reset: $msg" >&2
    exit 1
  fi
  case "$HTTP_STATUS" in
    2??) ;;
    *)
      echo "ob-reset: control plane returned HTTP $HTTP_STATUS" >&2
      exit 1
      ;;
  esac
}

urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

[ $# -ge 1 ] || { usage; exit 2; }
cmd="$1"
shift

case "$cmd" in
  desktop)
    wait=1
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-wait) wait=0; shift ;;
        *) echo "unknown option: $1" >&2; usage; exit 2 ;;
      esac
    done
    request POST /api/reset-requests '{"action":"reset"}'
    fail_on_error
    request_id=$(printf '%s' "$REQ_BODY" | jq -r '.id // empty')
    if [ -z "$request_id" ]; then
      echo "ob-reset: invalid response from control plane" >&2
      exit 1
    fi
    echo "Desktop factory reset requested."
    if [ "$wait" -eq 0 ]; then
      echo "Request $request_id is waiting for the user's approval in the dashboard."
      exit 0
    fi
    echo "Waiting for the user to approve it in the open-bot dashboard (password required)..."
    deadline=$(( $(date +%s) + 330 ))
    status=""
    tmp="$(mktemp)"
    trap 'rm -f "$tmp"' EXIT HUP INT TERM
    while [ "$(date +%s)" -lt "$deadline" ]; do
      code=$(curl -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$MAX_TIME" \
        -X GET -H "Authorization: Bearer $TOKEN" \
        -o "$tmp" -w '%{http_code}' \
        "$BASE/api/reset-requests/$(urlencode "$request_id")" 2>/dev/null) || code=000
      if [ "$code" = "401" ]; then
        status="unauthorized"
        break
      fi
      if [ "$code" = "404" ]; then
        status="not_found"
        break
      fi
      status=$(jq -r '.status // empty' "$tmp" 2>/dev/null) || status=""
      case "$status" in
        approved|denied|expired) break ;;
      esac
      sleep 3
    done
    case "$status" in
      approved)
        echo "Approved. The desktop is being reset and this session ends now."
        echo "The user can follow the result in the dashboard."
        ;;
      denied)
        echo "ob-reset: the user denied the reset" >&2
        exit 1
        ;;
      expired)
        echo "ob-reset: the request was not approved in time and expired" >&2
        exit 1
        ;;
      unauthorized)
        echo "Approved (session token rotated): an approved reset destroys"
        echo "this desktop and rotates this session's token. The dashboard"
        echo "shows the outcome."
        ;;
      not_found)
        echo "ob-reset: approval request disappeared (control plane may have restarted); check the dashboard" >&2
        exit 1
        ;;
      *)
        echo "ob-reset: no decision after 5.5 minutes; request expired" >&2
        exit 1
        ;;
    esac
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "unknown command: $cmd" >&2; usage; exit 2
    ;;
esac
