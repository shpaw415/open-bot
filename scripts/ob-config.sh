#!/bin/sh
# ob-config — change a chat or media model from inside the desktop.
# Persists on the control plane (config page source of truth) and applies to
# this desktop. Never prints or edits auth files.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-config set-model chat PROVIDER/MODEL --session SESSION [--default]
  ob-config set-model image|video|model3d MODEL

Chat: choose a connected pair from ob-thread models. The owner approves the
switch in this chat. By default only this conversation changes. --default
sets the account default and leaves thread pins intact. End the turn after
filing and wait for the receipt. No keys are accepted.

Media: switches the configured model for that provider group, keeps the provider and
its saved key, and applies the new marker to this desktop immediately.
Editing ~/.config/open-bot/*.json by hand does not survive a desktop start;
this command does.
EOF
}

case "${1:-}" in
  -h|--help|help) usage; exit 0 ;;
esac

if [ "${1:-}" = set-model ] && [ "${2:-}" = chat ]; then
  { [ "$#" -eq 5 ] || { [ "$#" -eq 6 ] && [ "$6" = --default ]; }; } &&
    [ "$4" = --session ] && [ -n "$5" ] || { usage; exit 2; }
  case "$3" in
    ?*/?*) ;;
    *) usage; exit 2 ;;
  esac
  operation=chat.select
  if [ "$#" -eq 6 ]; then operation=chat.default; fi
  exec ob-secret request --session "$5" --operation "$operation" --target "$3"
fi
[ $# -eq 3 ] || { usage; exit 2; }
cmd="$1"
kind="$2"
model="$3"
[ "$cmd" = "set-model" ] || { usage; exit 2; }

case "$kind" in
  image|video|model3d) ;;
  *)
    echo "ob-config: kind must be chat, image, video, or model3d" >&2
    exit 2
    ;;
esac

TOKEN="${OPEN_BOT_LLM_TOKEN:?OPEN_BOT_LLM_TOKEN is not set}"
body=$(jq -n --arg kind "$kind" --arg model "$model" '{kind: $kind, model: $model}')
out=$(curl -sS -X PUT -H "Authorization: Bearer $TOKEN" \
  -H "content-type: application/json" -d "$body" "$BASE/api/agent-config")

msg=$(printf '%s' "$out" | jq -r '.error // empty' 2>/dev/null) || msg=""
if [ -n "$msg" ]; then
  echo "ob-config: $msg" >&2
  exit 1
fi
printf '%s\n' "$out" | jq '{provider, model, applied}'
