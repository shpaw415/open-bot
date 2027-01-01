#!/bin/sh
set -eu
session=${1:-}
display=${2:-}
if [ "${#session}" -gt 128 ]; then
  echo "bad session" >&2
  exit 1
fi
case "$session" in
  *[!A-Za-z0-9_-]* | "")
    echo "bad session" >&2
    exit 1
    ;;
esac
case "$display" in
  [2-9]) ;;
  *)
    echo "bad display" >&2
    exit 1
    ;;
esac

run_dir=/run/open-bot/screens/$session
mkdir -p "$run_dir" /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix

audit() {
  # One line per start/stop/heal so a "who took the screen" question has an
  # answer. Three scripts append here: write under a lock, or two of them
  # interleave into a corrupted line exactly when the transition matters.
  # Never fatal.
  local file=/home/agent/.open-bot/screens.log
  (touch "$file" && chmod 0666 "$file") 2>/dev/null || true
  (exec 7>>"$file" && flock 7 && printf '%s %s %s %s\n' \
    "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$1" "$session" "${2:-$display}" >&7) \
    2>/dev/null || true
}

gates=/run/open-bot/screens/.commands
helper=/opt/open-bot/chrome-profile.sh
# The command lock lives outside the replaceable session directory.
mkdir -p "$gates"
exec 6>"$gates/$session.lock"
flock -w 8 6 || { echo screen_busy >&2; exit 1; }

# Per-display claim: a prompt-time ensure (control plane) and a CLI-side heal
# recover different sessions onto the same display without sharing the
# per-session lock below; serialize every claim on the display itself so one
# session's teardown never pkills the other's Xvfb mid-start.
mkdir -p /run/open-bot/screens
exec 8>"/run/open-bot/screens/.display-$display.lock"
flock -w 60 8 || { audit refused display-lock-timeout; echo "screen display lock timed out" >&2; exit 1; }

# Prompt-time ensure (control plane) and CLI-side screen-heal.sh can both get
# here at once; serialize so a full restart never tears down the other's Xvfb.
# A bounded wait keeps CLI calls from blocking past the agent's step budget.
exec 9>"$run_dir.lock"
flock -w 60 9 || { audit refused session-lock-timeout; echo "screen session lock timed out" >&2; exit 1; }

profile=/home/agent/.config/chromium-threads/$session
key=${3:-default}
if [ "$key" != default ]; then
  case "$key" in *[!0-9a-f-]*) exit 1 ;; esac
  profile=/home/agent/.config/open-bot-chrome/$key
  exec 5>"$gates/$key.writer"
else
  exec 5</dev/null
fi
port=$((5900 + display))
cdp=$((9222 + display))
mkdir -p /home/agent/.open-bot/vnc /home/agent/.open-bot/cdp
chown agent:agent /home/agent/.open-bot/vnc /home/agent/.open-bot/cdp
publish_binding() {
  echo "computer::$port" >"/home/agent/.open-bot/vnc/$session"
  echo "$cdp" >"/home/agent/.open-bot/cdp/$session"
  chown agent:agent "/home/agent/.open-bot/vnc/$session" "/home/agent/.open-bot/cdp/$session"
}

pid_alive() {
  [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null
}

fix_prefs() {
  prefs=$profile/Default/Preferences
  # The managed thread keeps its cookies. Keep new credentials out of
  # Chrome's password store and suppress automatic sign-in and address/card
  # suggestions here, without changing standalone app windows or old logins.
  source_prefs=$prefs
  [ ! -L "$profile/Default" ] && [ ! -L "$prefs" ] || exit 1
  if [ ! -f "$prefs" ]; then
    runuser -u agent -- mkdir -p "$profile/Default"
    source_prefs=/dev/null
  fi
  tmp=$(mktemp)
  if runuser -u agent -- jq -es '
    (.[0] // {}) |
    .profile.exit_type = "Normal" |
    .profile.exited_cleanly = true |
    .credentials_enable_service = false |
    .credentials_enable_autosignin = false |
    .autofill.profile_enabled = false |
    .autofill.credit_card_enabled = false
  ' "$source_prefs" >"$tmp"; then
    chown agent:agent "$tmp"
    runuser -u agent -- mv "$tmp" "$prefs"
  else
    rm -f "$tmp"
  fi
}

start_group() {
  name=$1
  shift
  # Only the browser supervisor inherits the writer lease.
  (if [ "$name" != chromium ]; then exec 5>&-; fi
  exec setsid runuser -u agent -- env \
    HOME=/home/agent \
    DISPLAY=":$display" \
    XDG_RUNTIME_DIR="/tmp/open-bot-runtime-$display" \
    OB_SCREEN_SESSION="$session" \
    "$@") >/tmp/open-bot-$name-$display.log 2>&1 4>&- 6>&- 8>&- 9>&- &
  echo $! >"$run_dir/$name.pid"
}

# A tight cgroup kills renderers ("Aw Snap") once usage closes on the cap;
# cap the renderer process count so one heavy tab storm cannot exhaust the
# whole budget. Only bites under a <=6 GiB memory.max.
renderer_limit=""
mem_max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo max)
case "$mem_max" in
  "" | max | *[!0-9]*) ;;
  *) [ "$mem_max" -le 6442450944 ] && renderer_limit="--renderer-process-limit=6" ;;
