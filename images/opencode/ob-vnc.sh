#!/bin/sh
set -eu
if [ "${1:-}" != "--session" ] || [ -z "${2:-}" ]; then
  echo "usage: ob-vnc --session SESSION [--dialog] command..." >&2
  echo "SESSION is the screen id in the system instructions. Do not guess a port." >&2
  exit 1
fi
session=$2
shift 2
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
[ ! -d /run/open-bot/screens/.commands ] || . /opt/open-bot/screen-guard.sh
file=/home/agent/.open-bot/vnc/$session
check_screen_access() {
  if [ -f "${file}.login" ]; then
    echo "Sign-in is in progress. Wait for Open-Bot to resume the task." >&2
    exit 1
  fi
  if [ -f "${file}.hold" ]; then
    echo "The user has this screen. Stop input until they say they are done on the screen." >&2
    exit 1
  fi
}
check_screen_access
if [ -z "${OB_COMMAND_TICKET:-}" ]; then /opt/open-bot/screen-heal.sh "$session" >&2 || exit $?; fi
if [ ! -s "$file" ]; then
  echo "no screen for $session. Do not try port 5900 or another host." >&2
  exit 1
fi
check_screen_access
host=$(cat "$file")
case "$host" in
  computer::590[2-9]) ;;
  *)
    echo "bad screen address" >&2
    exit 1
    ;;
esac
port=${host##*::}
display=$((port - 5900))
cdp=$((9222 + display))
# A focus probe can itself heal the session. Never follow a changed binding
# or inject into a screen handed to the user while we were preparing input.
binding_matches() {
  bound=''
  IFS= read -r bound <"$1" || [ -n "$bound" ] || return 1
  [ "$bound" = "$2" ]
}
require_owner() {
  if ! binding_matches "$file" "$host" ||
    ! binding_matches "/home/agent/.open-bot/cdp/$session" "$cdp" ||
    ! binding_matches "/run/open-bot/screens/$session/display" "$display" ||
    [ -f "${file}.hold" ] || [ -f "${file}.login" ]; then
    echo 'ob-vnc: screen held or binding changed; stopping input' >&2
    exit 1
  fi
}
state=/home/agent/.open-bot/capture-$cdp.json
# The screen's devtools recorder dir: it holds the emulated-viewport spec
# (ob-chrome viewport) and receives the capture's restore handshake (#303).
devtools=/home/agent/.open-bot/devtools/$session

# --dialog: the caller is deliberately typing into a native dialog (a GTK
# file chooser focused via `ob-vnc focus`), where the browser hasFocus gate
# would refuse legitimate input (#244).
dialog_mode=0
if [ "${1:-}" = "--dialog" ]; then
  dialog_mode=1
  shift
fi

# Input honesty (#230/#244/#247/#253): keys, text, and clicks only land in
# the page when the browser window actually has X focus. A definitive
# document.hasFocus() === false refuses the call BEFORE dispatching
# (exit 3, nothing sent). Unknown focus also refuses. ob-chrome eval reaches the
# same CDP port this session already binds.
page_focused() {
  focused=$(ob-chrome --session "$session" eval 'document.hasFocus()' --raw 2>/dev/null) || focused=""
  [ "$focused" = "true" ]
}
input_gate() {
  [ "$dialog_mode" = 1 ] && return 0
  if page_focused; then return 0; fi
  printf '%s\n' '{"ok":false,"code":"browser-window-not-focused","hasFocus":false,"hint":"click into the page (ob-page click ID or ob-vnc move/click) and retry once; typing into a native dialog? focus it with ob-vnc focus WINDOW_ID and re-run with --dialog"}'
  exit 3
}
# Kill the xclip processes serving THIS screen's display only (#207). The old
# `pkill -x xclip` matched every xclip on the machine, and each thread has its
# own X display — so one thread's paste killed another thread's serving
# xclip and that thread's next paste silently served nothing. Ownership is
# read from each process's own DISPLAY environment, never assumed.
kill_display_xclip() {
  for pid in $(pgrep -x xclip 2>/dev/null); do
    if tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null | grep -qx "DISPLAY=:$display"; then
      kill "$pid" 2>/dev/null || true
    fi
  done
}
# Value length of the focused editable, empty when CDP cannot answer or the
# focus is not value-bearing. Length only: the pasted/typed text never
# enters an argument or a receipt (#228/#229).
focused_length() {
  ob-chrome --session "$session" eval '(() => { const el = document.activeElement; return el && "value" in el ? String(el.value || "").length : -1 })()' --raw 2>/dev/null || true
}
# Normalize a length probe to a non-negative integer or "".
clean_length() {
  case "$1" in
    '' | *[!0-9]* | -*) printf '' ;;
    *) printf '%s' "$1" ;;
  esac
}
# A Ctrl+V chord pastes from the clipboard; whether the page accepted it is a
# separate fact (#207). Compares the focused editable's value length before
# and after and prints the shared paste receipt: exit 2 + hint when nothing
# changed, 0 when it did, and an explicit "unverified" when no value-bearing
# editable is focused. Never a bare success.
paste_receipt() {
  before_len=$(clean_length "$1")
  [ -n "$before_len" ] || {
    printf '{"pasted":true,"observed":"unverified","via":"key","hint":"no value-bearing focused editable — verify with ob-page read"}\n'
    return 0
  }
  after_len=$(paste_length "$before_len")
  [ -n "$after_len" ] || {
    printf '{"pasted":true,"observed":"unverified","via":"key","length":{"before":%s},"hint":"the focused editable became unreadable — verify with ob-page read"}\n' "$before_len"
    return 0
  }
  if [ "$after_len" = "$before_len" ]; then
    printf '{"pasted":false,"observed":"length unchanged in the focused editable","via":"key","length":{"before":%s,"after":%s},"hint":"the Ctrl+V chord was sent but the focused editable did not change length — the clipboard may be empty or owned by another selection (serve it with ob-vnc paste), the page may have refused the paste, or a selection was replaced by equally long text; confirm the content with ob-page read before retrying"}\n' "$before_len" "$after_len"
    return 2
  fi
  printf '{"pasted":true,"observed":"length changed","via":"key","length":{"before":%s,"after":%s}}\n' "$before_len" "$after_len"
  return 0
}

