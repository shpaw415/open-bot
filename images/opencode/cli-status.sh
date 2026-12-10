#!/bin/sh
# Probe the CLI subscription providers inside the desktop: installed?
# logged in? Emits one JSON object the control plane parses with
# parseCliStatus (apps/control/src/cli-bridge/providers.ts). Never
# fails: a missing CLI is data, not an error. No credential contents
# are read into the output beyond the account label Claude reports.
export HOME="${HOME:-/home/agent}"

json_bool() { [ "$1" = "1" ] && printf 'true' || printf 'false'; }
# --- Claude Code -------------------------------------------------------
claude_installed=0
claude_logged=0
claude_account=""
if command -v claude >/dev/null 2>&1; then
  claude_installed=1
  status=$(timeout 15 claude auth status --json 2>/dev/null || true)
  if [ -n "$status" ]; then
    if printf '%s' "$status" | jq -e '.loggedIn == true' >/dev/null 2>&1; then
      claude_logged=1
    fi
    claude_account=$(printf '%s' "$status" | jq -r '.email // .account.email // .accountEmail // empty' 2>/dev/null || true)
  fi
  # Fallback when the status command is unavailable in this CLI build:
  # the stored OAuth credential file is the login.
  if [ "$claude_logged" = "0" ] && [ -s "$HOME/.claude/.credentials.json" ]; then
    claude_logged=1
  fi
fi

# --- Muse -------------------------------------------------------------
# The launcher keeps its binary next to itself and needs that directory
# writable. Installed means either the binary is already on disk, or
# `muse` resolves to the home launcher (seed-muse.sh layout) so the
# first run can download it. A bare launcher file in /usr/local/bin
# (the pre-seed layout) can do neither and reports not installed.
muse_installed=0
muse_logged=0
if command -v muse >/dev/null 2>&1; then
  mdir="$HOME/.local/bin"
  if [ -f "$mdir/.muse-version" ]; then
    mver=$(cat "$mdir/.muse-version" 2>/dev/null || true)
    [ -n "$mver" ] && [ -x "$mdir/muse-bin-$mver" ] && muse_installed=1
  fi
  mresolved=$(readlink -f "$(command -v muse)" 2>/dev/null || true)
  [ "$mresolved" = "$mdir/muse" ] && muse_installed=1
  muse_auth="${MUSE_AUTH_PATH:-${XDG_CONFIG_HOME:-$HOME/.config}/muse/auth.json}"
  [ -s "$muse_auth" ] && muse_logged=1
fi

# --- Antigravity --------------------------------------------------------
# agy.sh (the /usr/local/bin/agy launcher) forces file token storage, so
# the sign-in is a token file and the probe is offline. The models are the
# catalog `agy models` last published for this account (the bridge's
# cache), reported for the Providers page: running the CLI here would put
# a network call on every probe.
agy_installed=0
agy_logged=0
agy_models=""
# The launcher alone is not the CLI: a build whose download failed still
# ships agy.sh, so the binary it execs has to be there too.
if command -v agy >/dev/null 2>&1 && [ -x "${AGY_REAL_BIN:-/opt/antigravity/agy}" ]; then
  agy_installed=1
  for token in "$HOME"/.gemini/antigravity-cli/antigravity-oauth-token*; do
    [ -s "$token" ] && agy_logged=1
  done
  agy_cache="$HOME/.open-bot/cli-bridge/antigravity-models.json"
  # The plan's catalog was never discovered: the sign-in's own refresh
  # can run before the CLI can list models (seen on a first sign-in).
  # Discover it now, once — the merge is idempotent — under a lock so
  # two probes do not both run it.
  if [ "$agy_logged" = "1" ] && [ ! -s "$agy_cache" ]; then
    agy_lock="$HOME/.open-bot/cli-bridge/antigravity-discover.lock"
    if [ -d "$agy_lock" ] && [ -n "$(find "$agy_lock" -maxdepth 0 -mmin +2 2>/dev/null)" ]; then
      rm -rf "$agy_lock"
    fi
    if mkdir "$agy_lock" 2>/dev/null; then
      timeout 90 bun /opt/open-bot/cli-bridge/apply-config.ts >/dev/null 2>&1 || true
      rmdir "$agy_lock" 2>/dev/null || true
    fi
  fi
  if [ -s "$agy_cache" ]; then
    agy_models=$(jq -c '[.models[]? | {id: .id, name: (.name // .id)}]' "$agy_cache" 2>/dev/null || true)
  fi
fi

# --- Codex -----------------------------------------------------------------
# `codex login status` is offline: it reads the stored sign-in and exits
# non-zero without one. The models are the catalog the bridge's
# `model/list` last remembered for this account (its cache), reported
# for the Providers page without a network call.
codex_installed=0
codex_logged=0
codex_models=""
if command -v codex >/dev/null 2>&1; then
  codex_installed=1
  if timeout 15 codex login status >/dev/null 2>&1; then
    codex_logged=1
  fi
  codex_cache="$HOME/.open-bot/cli-bridge/codex-models.json"
  if [ -s "$codex_cache" ]; then
    codex_models=$(jq -c '[.models[]? | {id: .id, name: (.name // .id)}]' "$codex_cache" 2>/dev/null || true)
  fi
fi

jq -n \
  --argjson ci "$(json_bool "$claude_installed")" \
  --argjson cl "$(json_bool "$claude_logged")" \
  --arg ca "$claude_account" \
  --argjson mi "$(json_bool "$muse_installed")" \
  --argjson ml "$(json_bool "$muse_logged")" \
  --argjson ai "$(json_bool "$agy_installed")" \
  --argjson al "$(json_bool "$agy_logged")" \
  --arg am "$agy_models" \
  --argjson xi "$(json_bool "$codex_installed")" \
  --argjson xl "$(json_bool "$codex_logged")" \
  --arg xm "$codex_models" \
  '{
    claudeCode: ({installed: $ci, loggedIn: $cl} + (if $ca == "" then {} else {account: $ca} end)),
    museCode: {installed: $mi, loggedIn: $ml},
    antigravity: ({installed: $ai, loggedIn: $al}
      + (if $am == "" or $am == "[]" then {} else {models: ($am | fromjson)} end)),
    codex: ({installed: $xi, loggedIn: $xl}
      + (if $xm == "" or $xm == "[]" then {} else {models: ($xm | fromjson)} end))
  }'
