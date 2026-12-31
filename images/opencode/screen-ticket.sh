# Source from the command guard or VNC takeover with session set.
# Recheck this ticket under the command lock before trusting the screen.
guard_current() {
  [ "$#" = 5 ] && [ "$2" = ready ] || return 1
  case "$3" in ""|*[!0-9]*) return 1 ;; esac
  case "$4" in ""|*[!0-9]*) return 1 ;; esac
  case "$5" in [2-9]) ;; *) return 1 ;; esac
  [ "$(awk '$3 != "Z" {print $22}' "/proc/$3/stat" 2>/dev/null)" = "$4" ] &&
    [ "$(cat "/run/open-bot/screens/$session/display" 2>/dev/null)" = "$5" ] &&
    [ "$(cat "/home/agent/.open-bot/cdp/$session" 2>/dev/null)" = "$((9222 + $5))" ] &&
    [ "$(cat "/home/agent/.open-bot/vnc/$session" 2>/dev/null)" = "computer::$((5900 + $5))" ]
}