# Fast acceptance, with the original settling window for delayed pastes.
paste_length() {
  for delay in 0.04 0.31; do
    sleep "$delay"
    length=$(clean_length "$(focused_length)")
    if [ -n "$length" ] && [ "$length" != "$1" ]; then break; fi
  done
  printf '%s' "$length"
}

# One chord segment -> its X keysym name. Named keys are case-sensitive in
# xdotool ("Tab" works, "tab" is "No such key name"), so lookup is by the
# lowercased segment while single characters keep their case.
xkey_one() {
  lower=$1
  case "$lower" in *[A-Z]*) lower=$(printf '%s' "$1" | tr 'A-Z' 'a-z') ;; esac
  case "$lower" in
    enter | return) printf 'Return' ;;
    esc | escape) printf 'Escape' ;;
    bsp | backspace) printf 'BackSpace' ;;
    pgup | pageup) printf 'Page_Up' ;;
    pgdn | pagedown) printf 'Page_Down' ;;
    ins | insert) printf 'Insert' ;;
    del | delete) printf 'Delete' ;;
    tab) printf 'Tab' ;;
    home) printf 'Home' ;;
    end) printf 'End' ;;
    up) printf 'Up' ;;
    down) printf 'Down' ;;
    left) printf 'Left' ;;
    right) printf 'Right' ;;
    space | spacebar) printf 'space' ;;
    # Function keys are X-keysym capitalized ("F10"); a raw multi-char
    # token falls through to the lowercase catch-all, which xdotool
    # rejects with "No such key name f10" (#232).
    f[0-9]*) printf 'F%s' "${lower#f}" ;;
    # Bracket keys ship as X keysym names; a literal "[" also works, but
    # vncdotool only knows the single-char form (#199).
    '[' | bracketleft) printf 'bracketleft' ;;
    ']' | bracketright) printf 'bracketright' ;;
    '{' | braceleft) printf 'braceleft' ;;
    '}' | braceright) printf 'braceright' ;;
    # xdotool speaks X keysym names, where vncdo takes single chars:
    # translate the zoom chord both ways the fallback can receive it (#124).
    = | plus) printf 'equal' ;;
    minus) printf 'minus' ;;
    control) printf 'ctrl' ;;
    meta) printf 'super' ;;
    ctrl | shift | alt | super) printf '%s' "$lower" ;;
    *)
      if [ "${#1}" -eq 1 ]; then printf '%s' "$1"; else printf '%s' "$lower"; fi
      ;;
  esac
}

# A whole chord ("ctrl-plus", "ctrl-=", "shift+Tab") -> xdotool form
# ("ctrl+equal", "shift+Tab"). The old translation only mapped bare tokens
# and blindly swapped '-' for '+', so chord segments kept vncdo's lowercase
# aliases and xdotool rejected them (#130).
xkey() {
  if [ "$1" = "-" ]; then
    printf 'minus'
    return
  fi
  case "$1" in
    '+') printf 'plus'; return ;;
    *[+-]*) chord=$1 ;;
    *) xkey_one "$1"; return ;;
  esac
  oldifs=$IFS
  IFS='-+'
  set -f
  # shellcheck disable=SC2086 # word splitting on '-' is the chord split
  set -- $chord
  set +f
  IFS=$oldifs
  out=""
  for part in "$@"; do
    [ -n "$part" ] || continue
    mapped=$(xkey_one "$part")
    if [ -n "$out" ]; then out="$out+$mapped"; else out="$mapped"; fi
  done
  printf '%s' "$out"
}

local_ready() {
  DISPLAY=:$display timeout -k 1 2 xdotool getdisplaygeometry >/dev/null 2>&1
}

local_input() {
  require_owner
  DISPLAY=:$display timeout -k 1 20 xdotool "$@"
}

xdotool_input() {
  # Only chain validated pointer arguments. type consumes the rest of an
  # xdotool command; feed it separately so text never becomes a verb.
  while [ "$#" -gt 0 ]; do
    case "$1" in
      move)
        if [ "${4:-}" = click ]; then
          local_input mousemove "$2" "$3" click "$5" || return $?
          shift 5
        else
          local_input mousemove "$2" "$3" || return $?
          shift 3
        fi ;;
      click|mousedown|mouseup)
        local_input "$1" "$2" || return $?
        shift 2 ;;
      key|keyup|keydown)
        mapped=$(xkey "$2") || return 1
        local_input "$1" "$mapped" || return $?
        shift 2 ;;
      type)
        printf '%s' "$2" | local_input type --delay 8 --file - || return $?
        shift 2 ;;
      *) return 1 ;;
    esac
  done
}

release_input() {
  require_owner
  DISPLAY=:$display timeout -k 1 2 xdotool mouseup 1 keyup ctrl keyup shift keyup alt keyup super >/dev/null 2>&1 || true
}

vnc_input() {
  status=0
  # A wedged vncdo must never hang the CLI (field #72: drag never returned
  # and left modifiers/buttons stuck). Bounded, with a best-effort local
  # release of buttons and modifiers on timeout.
  require_owner
  err=$(timeout -k 1 20 vncdo -s "$host" "$@" 2>&1) || status=$?
  [ "$status" -eq 0 ] && return 0
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    release_input
  fi
  # Even a connection error can follow partial dispatch. Never replay.
  printf '%s\n' "$err" "ob-vnc: VNC status $status; inspect before further input" >&2
  return "$status"
}

if [ "${1:-}" = "map" ] || [ "${1:-}" = "hit-image" ]; then
  cmd=$1
  shift
  if [ "$#" -ne 2 ]; then
    echo "usage: ob-vnc --session SESSION map IMAGE_X IMAGE_Y" >&2
    echo "       ob-vnc --session SESSION hit-image IMAGE_X IMAGE_Y" >&2
    exit 1
  fi
  for value in "$1" "$2"; do
    case "$value" in
      '' | *[!0-9]*)
        echo "usage: ob-vnc --session SESSION $cmd IMAGE_X IMAGE_Y" >&2
        exit 1
        ;;
    esac
  done
  exec bun /opt/open-bot/coord.ts "$cmd" "$cdp" "$state" "$1" "$2"
