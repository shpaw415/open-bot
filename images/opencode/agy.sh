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
#     — the file cli-status.sh reads.
#   - It self-updates in place. Its directory is root-owned here, so
#     updates arrive with the image, like Claude Code's npm install.
#   - It signs in from its interactive screen, with a browser on the same
#     machine. SSH_CONNECTION tells the CLI it serves a remote machine,
#     which switches it to the form that works here: `agy acp --login`
#     prints a Google link, reads the authorization code the callback page
#     shows, stores the sign-in and exits. That is the headless `agy
#     login` the control plane drives; the desktop bridge then talks to the
#     same program over the Agent Client Protocol.
#
# No `set -e`: Ctrl+C is the user's way out of a sign-in, and it must not
# end the launcher on a sign-in that just succeeded.
#
# Env: AGY_REAL_BIN (tests), AGY_LOGIN_REFRESH (the models refresh run
#      after a sign-in, default /opt/open-bot/cli-bridge/apply-config.ts),
#      AGY_LOGOUT_HELPER (the native sign-out, default
#      /opt/open-bot/cli-bridge/antigravity.ts).
set -u

REAL="${AGY_REAL_BIN:-/opt/antigravity/agy}"
export AGY_CLI_DISABLE_AUTO_UPDATE=true
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true
export AGY_ACP_FORCE_FILE_STORAGE=1
export SSH_CONNECTION="${SSH_CONNECTION:-127.0.0.1 0 127.0.0.1 0}"

home="${HOME:-/home/agent}"
export HOME="$home"
token_dir="$home/.gemini/antigravity-cli"

# A non-empty token file is the sign-in. When the pattern matches nothing
# the shell hands it through literally and -s fails: the signed-out
# answer.
logged_in() {
  for token in "$token_dir"/antigravity-oauth-token*; do
    [ -s "$token" ] && return 0
  done
  return 1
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
  if [ ! -t 0 ]; then
    echo "agy login needs the Providers page terminal: the authorization code is typed into it." >&2
    exit 1
  fi
  echo "Antigravity sign-in: open the link, sign in with your Google account, then paste the authorization code here."
  # The sign-in runs in the foreground, on this terminal: a closed
  # terminal hangs up on both of us.
  "$REAL" acp --login "$@"
  code=$?
  if [ "$code" != 0 ]; then
    echo "Antigravity: sign-in was not completed."
    exit 1
  fi
  if ! logged_in; then
    echo "Antigravity: the CLI ended its sign-in without writing $token_dir/antigravity-oauth-token, where the desktop reads it. Open an issue with ob-improve." >&2
    exit 1
  fi
  # The models the account can use go into opencode.json now: OpenCode
  # restarts as soon as this exits and offers them from then on.
  # Skip when running inside an isolated multi-account staging HOME so
  # adding/re-authenticating a standby account never touches /home/agent.
  if [ "${OPEN_BOT_OAUTH_STAGING:-0}" != "1" ]; then
    refresh="${AGY_LOGIN_REFRESH:-/opt/open-bot/cli-bridge/apply-config.ts}"
    if [ -f "$refresh" ]; then
      echo "Antigravity: signed in. Loading the models of your plan…"
      timeout 120 bun "$refresh" >/dev/null 2>&1 || true
    fi
  fi
  echo "Antigravity: done. OpenCode is picking up your models; you can close this terminal."
  exit 0
fi

if [ "${1:-}" = "logout" ]; then
  shift
  if logged_in; then
    # The agent clears what it stored for this sign-in method; a CLI that
    # cannot (any failure) has the sign-in file removed instead. It goes
    # either way: the desktop's "signed in" is that file.
    helper="${AGY_LOGOUT_HELPER:-/opt/open-bot/cli-bridge/antigravity.ts}"
    if [ -x "$REAL" ] && [ -f "$helper" ]; then
      timeout 90 bun "$helper" logout >/dev/null 2>&1 || true
    fi
    rm -f "$token_dir"/antigravity-oauth-token*
    echo "Signed out of Antigravity."
  else
    echo "Antigravity was not signed in."
  fi
  exit 0
fi

[ -x "$REAL" ] || missing_cli
exec "$REAL" "$@"