esac

start_chromium() {
  chrome_sandbox=--disable-namespace-sandbox
  chromium_sandbox=--no-sandbox
  if [ "${OPEN_BOT_DISK_BLOCK:-0}" = 1 ]; then
    # The setuid helper requires SYS_ADMIN. Use the user-namespace sandbox
    # for both browsers and refuse startup if the host does not support it.
    chrome_sandbox=--disable-setuid-sandbox
    chromium_sandbox=--disable-setuid-sandbox
  fi
  if [ -x /opt/google/chrome/google-chrome ]; then
    start_group chromium /opt/google/chrome/google-chrome \
      "$chrome_sandbox" \
      --disable-dev-shm-usage \
      --enable-unsafe-swiftshader \
      --ozone-platform=x11 \
      --window-position=0,0 \
      --password-store=basic \
      --hide-crash-restore-bubble \
      --no-first-run \
      --remote-debugging-port="$cdp" \
      --remote-debugging-address=127.0.0.1 \
      --remote-allow-origins=* \
      --disable-search-engine-choice-screen \
      --window-size=1920,1200 \
      --force-device-scale-factor=1 \
      $renderer_limit \
      --user-data-dir="$profile" \
      about:blank
  else
    start_group chromium chromium \
      "$chromium_sandbox" \
      --disable-dev-shm-usage \
      --enable-unsafe-swiftshader \
      --ozone-platform=x11 \
      --window-position=0,0 \
      --password-store=basic \
      --hide-crash-restore-bubble \
      --no-first-run \
      --remote-debugging-port="$cdp" \
      --remote-debugging-address=127.0.0.1 \
      --remote-allow-origins=* \
      --window-size=1920,1200 \
      --force-device-scale-factor=1 \
      $renderer_limit \
      --user-data-dir="$profile" \
      about:blank
  fi
}

# Ownership is a property of the live Xvfb: start_group stamps every server
# with OB_SCREEN_SESSION, so the display's holder is read off the process.
# A claim file in /run outlives none of its processes yet survives a
# container restart (writable layer), and a claim whose owner died must
# never refuse the session that now runs on the display (#289).
xvfb_pids() {
  pgrep -f "^Xvfb :$1 " 2>/dev/null || true
}

environ_marker() {
  (cat "/proc/$1/environ" 2>/dev/null || runuser -u agent -- cat "/proc/$1/environ" 2>/dev/null) |
    tr '\0' '\n' | grep '^OB_SCREEN_SESSION=' || true
}

cmdline_is_xvfb() {
  tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null | grep -q "Xvfb :$2 "
}

# claim_live OWNER DISPLAY — true only when an Xvfb on DISPLAY belongs to
# OWNER. An Xvfb from a pre-marker image falls back to the claimant's own pid
# file, which is the rule that let a stale claim pass once a new owner's
# Xvfb answered for it.
claim_live() {
  claim_dir=/run/open-bot/screens/$1
  for xp in $(xvfb_pids "$2"); do
    marker=$(environ_marker "$xp")
    if [ -n "$marker" ]; then
      [ "$marker" = "OB_SCREEN_SESSION=$1" ] && return 0
      continue
    fi
    claim_pid=$(cat "$claim_dir/xvfb.pid" 2>/dev/null || true)
    case "$claim_pid" in
      '' | *[!0-9]*) continue ;;
    esac
    kill -0 "$claim_pid" 2>/dev/null || continue
    cmdline_is_xvfb "$claim_pid" "$2" && return 0
  done
  return 1
}

refuse_display() {
  audit "$1" "$2"
  rm -f "/home/agent/.open-bot/vnc/$session" "/home/agent/.open-bot/cdp/$session"
  echo "display $display is in use by another session" >&2
  exit 1
}

