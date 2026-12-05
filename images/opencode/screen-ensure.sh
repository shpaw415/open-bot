#!/bin/sh
# Authoritative allocation/recovery. Never picks a display or writes portfiles.
set -eu
session=${1:-}
case "$session" in ''|*[!A-Za-z0-9_-]*) echo "bad screen session" >&2; exit 1 ;; esac
[ "${#session}" -le 128 ] || exit 1
base=${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}
token=${OPEN_BOT_LLM_TOKEN:-}
[ -n "$token" ] || { echo "screen provisioning unavailable: desktop token is missing" >&2; exit 1; }
deadline=$(( $(date +%s) + 45 ))
method=POST
while :; do
  remaining=$((deadline - $(date +%s)))
  if [ "$remaining" -le 0 ]; then echo "screen allocation is unverified; inspect with ob-thread screen $session" >&2; exit 1; fi
  budget=8
  if [ "$remaining" -lt "$budget" ]; then budget=$remaining; fi
  result=$(curl -sS --connect-timeout 3 --max-time "$budget" -X "$method" \
    -H "Authorization: Bearer $token" "$base/api/threads/$session/screen") || {
      echo "screen provisioning result is unverified; inspect with ob-thread screen $session before retrying" >&2
      exit 1
    }
  state=$(printf '%s' "$result" | jq -r '.state // empty' 2>/dev/null) || state=""
  case "$state" in
    ready) exit 0 ;;
    allocating) ;;
    *)
      detail=$(printf '%s' "$result" | jq -r '.message // .error // .code // "screen state unavailable"' 2>/dev/null) || detail="screen state unavailable"
      printf 'screen %s: %s — inspect with ob-thread screen %s\n' "${state:-unverified}" "$detail" "$session" >&2
      exit 1 ;;
  esac
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "screen is still allocating; inspect with ob-thread screen $session (do not use another screen)" >&2
    exit 1
  fi
  method=GET
  sleep 1
done
