#!/bin/sh
# usage: screen-heal.sh SESSION
# Exit 0 when the session's screen and its Chromium are up, recreating them
# once via screen-up.sh (idempotent) if Xvfb or the browser died. Exits 1
# with a stderr message when there is nothing to heal onto.
set -eu
session=${1:-}
case "$session" in
  *[!A-Za-z0-9_-]* | "") exit 1 ;;
esac
if [ -f "/home/agent/.open-bot/vnc/$session.login" ]; then
  echo "The user has this screen. Wait for sign-in to finish." >&2
  exit 1
fi
audit() {
  # Recovery/refusal events only — the healthy fast path runs on every CLI
  # call and must stay cheap and quiet. Appended under a lock: screen-up and
  # screen-down write the same file.
  file=/home/agent/.open-bot/screens.log
  (touch "$file" && chmod 0666 "$file") 2>/dev/null || true
  (exec 7>>"$file" && flock 7 && printf '%s heal %s %s %s\n' \
    "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$session" "${1:-}" "${2:-}" >&7) \
    2>/dev/null || true
}
list=/opt/open-bot/screen-list.sh
chromium() {
  pgrep -f "user-data-dir=/home/agent/.config/chromium-threads/$session" >/dev/null 2>&1
}
# Fast path: one pid check, one socket test, one pgrep — the common healthy
# case skips the whole-desktop screen-list sweep on every CLI call. The touch
# keeps a CLI-active screen fresh for the LRU pick (see ensureInner).
run_dir=/run/open-bot/screens/$session
display_now=$(cat "$run_dir/display" 2>/dev/null || true)
case "$display_now" in [2-9]) ;; *) display_now="" ;; esac
pid_now=$(cat "$run_dir/xvfb.pid" 2>/dev/null || true)
if [ -n "$display_now" ] && [ -n "$pid_now" ] \
  && kill -0 "$pid_now" 2>/dev/null \
  && [ -S "/tmp/.X11-unix/X$display_now" ] \
  && [ -s "/home/agent/.open-bot/vnc/$session" ] \
  && [ -s "/home/agent/.open-bot/cdp/$session" ] \
  && [ "$(cat "/home/agent/.open-bot/cdp/$session")" = "$((9222 + display_now))" ] \
  && [ "$(cat "/home/agent/.open-bot/vnc/$session")" = "computer::$((5900 + display_now))" ] \
  && chromium; then
  touch "$run_dir/last-active" 2>/dev/null || true
  exit 0
fi
listing=$("$list" 2>/dev/null || true)
if printf '%s\n' "$listing" | grep -q "^$session " && chromium; then
  actual=$(printf '%s\n' "$listing" | awk -v session="$session" '$1 == session { print $2; exit }')
  case "$actual" in
    [2-9])
      if [ "$(cat "/home/agent/.open-bot/cdp/$session" 2>/dev/null || true)" = "$((9222 + actual))" ] \
        && [ "$(cat "/home/agent/.open-bot/vnc/$session" 2>/dev/null || true)" = "computer::$((5900 + actual))" ]; then exit 0; fi ;;
  esac
  # Live browser, mismatched transport binding: reconcile through the
  # allocator, never drive the port that now belongs to somebody else.
  exec /opt/open-bot/screen-ensure.sh "$session"
fi
portfile=/home/agent/.open-bot/cdp/$session
[ -s "$portfile" ] || exec /opt/open-bot/screen-ensure.sh "$session"
port=$(cat "$portfile")
case "$port" in
  922[4-9] | 923[01]) ;;
  *)
    exec /opt/open-bot/screen-ensure.sh "$session"
    ;;
esac
display=$((port - 9222))
# Only a DIFFERENT live session may hold the display: closing the last tab
# kills Chromium while this session's own Xvfb is still listed, and its own
# row must never block its own heal (screen-up relaunches the browser below).
if "$list" 2>/dev/null | grep -v "^$session " | awk '{print $2}' | grep -qx "$display"; then
  audit refused "display:$display"
  exec /opt/open-bot/screen-ensure.sh "$session"
fi
sudo -n /opt/open-bot/screen-up.sh "$session" "$display" >/dev/null 2>&1 || true
# screen-up serializes on a flock with the prompt-path ensure; on a cold or
# busy desktop the first sync can take most of a minute. Wait for it before
# declaring the screen lost.
i=0
while [ "$i" -lt 45 ]; do
  if "$list" 2>/dev/null | grep -q "^$session "; then
    # Xvfb is listed before Chromium's CDP port is listening; the caller's
    # retry right after a heal would otherwise still hit ECONNREFUSED.
    cdp=$(cat "$portfile")
    j=0
    while [ "$j" -lt 15 ]; do
      curl -s -m 1 -o /dev/null "http://127.0.0.1:$cdp/json/version" && {
        audit ok "display:$display"
        exit 0
      }
      j=$((j + 1))
      sleep 1
    done
    audit ok "display:$display"
    exit 0
  fi
  i=$((i + 1))
  sleep 1
done
if pgrep -f "^Xvfb :$display " >/dev/null 2>&1; then
  echo "the screen for $session is still starting (display $display). Run the command again in a moment." >&2
  exit 1
fi
echo "the screen for $session did not come back up (display $display). Last Xvfb log lines:" >&2
tail -3 "/tmp/open-bot-xvfb-$display.log" 2>/dev/null >&2 || true
exit 1