fi
if [ "${1:-}" = "hit" ]; then
  shift
  if [ "$#" -ne 2 ]; then
    echo "usage: ob-vnc --session SESSION hit X Y" >&2
    exit 1
  fi
  for value in "$1" "$2"; do
    case "$value" in
      '' | *[!0-9]*)
        echo "usage: ob-vnc --session SESSION hit X Y" >&2
        exit 1
        ;;
    esac
  done
  exec bun /opt/open-bot/hittest.ts "$cdp" "$1" "$2"
fi
if [ "${1:-}" = "recover" ]; then
  shift
  if [ "$#" -gt 0 ]; then
    echo "usage: ob-vnc --session SESSION recover" >&2
    exit 1
  fi
  vnc_input mouseup 1 mouseup 2 mouseup 3 keyup ctrl keyup rctrl keyup shift keyup rshift \
    keyup alt keyup ralt keyup meta keyup rmeta keyup super keyup rsuper
  echo "released stuck modifiers and pointer buttons. Retry the action once; if the page still does not change, stop input and hand the screen to the user."
  exit 0
fi
usage() {
  echo "usage: ob-vnc --session SESSION paste TEXT | paste --stdin < file" >&2
  exit 2
}
if [ "${1:-}" = "paste" ]; then
  shift
  stdin_paste=0
  if [ "${1:-}" = "--stdin" ]; then
    stdin_paste=1
    # Confidential paste channel (#228/#229): the text rides stdin, never a
    # process argument that a process listing or shell history retains.
    shift
    [ "$#" -eq 0 ] || usage
    if [ -t 0 ]; then
      echo "pipe the paste text on stdin; interactive input is refused" >&2
      exit 2
    fi
    tmp=$(mktemp) || exit 1
    cat >"$tmp"
    size=$(wc -c <"$tmp")
    if [ "$size" -gt 65536 ]; then
      echo "paste text is too long (max 64 KB through stdin)" >&2
      rm -f "$tmp"
      exit 2
    fi
    # Sentinel-terminated read: trailing newlines belong to the paste.
    text=$(cat "$tmp"; printf _OB_PASTE_EOF_)
    text=${text%_OB_PASTE_EOF_}
    rm -f "$tmp"
  else
    [ "$#" -ge 1 ] || {
      echo "usage: ob-vnc --session SESSION paste TEXT | paste --stdin < file" >&2
      exit 1
    }
    text="$*"
  fi
  input_gate
  if command -v xclip >/dev/null 2>&1; then
    before_len=""
    [ -n "$text" ] && before_len=$(focused_length)
    case "$before_len" in
      '' | *[!0-9]* | -*) before_len="" ;;
    esac
    require_owner
    kill_display_xclip
    # Serve UTF8_STRING explicitly: xclip's default STRING target cannot
    # carry code points outside latin-1 (U+2019 was silently dropped, #132).
    # Default silent mode forks its own server after taking the selection.
    if ! printf '%s' "$text" | DISPLAY=:$display timeout -k 1 3 xclip -selection clipboard -t UTF8_STRING 7>&- >/dev/null 2>&1; then
      echo 'ob-vnc: clipboard setup failed; paste not sent' >&2
      exit 1
    fi
    input_gate
    if local_ready; then local_input key ctrl+v; else vnc_input key ctrl-v; fi
    # Paste postcondition (#198/#203/#231): a length-only CDP check — the
    # pasted text itself never enters an argument or a receipt.
    if [ -n "$before_len" ]; then
      after_len=$(paste_length "$before_len")
      case "$after_len" in
        '' | *[!0-9]* | -*) after_len="" ;;
      esac
      if [ -n "$after_len" ]; then
        if [ "$after_len" = "$before_len" ]; then
          printf '{"pasted":false,"observed":"length unchanged in the focused editable","length":{"before":%s,"after":%s},"hint":"confirm content with ob-page read before retrying"}\n' "$before_len" "$after_len"
          exit 2
        fi
        printf '{"pasted":true,"observed":"length changed","length":{"before":%s,"after":%s}}\n' "$before_len" "$after_len"
        exit 0
      fi
    fi
    printf '{"pasted":true,"observed":"unverified","hint":"no value-bearing focused editable — verify with ob-page read"}\n'
    exit 0
  fi
  # No clipboard tool on this image: type on the local display. xdotool
  # type remaps unused keycodes, so it carries full Unicode; vncdo type
  # silently drops code points outside its keymap (#132), so it stays the
  # last resort for plain ASCII only — never a silent lossy paste.
  if command -v xdotool >/dev/null 2>&1; then
    printf '%s' "$text" | local_input type --clearmodifiers --delay 8 --file -
    exit 0
  fi
  if [ "${stdin_paste:-0}" = 1 ]; then
    echo 'ob-vnc: no stdin-capable paste tool' >&2
    exit 1
  fi
  if printf '%s' "$text" | LC_ALL=C grep -q '[^[:print:][:space:]]'; then
    echo "ob-vnc: paste text contains non-ASCII characters and no unicode-capable input path (xclip/xdotool) exists on this desktop — refusing a lossy type; update the desktop image (bun run images && bun run update)" >&2
    exit 1
  fi
  vnc_input type "$text"
  exit 0
