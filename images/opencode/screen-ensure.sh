#!/bin/sh
# Authoritative allocation/recovery. Never picks a display or writes portfiles.
#
# Exit 0: the screen is ready. Exit 1: a definite refusal or failure
# (capacity, user-held, failed, conflict) — the message names it. Exit 3:
# the screen is still provisioning after the bounded wait — a waitable
# state, not a failure (#279); rerun the same command shortly.
set -eu
session=${1:-}
case "$session" in ''|*[!A-Za-z0-9_-]*) echo "bad screen session" >&2; exit 1 ;; esac
[ "${#session}" -le 128 ] || exit 1
base=${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}
token=${OPEN_BOT_LLM_TOKEN:-}
[ -n "$token" ] || { echo "screen provisioning unavailable: desktop token is missing" >&2; exit 1; }
# A cold relaunch (Chromium starting on a saturated desktop) takes about a
# minute. The bound matches the control plane's allocation settle window so
# this wrapper never gives up right before the screen becomes ready.
deadline=$(( $(date +%s) + 90 ))
method=POST
body=""
# The first call asks the control plane to block for capacity/provisioning
# in one request (POST {waitSeconds}); every later call is a cheap GET
# poll — a repeated POST would queue behind the in-flight provisioning
# lock and add load to a desktop that is already saturated.
waited_once=0
while :; do
  remaining=$((deadline - $(date +%s)))
  if [ "$remaining" -le 0 ]; then
    printf '{"screen":"%s","state":"provisioning","waitedSeconds":90,"next":"run the same command again in ~30s, or ob-thread screen %s to inspect; do not use another screen"}\n' "$session" "$session" >&2
    exit 3
  fi
  if [ "$waited_once" = 0 ]; then
    # One bounded long-poll: the route blocks until ready or its own wait
    # deadline, so the budget must exceed waitSeconds by a margin.
    wait_s=60
    if [ "$remaining" -lt 70 ]; then
      wait_s=$((remaining - 10))
      [ "$wait_s" -ge 1 ] || wait_s=1
    fi
    body=$(jq -cn --argjson wait "$wait_s" '{waitSeconds: $wait}')
    budget=$((wait_s + 10))
    waited_once=1
  else
    method=GET
    body=""
    budget=8
  fi
  [ "$budget" -le "$remaining" ] || budget=$remaining
  if [ "$method" = POST ]; then
    result=$(curl -sS --connect-timeout 3 --max-time "$budget" -X POST \
      -H "Authorization: Bearer $token" -H "content-type: application/json" \
      -d "$body" "$base/api/threads/$session/screen" 2>/dev/null) || result=""
  else
    result=$(curl -sS --connect-timeout 3 --max-time "$budget" -X GET \
      -H "Authorization: Bearer $token" "$base/api/threads/$session/screen" 2>/dev/null) || result=""
  fi
  # A transport failure (curl 28/52/56/7: timeout, empty reply, reset,
  # refused) is "no answer yet", never a verdict: the desktop is busy
  # provisioning, which is exactly when its control routes answer slowly.
  # Poll again inside the deadline instead of reporting an unverified
  # result that reads like a page failure (#279).
  if [ -z "$result" ]; then
    sleep 1
    continue
  fi
  state=$(printf '%s' "$result" | jq -r '.state // empty' 2>/dev/null) || state=""
  case "$state" in
    ready)
      if ! printf '%s' "$result" | jq -e --arg id "$session" '.sessionId == $id and (has("held") == false or .held == false)' >/dev/null; then
        echo "screen root or hold status unverified" >&2
        exit 1
      fi
      exit 0 ;;
    allocating) ;;
    *)
      detail=$(printf '%s' "$result" | jq -r '.message // .error // .code // "screen state unavailable"' 2>/dev/null) || detail="screen state unavailable"
      printf 'screen %s: %s — inspect with ob-thread screen %s\n' "${state:-unverified}" "$detail" "$session" >&2
      exit 1 ;;
  esac
  sleep 1
done
