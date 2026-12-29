# Source before resolving a CDP port or VNC host. The shared lock is held
# through exec and child exit. A switch takes the same lock exclusively.
# Heal before locking: the control allocator needs this lock too.
guard_refuse() {
  echo "Screen changed or is reserved for sign-in. Stop and check the current screen." >&2
  exit 1
}
guard_current() {
  [ "$#" = 5 ] && [ "$2" = ready ] || return 1
  case "$3:$4" in *[!0-9:]*) return 1 ;; esac
  case "$5" in [2-9]) ;; *) return 1 ;; esac
  [ "$(awk '$3 != "Z" {print $22}' "/proc/$3/stat" 2>/dev/null)" = "$4" ] &&
    [ "$(cat "/run/open-bot/screens/$session/display" 2>/dev/null)" = "$5" ] &&
    [ "$(cat "/home/agent/.open-bot/cdp/$session" 2>/dev/null)" = "$((9222 + $5))" ] &&
    [ "$(cat "/home/agent/.open-bot/vnc/$session" 2>/dev/null)" = "computer::$((5900 + $5))" ]
}
case "$session" in *[!A-Za-z0-9_-]*|"") guard_refuse ;; esac
guard_free() {
  if [ -f "/home/agent/.open-bot/vnc/$session.hold" ]; then
    echo "The user holds this screen. Stop input." >&2
    exit 1
  fi
  [ ! -f "/home/agent/.open-bot/vnc/$session.login" ] || guard_refuse
}
guard_free
guard_path=/run/open-bot/screens/.commands/$session
guard_ticket=$(cat "$guard_path.ticket" 2>/dev/null || true)
if [ -n "${OB_COMMAND_TICKET:-}" ]; then
  [ "$OB_COMMAND_TICKET" = "$session $guard_ticket" ] || guard_refuse
elif ! guard_current $guard_ticket; then
  case "$guard_ticket" in "blocked"|*" pending "*) guard_refuse ;; esac
  [ "${guard_no_wake:-0}" != 1 ] || guard_refuse
  /opt/open-bot/screen-ensure.sh "$session" >&2 || exit $?
  next_ticket=$(cat "$guard_path.ticket" 2>/dev/null) || guard_refuse
  # Do not reissue work admitted against a browser that just died.
  case "$guard_ticket" in ""|stopped|enrolled) guard_ticket=$next_ticket ;; esac
fi
exec 7<"$guard_path.lock"
flock -s -w 3 7 || guard_refuse
[ "$(cat "$guard_path.ticket")" = "$guard_ticket" ] || guard_refuse
guard_current $guard_ticket || guard_refuse
guard_free
export OB_COMMAND_TICKET="$session $guard_ticket"
touch "/run/open-bot/screens/$session/last-active" 2>/dev/null || true