fi
# Where did page focus land after an input? Reused by the click, key and
# drag receipts (#230/#240). Empty when CDP cannot answer.
active_element() {
  # A tag name only: ob-chrome prints its own error receipt on stdout when
  # CDP cannot answer, and none of that belongs inside a receipt.
  tag=$(ob-chrome --session "$session" eval 'String((document.activeElement||{}).tagName||"")' --raw 2>/dev/null || true)
  # eval --raw serializes a string as a JSON string.
  case "$tag" in \"*\") tag=${tag#\"}; tag=${tag%\"} ;; esac
  case "$tag" in
    '' | *[!A-Za-z0-9]*) printf '' ;;
    *) printf '%s' "$tag" ;;
  esac
}
# One JSON string for a receipt (#240/#244): a selector, a path or a window
# title is caller- or page-chosen and may carry quotes or backslashes — an
# unescaped one would make the whole receipt line unparseable.
jstr() {
  case "$1" in *[!A-Za-z0-9_+=-]*) ;; *) printf '"%s"' "$1"; return ;; esac
  python3 -c 'import json,sys; sys.stdout.write(json.dumps(sys.argv[1]))' "$1" 2>/dev/null || printf '"%s"' "$(printf '%s' "$1" | tr -d '\\"\n\r\t')"
}
# Does SELECTOR match anything in the page right now? A postcondition for
# verbs whose effect is a page fact, not a keystroke (#240). Prints "true"/
# "false"; empty when CDP cannot answer (the caller treats that as unmet).
expect_met() {
  ob-chrome --session "$session" eval "!!document.querySelector($(printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'))" --raw 2>/dev/null || true
}
if [ "${1:-}" = "drag" ]; then
  shift
  # drag X2 Y2 drags from the current pointer position; drag X1 Y1 X2 Y2
  # starts at X1,Y1. Implemented as an explicit move/mousedown/move/mouseup
  # sequence — vncdotool's own drag verb hangs in the field (#72) and its
  # parser rejects the 4-coordinate form. Optional --expect SELECTOR adds a
  # page postcondition (#240).
  drag_expect=""
  drag_coords=""
  for arg in "$@"; do
    if [ "$drag_expect" = "pending" ]; then
      [ -n "$arg" ] || {
        echo "usage: ob-vnc --session SESSION drag [--expect SELECTOR] X2 Y2 | X1 Y1 X2 Y2" >&2
        exit 1
      }
      drag_expect=$arg
      continue
    fi
    case "$arg" in
      --expect) drag_expect=pending ;;
      --expect=*) drag_expect=${arg#--expect=} ;;
      ''|*[!0-9]*|0?*|??????*) echo 'usage: ob-vnc --session SESSION drag [X1 Y1] X2 Y2' >&2; exit 1 ;;
      *) drag_coords="$drag_coords $arg" ;;
    esac
  done
  [ "$drag_expect" != "pending" ] || {
    echo "usage: ob-vnc --session SESSION drag [--expect SELECTOR] X2 Y2 | X1 Y1 X2 Y2" >&2
    exit 1
  }
  # Word splitting re-joins the coordinate list; globbing stays off so a
  # pattern among the arguments can never expand to file names.
  set -f
  set -- $drag_coords
  set +f
  if [ "$#" -ne 2 ] && [ "$#" -ne 4 ]; then
    echo "usage: ob-vnc --session SESSION drag [--expect SELECTOR] X2 Y2 | X1 Y1 X2 Y2" >&2
    exit 1
  fi
  for value in "$@"; do
    case "$value" in
      '' | *[!0-9]*)
        echo "usage: ob-vnc --session SESSION drag [--expect SELECTOR] X2 Y2 | X1 Y1 X2 Y2" >&2
        exit 1
        ;;
    esac
  done
  drag_status=0
  # Drag delivers pointer input into the page like a click (#240) — same
  # focus gate, same --dialog bypass for deliberate dialog work.
  input_gate
  if [ "$#" -eq 4 ]; then
    start_x=$1 start_y=$2 end_x=$3 end_y=$4
  else
    end_x=$1 end_y=$2
    # The receipt's "from" is where the pointer really is, read from X —
    # never an assumed position.
    loc=$(DISPLAY=:$display xdotool getmouselocation 2>/dev/null || true)
    start_x=$(printf '%s' "$loc" | sed -n 's/.*x:\([0-9]*\).*/\1/p')
    start_y=$(printf '%s' "$loc" | sed -n 's/.*y:\([0-9]*\).*/\1/p')
    case "$start_x$start_y" in
      '' | *[!0-9]*) start_x="" start_y="" ;;
    esac
  fi
  # Intermediate pointer moves (#240): one down-then-up pair with a single
  # jump gives a page no motion to react to — sliders and pointer-driven
  # layouts see nothing change. Eight interpolated moves deliver a real
  # drag. The first move positions the pointer before the button goes down
  # (4-coordinate form); from the current position the pointer is already
  # there, and if X could not say where, the motion is just the path to the
  # end point.
  drag_from_known=0
  case "$start_x$start_y" in
    '' | *[!0-9]*) ;;
    *) drag_from_known=1 ;;
  esac
  drag_move=move
  if local_ready; then drag_move=mousemove; fi
  drag_steps=""
  if [ "$#" -eq 4 ]; then
    drag_steps="$drag_steps $drag_move $start_x $start_y"
  fi
  drag_steps="$drag_steps mousedown 1"
  i=1
  while [ "$i" -le 8 ]; do
    if [ "$drag_from_known" = 1 ]; then
      mx=$((start_x + (end_x - start_x) * i / 8))
      my=$((start_y + (end_y - start_y) * i / 8))
    else
      mx=$end_x
      my=$end_y
    fi
    drag_steps="$drag_steps $drag_move $mx $my"
    # Let the browser process intermediate motion between X events.
    if [ "$drag_move" = mousemove ]; then drag_steps="$drag_steps sleep 0.016"; fi
    i=$((i + 1))
  done
  drag_steps="$drag_steps mouseup 1"
  # shellcheck disable=SC2086 # the step list is meant to word-split
  if [ "$drag_move" = mousemove ]; then
    local_input $drag_steps || drag_status=$?
  else
    vnc_input $drag_steps || drag_status=$?
  fi
  if [ "$drag_status" -ne 0 ]; then
    # Never leave the button (or modifiers) held after a failed drag.
    case "$drag_move:$drag_status" in move:124|move:137) ;; *) release_input ;; esac
    echo "ob-vnc: drag failed — attempted release; inspect before further input" >&2
    exit "$drag_status"
  fi
  # Drag receipt (#240): the sequence was acknowledged by the input channel;
  # whether the page acted on it is not observable from here. `--expect`
  # turns that into a page fact: unmet (or unreadable) exits 2.
  drag_from='{"x":"unknown","y":"unknown"}'
  if [ "$drag_from_known" = 1 ]; then
    drag_from=$(printf '{"x":%s,"y":%s}' "$start_x" "$start_y")
  fi
  drag_active=$(jstr "$(active_element)")
  if [ -n "$drag_expect" ]; then
    sleep 0.3
    drag_expect_json=$(jstr "$drag_expect")
    if [ "$(expect_met "$drag_expect")" = "true" ]; then
      printf '{"dragged":true,"dispatch":"acknowledged","from":%s,"to":{"x":%s,"y":%s},"observed":"expect met","expect":%s,"activeElement":%s}\n' "$drag_from" "$end_x" "$end_y" "$drag_expect_json" "$drag_active"
      exit 0
    fi
    printf '{"dragged":true,"dispatch":"acknowledged","from":%s,"to":{"x":%s,"y":%s},"observed":"expect unmet","expect":%s,"activeElement":%s,"hint":"the pointer sequence was sent; the page did not show SELECTOR (or the selector is invalid) — read the page (ob-page read) and do not repeat the drag blindly"}\n' "$drag_from" "$end_x" "$end_y" "$drag_expect_json" "$drag_active"
    exit 2
  fi
  printf '{"dragged":true,"dispatch":"acknowledged","from":%s,"to":{"x":%s,"y":%s},"observed":"unverified","activeElement":%s,"hint":"queue completion is not page delivery — verify the effect (ob-page read) or pass --expect SELECTOR"}\n' "$drag_from" "$end_x" "$end_y" "$drag_active"
  exit 0
