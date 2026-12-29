#!/bin/sh
set -u
dir=/run/open-bot/screens
[ -d "$dir" ] || exit 0
environ_marker() {
  (cat "/proc/$1/environ" 2>/dev/null || runuser -u agent -- cat "/proc/$1/environ" 2>/dev/null) |
    tr '\0' '\n' | grep '^OB_SCREEN_SESSION=' || true
}
for path in "$dir"/*; do
  [ -d "$path" ] || continue
  session=$(basename "$path")
  display=$(cat "$path/display" 2>/dev/null || true)
  pid=$(cat "$path/xvfb.pid" 2>/dev/null || true)
  [ -n "$display" ] || continue
  [ -n "$pid" ] || continue
  # A session is listed only while the Xvfb on its display is its own. Every
  # Xvfb carries its owner in OB_SCREEN_SESSION (screen-up start_group). The
  # pid file alone let a session whose Xvfb died list on whichever session's
  # Xvfb had taken its display over — the double booking the allocator then
  # refuses with screen_binding_conflict (#289).
  owner=0
  marked=0
  for xp in $(pgrep -f "^Xvfb :$display " 2>/dev/null || true); do
    marker=$(environ_marker "$xp")
    [ -n "$marker" ] || continue
    marked=1
    [ "$marker" = "OB_SCREEN_SESSION=$session" ] && owner=1
  done
  if [ "$marked" -eq 0 ]; then
    # Xvfb from a pre-marker image: the recorded pid must really be an Xvfb
    # on this display, or the session's own Chromium must still run behind one.
    if kill -0 "$pid" 2>/dev/null \
      && tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q "Xvfb :$display "; then
      owner=1
    elif pgrep -f "^Xvfb :$display " >/dev/null 2>&1 \
      && pgrep -f "user-data-dir=/home/agent/.config/chromium-threads/$session( |$)" >/dev/null 2>&1; then
      owner=1
    fi
  fi
  [ "$owner" -eq 1 ] || continue
  [ -S "/tmp/.X11-unix/X$display" ] || continue
  # Last CLI-driven activity (screen-up/heal touch this); the control plane
  # merges it with its DB stamp so a busy agent's screen is never the LRU
  # victim. 0 when the stamp is missing (pre-update images).
  stamp=$(stat -c %Y "$path/last-active" 2>/dev/null || echo 0)
  held=""
  [ ! -f "/home/agent/.open-bot/vnc/$session.hold" ] || held="held"
  [ ! -f "/home/agent/.open-bot/vnc/$session.login" ] || held="held"
  echo "$session $display $stamp $held"
done
