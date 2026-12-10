#!/bin/sh
# Antigravity CLI launcher for the desktop. /usr/local/bin/agy is this
# script; the CLI itself is /opt/antigravity/agy (image-built, root-owned).
#
# The CLI is built for a developer workstation and expects three things
# the desktop cannot give it, so every invocation runs through here:
#
#   - It keeps its sign-in in the OS keyring (D-Bus secret service). The
#     desktop has none, so file token storage is forced and the sign-in is
#     ~/.gemini/antigravity-cli/antigravity-oauth-token on the home volume
#     — the file cli-status.sh reads and `agy logout` removes.
#   - It self-updates in place. Its directory is root-owned here, so
#     updates arrive with the image, like Claude Code's npm install.
#   - It signs in only from its interactive UI and signs out only through
#     /logout. `agy login` and `agy logout` give the control plane the
#     same pair the other CLI providers have.
#
# No `set -e`: Ctrl+C is the user's way out of the sign-in screen, and a
# sleep it interrupts must not end the launcher around a sign-in that
# just succeeded.
#
# Env: AGY_REAL_BIN (tests), AGY_LOGIN_SETTLE_SECONDS (default 6),
#      AGY_LOGIN_STOP_SECONDS (default 5), AGY_LOGIN_REFRESH (default
#      /opt/open-bot/cli-bridge/apply-config.ts).
set -u

REAL="${AGY_REAL_BIN:-/opt/antigravity/agy}"
export AGY_CLI_DISABLE_AUTO_UPDATE=true
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true

home="${HOME:-/home/agent}"
export HOME="$home"
token_dir="$home/.gemini/antigravity-cli"
settle="${AGY_LOGIN_SETTLE_SECONDS:-6}"

# A non-empty token file is the sign-in. When the pattern matches nothing
# the shell hands it through literally and -s fails: the signed-out
# answer.
logged_in() {
  for token in "$token_dir"/antigravity-oauth-token*; do
    [ -s "$token" ] && return 0
  done
  return 1
}

restore_terminal() {
  # Leave the alternate screen, bracketed paste and cursor modes as the
  # UI left them, so the result lines land on a clean terminal.
  printf '\033[?1049l\033[?2004l\033[?25h\033[0m\r\n'
}

# Close the sign-in screen. A UI that does not act on TERM must not hold
# a finished sign-in hostage.
stop_tui() {
  kill -TERM "$tui" 2>/dev/null || true
  (sleep "${AGY_LOGIN_STOP_SECONDS:-5}"; kill -KILL "$tui" 2>/dev/null) &
  guard=$!
  wait "$tui" 2>/dev/null || true
  kill "$guard" 2>/dev/null || true
  wait "$guard" 2>/dev/null || true
}

missing_cli() {
  echo "The Antigravity CLI is not installed in this desktop. Rebuild images, then sleep and start the desktop." >&2
  exit 1
}

if [ "${1:-}" = "login" ]; then
  shift
  if logged_in; then
    echo "Antigravity is already signed in."
    exit 0
  fi
  [ -x "$REAL" ] || missing_cli
  if [ ! -t 0 ] || [ ! -t 1 ]; then
    echo "agy login needs the Providers page terminal: the sign-in happens on the CLI's interactive screen." >&2
    exit 1
  fi
  # The UI owns Ctrl+C (it interrupts a turn and exits when pressed
  # twice); this shell only watches for the sign-in. The child resets the
  # handler itself: a background job of a non-interactive shell would
  # otherwise start with the signal ignored.
  trap ':' INT
  (trap - INT; exec "$REAL" "$@") &
  tui=$!
  while kill -0 "$tui" 2>/dev/null; do
    if logged_in; then
      # Let the CLI finish what it does right after a sign-in (account
      # setup, first-launch screens) before its screen is closed.
      sleep "$settle"
      break
    fi
    sleep 1
  done
  if logged_in; then
    stop_tui
    restore_terminal
    echo "Antigravity: signed in. Loading the models of your plan…"
    # The models the account can use go into opencode.json now: OpenCode
    # restarts as soon as this exits and offers them from then on.
    refresh="${AGY_LOGIN_REFRESH:-/opt/open-bot/cli-bridge/apply-config.ts}"
    if [ -f "$refresh" ]; then
      timeout 120 bun "$refresh" >/dev/null 2>&1 || true
    fi
    echo "Antigravity: done. OpenCode is picking up your models; you can close this terminal."
    exit 0
  fi
  wait "$tui" 2>/dev/null || true
  echo "Antigravity: sign-in was not completed."
  exit 1
fi

if [ "${1:-}" = "logout" ]; then
  shift
  if logged_in; then
    rm -f "$token_dir"/antigravity-oauth-token*
    echo "Signed out of Antigravity."
  else
    echo "Antigravity was not signed in."
  fi
  exit 0
fi

[ -x "$REAL" ] || missing_cli
exec "$REAL" "$@"