fi
if [ "${1:-}" = "file-dialog" ]; then
  shift
  # file-dialog PATH commits an absolute path into the native Save/Open File
  # chooser that is already open (#244): focus it, open the location entry
  # (ctrl+l), type the path with xdotool — never the clipboard — and press
  # Return. Success follows the chooser's kind: a Save chooser is done when
  # it is GONE and the file is NEW or REWRITTEN (younger than a stamp taken
  # before anything was typed — a target that already existed proves nothing
  # by being there, and a download lands as <name>.crdownload first); an
  # Open chooser is done when it is GONE, since it creates no file. Anything
  # else exits 2 with committed:false and what was observed. The GTK
  # location-entry behaviour is inferred from the toolkit, so the receipt
  # carries its own evidence.
  if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    echo "usage: ob-vnc --session SESSION file-dialog ABSOLUTE_PATH (into an open Save/Open File dialog)" >&2
    exit 1
  fi
  fd_path=$1
  case "$fd_path" in
    /*) ;;
    *)
      echo "ob-vnc: file-dialog needs an absolute path (got \"$fd_path\")" >&2
      exit 1
      ;;
  esac
  # How long the chooser gets to close and the file to land.
  fd_wait=${OB_VNC_DIALOG_WAIT_MS:-5000}
  case "$fd_wait" in
    '' | *[!0-9]*) fd_wait=5000 ;;
  esac
  fd_ticks=$((fd_wait / 250))
  [ "$fd_ticks" -ge 1 ] || fd_ticks=1
  # The chooser is a separate X window carrying the toolkit's own dialog
  # title — Chromium's: "Save File", "Open File", "Open Files", "Select
  # Folder", "Select Folder to Upload" — never a prefix match: a page may be
  # titled "OpenAI" or "Save the date", and a path typed into THAT window
  # lands in the address bar and navigates the browser. An unrecognized
  # title is an explicit unsupported result naming what is on screen.
  fd_matches=""
  fd_titles=""
  for win in $(DISPLAY=:$display xdotool search --onlyvisible --name "." 2>/dev/null); do
    name=$(DISPLAY=:$display xdotool getwindowname "$win" 2>/dev/null || true)
    fd_titles="$fd_titles,$(jstr "${name:-Untitled}")"
    case "$name" in
      "Save File" | "Open File" | "Open Files" | "Select Folder" | "Select Folder to Upload")
        fd_matches="$fd_matches $win"
        ;;
    esac
  done
  fd_titles=${fd_titles#,}
  fd_count=$(printf '%s\n' $fd_matches | grep -c . || true)
  if [ "$fd_count" = 0 ]; then
    active_name=$(DISPLAY=:$display xdotool getwindowname "$(DISPLAY=:$display xdotool getactivewindow 2>/dev/null)" 2>/dev/null || true)
    printf '{"fileDialog":false,"committed":false,"path":%s,"observed":"no Save/Open File window found","activeWindow":%s,"windows":[%s],"hint":"open the dialog first (it is a separate X window titled Save File / Open File); list windows with ob-vnc windows"}\n' "$(jstr "$fd_path")" "$(jstr "$active_name")" "$fd_titles"
    exit 2
  fi
  # One chooser, or the active one among several: with two open and neither
  # active the path could land in either, which is a refusal, not a guess.
  fd_active=$(DISPLAY=:$display xdotool getactivewindow 2>/dev/null || true)
  fd_win=""
  for win in $fd_matches; do
    if [ "$win" = "$fd_active" ]; then fd_win=$win; fi
  done
  if [ -z "$fd_win" ] && [ "$fd_count" = 1 ]; then
    fd_win=$(printf '%s\n' $fd_matches)
  fi
  if [ -z "$fd_win" ]; then
    printf '{"fileDialog":true,"committed":false,"path":%s,"observed":"%s Save/Open File windows are open and none is active","hint":"make the intended one active (ob-vnc focus WINDOW_ID) and retry once"}\n' "$(jstr "$fd_path")" "$fd_count"
    exit 2
  fi
  fd_name=$(DISPLAY=:$display xdotool getwindowname "$fd_win" 2>/dev/null || true)
  case "$fd_name" in
    "Open"*) fd_kind=open ;;
    *) fd_kind=save ;;
  esac
  local_input windowactivate --sync "$fd_win" || true
  sleep 0.2
  fd_active=$(DISPLAY=:$display xdotool getactivewindow 2>/dev/null || true)
  if [ "$fd_active" != "$fd_win" ]; then
    printf '{"fileDialog":true,"committed":false,"path":%s,"kind":"%s","window":{"id":%s,"name":%s},"observed":"could not activate the dialog (active window id %s)","hint":"focus it with ob-vnc focus %s and retry once"}\n' "$(jstr "$fd_path")" "$fd_kind" "$(jstr "$fd_win")" "$(jstr "$fd_name")" "${fd_active:-unknown}" "$fd_win"
    exit 2
  fi
  # A stamp taken before anything is typed: "new or rewritten" is "younger
  # than this". find -newer compares to the nanosecond, where a whole-second
  # mtime read calls half of the overwrites "unmodified".
  fd_stamp=$(mktemp) || exit 1
  # xdotool failing while the path is entered is a receipt, never a bare
  # exit with the dialog half filled.
  fd_xdotool() {
    [ "$(DISPLAY=:$display timeout -k 1 2 xdotool getactivewindow)" = "$fd_win" ] &&
      local_input "$@" || {
      rm -f "$fd_stamp"
      printf '{"fileDialog":true,"committed":false,"path":%s,"kind":"%s","window":{"id":%s,"name":%s},"observed":"xdotool failed while the path was entered","hint":"capture the screen (ob-vnc capture) and read the dialog before retrying"}\n' "$(jstr "$fd_path")" "$fd_kind" "$(jstr "$fd_win")" "$(jstr "$fd_name")"
      exit 2
    }
  }
  fd_xdotool key --clearmodifiers ctrl+l
  sleep 0.15
  fd_xdotool type --clearmodifiers --delay 8 -- "$fd_path"
  sleep 0.15
  fd_xdotool key --clearmodifiers Return
  # The chooser closing is the first fact; for a Save chooser the file
  # landing is the second, polled because a download is renamed into place.
  fd_closed=0
  fd_written=0
  fd_partial=0
  i=0
  while :; do
    if ! DISPLAY=:$display xdotool search --onlyvisible --name "." 2>/dev/null | grep -qx "$fd_win"; then
      fd_closed=1
    fi
    if [ "$fd_kind" = open ]; then
      [ "$fd_closed" = 1 ] && break
    else
      if [ -e "$fd_path" ] && [ -n "$(find "$fd_path" -maxdepth 0 -newer "$fd_stamp" 2>/dev/null)" ]; then
        fd_written=1
        break
      fi
      [ -e "$fd_path.crdownload" ] && fd_partial=1
    fi
    i=$((i + 1))
    [ "$i" -ge "$fd_ticks" ] && break
    sleep 0.25
  done
  rm -f "$fd_stamp"
  if [ "$fd_closed" = 1 ] && { [ "$fd_kind" = open ] || [ "$fd_written" = 1 ]; }; then
    if [ "$fd_kind" = open ]; then
      printf '{"fileDialog":true,"path":%s,"kind":"open","committed":true,"observed":"dialog closed","window":{"id":%s,"name":%s},"note":"an Open chooser creates no file; the page now holds the selection"}\n' "$(jstr "$fd_path")" "$(jstr "$fd_win")" "$(jstr "$fd_name")"
    else
      printf '{"fileDialog":true,"path":%s,"kind":"save","committed":true,"observed":"dialog closed and file present","window":{"id":%s,"name":%s},"note":"GTK location-entry path entry is inferred toolkit behaviour, verified here by the file on disk"}\n' "$(jstr "$fd_path")" "$(jstr "$fd_win")" "$(jstr "$fd_name")"
    fi
    exit 0
  fi
  fd_state="dialog still open"
  [ "$fd_closed" = 1 ] && fd_state="dialog closed"
  fd_file="file absent"
  fd_hint="the path was typed and Return sent; if the dialog is still up it may have kept its own filename (type the Name field instead) or asked to confirm an overwrite — capture the screen (ob-vnc capture) and read the dialog before retrying"
  if [ "$fd_kind" != open ] && [ -e "$fd_path" ]; then
    fd_file="file present"
    if [ "$fd_partial" = 1 ] && [ "$fd_written" = 0 ]; then
      fd_file="download still in progress (a <name>.crdownload sits beside the file)"
    elif [ "$fd_written" = 0 ]; then
      fd_file="file present but unmodified since before the command"
      fd_hint="$fd_hint; the target already existed and was not rewritten, so its presence is not proof of the save"
    fi
  elif [ "$fd_kind" != open ] && [ "$fd_partial" = 1 ]; then
    fd_file="download in progress (<name>.crdownload), the file is not there yet — read it again before retrying"
  fi
  printf '{"fileDialog":true,"path":%s,"kind":"%s","committed":false,"window":{"id":%s,"name":%s},"observed":"%s, %s","hint":%s}\n' "$(jstr "$fd_path")" "$fd_kind" "$(jstr "$fd_win")" "$(jstr "$fd_name")" "$fd_state" "$fd_file" "$(jstr "$fd_hint")"
  exit 2
fi
if [ "${1:-}" = "windows" ]; then
  shift
  if [ "$#" -gt 0 ]; then
    echo "usage: ob-vnc --session SESSION windows" >&2
    exit 1
  fi
  # Native dialogs (GTK file choosers, #82) are separate X windows; VNC key
  # input follows X focus, so list windows and focus explicitly instead of
  # hoping the dialog kept it between calls.
  active=$(DISPLAY=:$display xdotool getactivewindow 2>/dev/null || true)
  for win in $(DISPLAY=:$display xdotool search --onlyvisible "" 2>/dev/null); do
    name=$(DISPLAY=:$display xdotool getwindowname "$win" 2>/dev/null || true)
    [ -n "$name" ] || continue
    mark=""
    [ "$win" = "$active" ] && mark=" [active]"
    printf '%s %s%s\n' "$win" "$name" "$mark"
  done
  exit 0
fi
if [ "${1:-}" = "focus" ]; then
  shift
  if [ "$#" -ne 1 ]; then
    echo "usage: ob-vnc --session SESSION focus WINDOW_ID (from: ob-vnc windows)" >&2
    exit 1
  fi
  case "$1" in
    '' | *[!0-9]*)
      echo "usage: ob-vnc --session SESSION focus WINDOW_ID (from: ob-vnc windows)" >&2
      exit 1
      ;;
  esac
  local_input windowactivate --sync "$1"
  echo "focused $1 $(DISPLAY=:$display xdotool getwindowname "$1" 2>/dev/null || true)"
  exit 0
fi
if [ "${1:-}" = "capture" ]; then
  require_owner
  shift
  if [ "${1:-}" = "--content" ]; then
    # Content-only capture (#256): the CDP viewport clip frames exactly the
    # page (bookmarks bar, omnibox and other browser chrome are excluded)
    # at exact live CSS-pixel geometry. It does not sanitize the page
    # itself — withholds apply as to any capture.
    shift
    out=${1:-}
    res=${2:-1}
    if [ -z "$out" ] || [ "$#" -gt 2 ]; then
      echo "usage: ob-vnc --session SESSION capture --content FILE [1|2|3]" >&2
      exit 1
    fi
    exec bun /opt/open-bot/xshot.ts "$cdp" "$out" "$res" "$devtools"
  fi
  out=${1:-}
  res=${2:-}
  if [ -z "$out" ] || [ "$#" -gt 2 ]; then
    echo "usage: ob-vnc --session SESSION capture FILE [2|WxH — width 640..3840, height 480..2400] | capture --content FILE [1|2|3]" >&2
    exit 1
  fi
  if [ -n "$res" ]; then
    exec bun /opt/open-bot/xshot.ts "$cdp" "$out" "$res" "$devtools"
  fi
  rm -f "$state"
  if DISPLAY=:$display python3 /opt/open-bot/xcap.py "$out"; then
    exit 0
  fi
  require_owner
  exec vncdo -s "$host" capture "$out"
fi
# vncdotool only knows lowercase key aliases; 'Return' or 'Escape' crash with
# "ord() expected a character". Normalize the token after every key/keyup.
# Rotate the original argv in memory. A multiline type payload stays one
# argument and never touches a temporary file or becomes extra commands.
{
  pending=0
  for arg in "$@"; do
    shift
    if [ "$pending" = text ]; then
      pending=0
      set -- "$@" "$arg"
      continue
    fi
    if [ "$pending" = "1" ]; then
      pending=0
      case "$arg" in ''|*[[:space:]]*) echo 'invalid key token' >&2; exit 1 ;; esac
      lowered=$arg
      case "$arg" in *[A-Z]*) lowered=$(printf '%s' "$arg" | tr 'A-Z' 'a-z') ;; esac
      # xdotool-style '+' chords ("Shift+Tab") reach vncdo as '-' chords
      # (#130); a bare "+" key token stays a single char.
      case "$lowered" in
        ?*'+'?*) lowered=$(printf '%s' "$lowered" | tr '+' '-') ;;
      esac
      case "$lowered" in
        return) arg=enter ;;
        escape) arg=esc ;;
        backspace) arg=bsp ;;
        pageup) arg=pgup ;;
        pagedown) arg=pgdn ;;
        insert) arg=ins ;;
        # Browser zoom-in (#11/#58, #124): vncdotool's KEYMAP has neither
        # "plus" nor "equal" — an unmapped multi-char token falls back to
        # ord(token) and crashes. The single char "=" is the same zoom
        # chord and resolves through ord().
        plus) arg== ;;
        *-plus) arg="${lowered%-plus}-=" ;;
        # vncdotool has no named bracket keysyms ("ord() expected a
        # character", #199): the single-char form resolves through ord().
        bracketleft) arg=[ ;;
        bracketright) arg=] ;;
        braceleft) arg={ ;;
        braceright) arg=} ;;
        *) arg=$lowered ;;
      esac
    else
      case "$arg" in
        key | keyup | keydown) pending=1 ;;
        type) pending=text ;;
      esac
    fi
    set -- "$@" "$arg"
  done
  [ "$pending" = 0 ] || { echo 'missing input argument' >&2; exit 1; }
}

# Input gate (#247/#253): key, text, and pointer-delivery verbs land in the
# page; a browser window without X focus produced the false successes in
# #230/#247. `move` is positioning, not delivery, and stays ungated; `--dialog`
# bypasses the gate for deliberate native-dialog input. The gate runs before
# any dispatch, so a refusal sends nothing.
gate=0
dispatch_click=0
# Validate the entire sequence before any prefix can reach either backend.
validate_input() {
  [ "$#" -gt 0 ] || return 1
  while [ "$#" -gt 0 ]; do
    case "$1" in
      move)
        for coord in "${2:-}" "${3:-}"; do
          case "$coord" in ''|*[!0-9]*|??????*) return 1 ;; esac
        done
        shift 3 ;;
      click | mousedown | mouseup)
        case "${2:-}" in [1-9]) ;; *) return 1 ;; esac
        dispatch_click=1 gate=1
        shift 2 ;;
      key | keyup | keydown)
        case "${2:-}" in -|+) ;; ''|[+-]*|*[+-]|*[+-][+-]*) return 1 ;; esac
        gate=1
        shift 2 ;;
      type)
        [ "$#" -ge 2 ] || return 1
        gate=1
        shift 2 ;;
      *) return 1 ;;
    esac
  done
}
validate_input "$@" || { echo 'ob-vnc: invalid input sequence' >&2; exit 1; }
if [ "$gate" = 1 ]; then
  input_gate
fi

# Pure key/keyup sequences go through xdotool on the local display, not
# vncdotool (#152, verified live): vncdo splits a chord ("shift-tab")
# into separate keysym events, and x11vnc's keysym injection releases
# the conflicting modifier around Tab — the page saw Shift, then plain
# Tab, then Shift again, so Shift+Tab walked focus *forward* out of the
# page into the browser chrome and every later key landed nowhere.
# xdotool sends the chord as one key event and the modifier survives.
# Mixed sequences use the same transport but have different receipts.
only_keys=0
pending=0
seen_key=0
keys_ok=1
# The key tokens dispatched, for the receipt (#240).
key_names=""
for arg in "$@"; do
  if [ "$pending" = "1" ]; then
    pending=0
    key_names="$key_names $arg"
    continue
  fi
  case "$arg" in
    key | keyup)
      pending=1
      seen_key=1
      ;;
    *)
      keys_ok=0
      break
      ;;
  esac
done
if [ "$seen_key" = "1" ] && [ "$keys_ok" = "1" ] && [ "$pending" = "0" ]; then
  only_keys=1
fi
# A Ctrl+V chord in a pure key sequence is a native paste (#207): take the
# focused editable's length BEFORE anything is sent so the same postcondition
# `ob-vnc paste` uses can judge it afterwards. The chord matches any
# spelling once lowercased ("ctrl-v", "ctrl+V", "Ctrl-V").
# The dispatched key tokens, one per line, in order — with globbing off, so
# a pattern among them can never expand to file names.
key_tokens() {
  set -f
  for name in $key_names; do printf '%s\n' "$name"; done
  set +f
}
# A token the way xdotool spells the chord ("Control-V", "ctrl+V" and
# "Ctrl-V" are all ctrl-v), so every spelling of a chord is judged alike.
# The tokens as a JSON array for a receipt.
key_list_json() {
  list=""
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    list="$list,$(jstr "$name")"
  done <<KEYS
$(key_tokens)
KEYS
  printf '%s' "${list#,}"
}
paste_chord=0
while IFS= read -r token; do
  [ -n "$token" ] || continue
  # ctrl-shift-v is the paste-as-plain-text chord; both paste, in either
  # modifier order.
  case "$token" in
    ctrl-v | ctrl-shift-v | shift-ctrl-v | control-v | control-shift-v | shift-control-v) paste_chord=1 ;;
  esac
done <<KEYS
$(key_tokens)
KEYS
paste_before=""
# Observe a single page-directed move or Tab without recording typed data.
# A WM grab can swallow both even while document.hasFocus() is true.
probe_event=""
if [ "$dialog_mode" = 0 ]; then
  case "$#:${1:-}:${2:-}" in
    3:move:*) probe_event=pointermove ;;
    2:key:tab|2:key:Tab|2:key:shift-tab) probe_event=keydown ;;
  esac
fi
if [ -n "$probe_event" ]; then
  probe_key="__obRoute$$"
  armed=$(ob-chrome --session "$session" eval "(() => {
    const size = () => [innerWidth,innerHeight,outerWidth,outerHeight].join(',');
    const before = size(), controller = new AbortController();
    let seen = false;
    window.addEventListener('$probe_event', e => {
      if (e.isTrusted && (e.type !== 'keydown' || e.key === 'Tab')) seen = true;
    }, {capture:true, signal:controller.signal});
    const clear = () => { controller.abort(); delete window.$probe_key };
    const timer = setTimeout(clear, 10000);
    window.$probe_key = () => { clearTimeout(timer); clear(); return size() !== before ? 2 : seen ? 1 : 0 };
    return 1;
  })()" --raw 2>/dev/null) || armed=""
else
  armed=""
fi
check_route() {
  [ "$armed" = 1 ] || return 0
  sleep 0.08
  observed=$(ob-chrome --session "$session" eval "window.$probe_key?.()" --raw 2>/dev/null) || observed=""
  case "$observed" in
    1) return 0 ;;
    2) reason=viewport_changed ;;
    0) reason=no_trusted_event ;;
    *) reason=observation_lost ;;
  esac
  printf '{"dispatched":true,"delivery":"unverified","event":"%s","reason":"%s","hint":"Inspect the active window and any window-manager resize grab; cancel the grab and remeasure before further input. Do not replay automatically."}\n' "$probe_event" "$reason"
  exit 2
}
if [ "$only_keys" = "1" ] && [ "$paste_chord" = 1 ]; then
  paste_before=$(clean_length "$(focused_length)")
fi
use_x=0
if local_ready; then use_x=1; fi
if [ "$only_keys" = "1" ] && [ "$use_x" = 1 ]; then
  key_status=0
  xdotool_input "$@" || key_status=$?
  if [ "$key_status" = 0 ] && [ "$paste_chord" = 1 ]; then
    paste_receipt "$paste_before"
    exit $?
  fi
  # Key receipt (#240): the chords were dispatched to X; whether the page
  # received them is a separate fact. `activeElement` is where focus is now —
  # BODY after a key that should have moved focus means the keys landed
  # outside the page (the browser-chrome trap). A refusal from xdotool is
  # never reported as dispatched.
  key_active=$(jstr "$(active_element)")
  key_list=$(key_list_json)
  if [ "$key_status" -ne 0 ]; then
    printf '{"key":[%s],"dispatched":false,"activeElement":%s,"hint":"xdotool refused the sequence (status %s) — an unknown key name? the keys before the refused one were sent, none after it"}\n' "$key_list" "$key_active" "$key_status"
    exit 1
  fi
  check_route
  printf '{"key":[%s],"dispatched":true,"activeElement":%s}\n' "$key_list" "$key_active"
  exit 0
fi

if [ "$use_x" = 1 ]; then
  xdotool_input "$@" || exit $?
else
  vnc_input "$@" || exit $?
fi
{
  check_route
  # Click receipt (#230): where did page focus land after the click? A
  # BODY answer means the click did not focus anything — actionable
  # instead of a silent exit 0.
  if [ "$dispatch_click" = 1 ]; then
    printf '{"clicked":true,"activeElement":%s}\n' "$(jstr "$(active_element)")"
  fi
  # A pure key sequence that fell back to VNC gets the same receipt (#240),
  # and a Ctrl+V chord the same paste postcondition (#207).
  if [ "$only_keys" = "1" ]; then
    key_list=$(key_list_json)
    if [ "$paste_chord" = 1 ]; then
      paste_receipt "$paste_before"
      exit $?
    fi
    printf '{"key":[%s],"dispatched":true,"activeElement":%s,"via":"vnc"}\n' "$key_list" "$(jstr "$(active_element)")"
  fi
  exit 0
}