for claim in /run/open-bot/screens/*/display; do
  [ -f "$claim" ] || continue
  owner=$(basename "$(dirname "$claim")")
  [ "$owner" = "$session" ] && continue
  [ "$(cat "$claim" 2>/dev/null)" = "$display" ] || continue
  if ! claim_live "$owner" "$display"; then
    # Only the claim is retired, never the owner's run_dir: its own screen-up
    # may be mid-start and writes fresh pid files there.
    rm -f "$claim"
    audit stale-claim "owner:$owner"
    continue
  fi
  refuse_display refused "owner:$owner"
done

existing=0
if [ -f "$run_dir/display" ] && [ "$(cat "$run_dir/display")" = "$display" ] &&
   pid_alive "$run_dir/xvfb.pid" && [ -S "/tmp/.X11-unix/X$display" ]; then
  existing=1
fi
if [ "${OB_CHROME_SWITCH:-}" = 1 ] && [ "$existing" != 1 ]; then
  echo stale_binding >&2
  exit 1
fi

# Ownership check: another live session may already run on this display (it
# would not have been listed while its screen-up was starting). Refuse instead
# of tearing its Xvfb down — the caller reports "display in use" and the next
# prompt picks a free display. A claim only counts while a live Xvfb actually
# holds the display: a crashed owner (SIGKILLed container, OOM) leaves a stale
# run_dir and socket behind, and the takeover below reclaims those safely.
# The same goes for an Xvfb whose owner lost its run_dir and so is invisible
# to the allocator: it is reclaimed once that session's browser is gone, and
# refused while a browser still runs behind it — tearing that down would
# destroy somebody's working screen.
for xp in $(xvfb_pids "$display"); do
  marker=$(environ_marker "$xp")
  case "$marker" in
    '' | "OB_SCREEN_SESSION=$session") continue ;;
  esac
  other=${marker#OB_SCREEN_SESSION=}
  if [ -s "$gates/$other.json" ] ||
     pgrep -f "user-data-dir=/home/agent/.config/chromium-threads/$other( |$)" >/dev/null 2>&1; then
    refuse_display refused-unlisted "owner:$other"
  fi
done
if [ "${OB_CHROME_SWITCH:-}" = 1 ] || [ "$key" != default ]; then
  # Serialize against manual takeover.
  control=/home/agent/.open-bot/vnc/$session.control-lock
  runuser -u agent -- touch "$control"
  exec 4<"$control"
  flock -w 3 4 || { echo screen_held >&2; exit 1; }
fi
action=$("$helper" prepare "$@")
if [ "$action" = reuse ]; then
  [ "$existing" = 1 ] || { echo browser_unverified >&2; exit 1; }
  if ! pid_alive "$run_dir/openbox.pid"; then start_group openbox openbox; fi
  touch "$run_dir/last-active" 2>/dev/null || true
  publish_binding
  echo "ok $display"
  exit 0
fi
[ "$action" = start ] || exit 1
if [ "$key" = default ]; then
  mkdir -p "$profile"
  /opt/open-bot/sync-chromium.sh pull "$session"
  chown -R agent:agent /home/agent/.config/chromium /home/agent/.config/chromium-threads
fi
# Named profiles must already exist and have passed the pairing check.
[ -d "$profile" ] && [ ! -L "$profile" ] || exit 1
runuser -u agent -- rm -f "$profile/SingletonLock" "$profile/SingletonCookie" "$profile/SingletonSocket"
fix_prefs

launch_browser() {
  start_chromium
  "$helper" finish "$session" >/dev/null
  publish_binding
  start_group devtools bun /opt/open-bot/nav/devtools.ts "$session"
  touch "$run_dir/last-active" 2>/dev/null || true
}

if [ "$existing" = 1 ]; then
  if ! pid_alive "$run_dir/openbox.pid"; then start_group openbox openbox; fi
  launch_browser
  audit up relaunch
  echo "ok $display"
  exit 0
fi
for name in xvfb openbox; do
  if [ -f "$run_dir/$name.pid" ]; then
    pid=$(cat "$run_dir/$name.pid")
    kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  fi
done
rm -f "/tmp/.X11-unix/X$display" "/tmp/.X$display-lock"

mkdir -p "/tmp/open-bot-runtime-$display"
# A crashed earlier start can leave an Xvfb alive on this display holding the
# abstract socket with no pid file; take the display over completely.
pkill -f "Xvfb :$display " 2>/dev/null || true
i=0
while pgrep -f "^Xvfb :$display " >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 30 ]; then break; fi
  sleep 0.1
done
chown agent:agent "/tmp/open-bot-runtime-$display"
start_group xvfb Xvfb ":$display" -screen 0 1920x1200x24 -ac -extension MIT-SHM
i=0
while [ ! -S "/tmp/.X11-unix/X$display" ]; do
  i=$((i + 1))
  if [ "$i" -gt 150 ]; then
    echo "Xvfb did not start" >&2
    exit 1
  fi
  sleep 0.1
done
# start_group records the runuser wrapper pid, which can die independently of
# the server; screen-list needs the real Xvfb pid to stay listed.
server_pid=$(pgrep -f "^Xvfb :$display " | head -n 1 || true)
[ -n "$server_pid" ] && echo "$server_pid" >"$run_dir/xvfb.pid" || true
chmod 777 "/tmp/.X11-unix/X$display" || true
start_group openbox openbox
echo "$display" >"$run_dir/display"
launch_browser
audit up start
echo "ok $display"
