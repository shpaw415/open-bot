#!/bin/sh
# ob-config — configure models, playback voice and speech language from inside the desktop.
# Persists on the control plane (config page source of truth) and applies to
# this desktop. Never prints or edits auth files.
set -eu

BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"

usage() {
  cat >&2 <<'EOF'
Usage:
  ob-config set-model chat PROVIDER/MODEL --session SESSION [--default]
  ob-config test stt|tts --session SESSION
  ob-config languages [stt|tts]
  ob-config set-language [stt|tts] CODE --session SESSION
  ob-config voices
  ob-config set-voice VOICE_ID|--custom --session SESSION
  ob-config models stt|tts
  ob-config set-model stt|tts PROVIDER/MODEL --session SESSION
  ob-config set-model image|video|model3d MODEL

Chat: choose a connected pair from ob-thread models. The owner approves the
switch in this chat. By default only this conversation changes. --default
sets the account default and leaves thread pins intact. End the turn after
filing and wait for the receipt. No keys are accepted.

Speech: list choices with ob-config models stt or ob-config models tts.
Use a listed pair (e.g. openai-stt/gpt-4o-transcribe or openai-tts/tts-1).
The owner approves one account-wide service and enters any missing credentials
on the private card. End the turn and wait for the receipt.

Tests: the owner approves a 3-second microphone recording (stt) or a fixed
playback sample (tts). Provider charges may apply. End the turn and wait for
the result. ob-secret status REQUEST_ID returns status without private media.

Language: use ob-config languages stt or ob-config languages tts. Choose a code
for transcription (stt) or playback (tts). Omit the side to set both. auto
enables transcription detection or restores the playback provider default.
The owner approves the personal preference. End the turn and wait for the receipt.

Voices: list the active TTS model's voices, then request a listed ID (e.g. nova).
When allowCustom is true, --custom lets the owner enter a private voice ID.
Approval changes only the owner's playback voice. Wait for the receipt.

Media: switches the configured model for that provider group, keeps the provider and
its saved key, and applies the new marker to this desktop immediately.
Editing ~/.config/open-bot/*.json by hand does not survive a desktop start;
this command does.
EOF
}

case "${1:-}" in
  -h|--help|help) usage; exit 0 ;;
  test)
    [ "$#" -eq 4 ] && [ "$3" = --session ] && [ -n "$4" ] || { usage; exit 2; }
    case "$2" in stt|tts) ;; *) usage; exit 2 ;; esac
    exec ob-secret request --session "$4" --operation voice.test --target "$2"
    ;;
  languages)
    [ "$#" -le 2 ] || { usage; exit 2; }
    if [ "$#" -eq 2 ]; then
      case "$2" in stt|tts) ;; *) usage; exit 2 ;; esac
    fi
    catalog=$(ob-secret providers)
    printf '%s\n' "$catalog" | jq -e --arg side "${2:-}" '
      .speechLanguages | (if $side == "" then . else .[$side] end)
      // error("Speech settings unavailable. Check Settings → Voice.")'
    exit
    ;;
  set-language)
    prefix=""
    if [ "$#" -eq 5 ]; then
      case "$2" in stt|tts) prefix="$2/" ;; *) usage; exit 2 ;; esac
      shift
    fi
    [ "$#" -eq 4 ] && [ "$3" = --session ] && [ -n "$4" ] || { usage; exit 2; }
    case "$2" in auto|[a-z][a-z]) ;; *) usage; exit 2 ;; esac
    exec ob-secret request --session "$4" --operation voice.language --target "$prefix$2"
    ;;
  voices)
    [ "$#" -eq 1 ] || { usage; exit 2; }
    catalog=$(ob-secret providers)
    printf '%s\n' "$catalog" | jq -e '.ttsVoices // error("No active TTS voices. Check Settings → Voice.")'
    exit
    ;;
  set-voice)
    [ "$#" -eq 4 ] && [ -n "$2" ] && [ "$3" = --session ] && [ -n "$4" ] || { usage; exit 2; }
    exec ob-secret request --session "$4" --operation voice.speaker --target "$2"
    ;;
esac

if [ "${1:-}" = models ]; then
  [ "$#" -eq 2 ] || { usage; exit 2; }
  case "$2" in stt|tts) ;; *) usage; exit 2 ;; esac
  catalog=$(ob-secret providers)
  printf '%s\n' "$catalog" | jq -e --arg kind "$2" '.voiceModels[$kind]'
  exit
fi

case "${2:-}" in
  chat|stt|tts)
    [ "${1:-}" = set-model ] || { usage; exit 2; }
    { [ "$#" -eq 5 ] || { [ "$#" -eq 6 ] && [ "$6" = --default ]; }; } &&
      [ "$4" = --session ] && [ -n "$5" ] || { usage; exit 2; }
    case "$3" in
      ?*/?*) ;;
      *) usage; exit 2 ;;
    esac
    if [ "$2" != chat ]; then
      [ "$#" -eq 5 ] || { usage; exit 2; }
      exec ob-secret request --session "$5" --operation voice.select --target "$2/$3"
    fi
    operation=chat.select
    if [ "$#" -eq 6 ]; then operation=chat.default; fi
    exec ob-secret request --session "$5" --operation "$operation" --target "$3"
    ;;
esac
[ $# -eq 3 ] || { usage; exit 2; }
cmd="$1"
kind="$2"
model="$3"
[ "$cmd" = "set-model" ] || { usage; exit 2; }

case "$kind" in
  image|video|model3d) ;;
  *)
    echo "ob-config: kind must be chat, stt, tts, image, video, or model3d" >&2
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
