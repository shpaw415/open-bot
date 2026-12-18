#!/bin/sh
# ob-backup — back up and restore this desktop from inside the container.
# Talks to the open-bot control plane; never prints the auth token.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"
CONNECT_TIMEOUT="${OB_BACKUP_CONNECT_TIMEOUT:-10}"
MAX_TIME="${OB_BACKUP_MAX_TIME:-30}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-backup create [--label TEXT] [--no-wait]   back up this desktop's volumes and private plugin DBs
  ob-backup list                                list backups that include this desktop
  ob-backup show ID                             show one backup's contents
  ob-backup restore ID [--no-wait]              restore this desktop from a backup.
                                                Needs the user's approval in the open-bot
                                                dashboard (password confirmation), then the
                                                desktop restarts and this session ends.

The control-plane database, shared memory/projects, media, and other users are
only included in full backups an admin starts from the dashboard.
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
      echo "ob-backup: control plane request failed" >&2
      exit 1
    }
  else
    HTTP_STATUS=$(curl -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$MAX_TIME" \
      -X "$method" -H "Authorization: Bearer $TOKEN" \
      -o "$req_tmp" -w '%{http_code}' "$BASE$path") || {
      rm -f "$req_tmp"
      echo "ob-backup: control plane request failed" >&2
      exit 1
    }
  fi
  REQ_BODY=$(cat "$req_tmp")
  rm -f "$req_tmp"
}

fail_on_error() {
  msg=$(printf '%s' "$REQ_BODY" | jq -r '.error // empty' 2>/dev/null) || msg=""
  if [ -n "$msg" ]; then
    echo "ob-backup: $msg" >&2
    exit 1
  fi
  case "$HTTP_STATUS" in
    2??) ;;
    *)
      echo "ob-backup: control plane returned HTTP $HTTP_STATUS" >&2
      exit 1
      ;;
  esac
}

urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

# poll STATE_URL JQ_EXPR TERMINAL_VALUES TIMEOUT_S (raw body -> $POLLFILE)
poll_field() {
  url="$1"
  field="$2"
  terminals="$3"
  timeout_s="$4"
  deadline=$(( $(date +%s) + timeout_s ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    code=$(curl -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$MAX_TIME" \
      -X GET -H "Authorization: Bearer $TOKEN" \
      -o "$POLLFILE" -w '%{http_code}' "$BASE$url" 2>/dev/null) || code=000
    if [ "$code" = "401" ]; then
      echo "unauthorized"
      return 0
    fi
    if [ "$code" = "404" ]; then
      echo "not_found"
      return 0
    fi
    value=$(jq -r "$field" "$POLLFILE" 2>/dev/null) || value=""
    for t in $terminals; do
      if [ "$value" = "$t" ]; then
        echo "$value"
        return 0
      fi
    done
    sleep 3
  done
  echo "timeout"
}

[ $# -ge 1 ] || { usage; exit 2; }
cmd="$1"
shift

case "$cmd" in
  create)
    label=""
    wait=1
    while [ $# -gt 0 ]; do
      case "$1" in
        --label)
          [ $# -ge 2 ] || { usage; exit 2; }
          label="$2"; shift 2 ;;
        --label=*)
          label="${1#--label=}"; shift ;;
        --no-wait)
          wait=0; shift ;;
        *) echo "unknown option: $1" >&2; usage; exit 2 ;;
      esac
    done
    # Avoid `label` as a jq variable name (reserved keyword in jq 1.6).
    body=$(jq -n --arg lbl "$label" '{label: (if $lbl == "" then null else $lbl end)}')
    request POST /api/backup/run "$body"
    fail_on_error
    id=$(printf '%s' "$REQ_BODY" | jq -r '.id // empty')
    if [ -z "$id" ]; then
      echo "ob-backup: invalid response from control plane" >&2
      exit 1
    fi
    echo "backup $id started"
    if [ "$wait" -eq 0 ]; then
      exit 0
    fi
    POLLFILE="$(mktemp)"
    trap 'rm -f "$POLLFILE"' EXIT HUP INT TERM
    state=$(poll_field "/api/backup/$(urlencode "$id")" \
      '.run.state // (if .manifest then "done" else empty end)' \
      "done failed" 1800)
    if [ "$state" = "done" ]; then
      jq -r '(.run.manifest // .manifest) | "backup finished: \(.id) (\(.totalBytes) bytes)"' "$POLLFILE"
    elif [ "$state" = "failed" ]; then
      msg=$(jq -r '.run.error // "backup failed"' "$POLLFILE")
      echo "ob-backup: $msg" >&2
      exit 1
    elif [ "$state" = "unauthorized" ] || [ "$state" = "not_found" ]; then
      echo "ob-backup: lost access to backup status ($state); check the dashboard" >&2
      exit 1
    else
      echo "ob-backup: still running after 30m; check the dashboard" >&2
      exit 1
    fi
    ;;
  list)
    request GET /api/backup
    fail_on_error
    printf '%s' "$REQ_BODY" | jq -r '.backups[] |
      "\(.id)  \(.totalBytes) bytes  \(.trigger)\(if .label then " (" + .label + ")" else "" end)\(if .encrypted then " [encrypted]" else "" end)"'
    ;;
  show)
    [ $# -eq 1 ] || { usage; exit 2; }
    request GET "/api/backup/$(urlencode "$1")"
    fail_on_error
    printf '%s' "$REQ_BODY" | jq '.run.manifest // .manifest'
    ;;
  restore)
    backup_id=""
    wait=1
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-wait) wait=0; shift ;;
        -*) echo "unknown option: $1" >&2; usage; exit 2 ;;
        *)
          [ -z "$backup_id" ] || { usage; exit 2; }
          backup_id="$1"; shift ;;
      esac
    done
    [ -n "$backup_id" ] || { usage; exit 2; }
    body=$(jq -n --arg bid "$backup_id" '{action: "restore", backupId: $bid}')
    request POST /api/reset-requests "$body"
    fail_on_error
    request_id=$(printf '%s' "$REQ_BODY" | jq -r '.id // empty')
    if [ -z "$request_id" ]; then
      echo "ob-backup: invalid response from control plane" >&2
      exit 1
    fi
    echo "restore of backup $backup_id requested."
    if [ "$wait" -eq 0 ]; then
      echo "Request $request_id is waiting for the user's approval in the dashboard."
      exit 0
    fi
    echo "Waiting for the user to approve it in the open-bot dashboard (password required)..."
    POLLFILE="$(mktemp)"
    trap 'rm -f "$POLLFILE"' EXIT HUP INT TERM
    status=$(poll_field "/api/reset-requests/$(urlencode "$request_id")" \
      '.status // empty' "approved denied expired" 330)
    case "$status" in
      approved)
        echo "Approved. The desktop is being restored and will restart."
        echo "This session ends now. The dashboard shows the result."
        ;;
      denied)
        echo "ob-backup: the user denied the restore" >&2
        exit 1
        ;;
      expired)
        echo "ob-backup: the request was not approved in time and expired" >&2
        exit 1
        ;;
      unauthorized)
        echo "The desktop session token is no longer valid (desktop restarted or reset)."
        echo "Check the dashboard for the restore outcome."
        ;;
      not_found)
        echo "ob-backup: approval request disappeared (control plane may have restarted); check the dashboard" >&2
        exit 1
        ;;
      *)
        echo "ob-backup: no decision after 5.5 minutes; request expired" >&2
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
