#!/bin/sh
set -u
session=${1:-}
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

run_dir=/run/open-bot/vnc/$session
display=""
port=""
if [ -f "$run_dir/meta" ]; then
  read -r display port <"$run_dir/meta" || true
fi
if [ -f "$run_dir/pid" ]; then
  pid=$(cat "$run_dir/pid")
  kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
fi
if [ -n "$display" ]; then
  pkill -f "x11vnc -display :$display " 2>/dev/null || true
fi
token_file=/run/open-bot/tokens
if [ -f "$token_file" ]; then
  exec 9>/run/open-bot/tokens.lock
  flock 9
  grep -v "^${session}: " "$token_file" >"$token_file.tmp" || true
  mv "$token_file.tmp" "$token_file"
fi
if [ "${2:-}" = --verify ]; then
  if [ -n "$display" ]; then
    case "$display:$port" in [2-9]:590[2-9]) ;; *) exit 1 ;; esac
    python3 - "$display" "$port" <<'PYTHON' || exit 1
import pathlib, sys, time

display, port = sys.argv[1:]
def running():
    for path in pathlib.Path("/proc").glob("[0-9]*/cmdline"):
        try:
            args = path.read_bytes().split(b"\0")
        except (FileNotFoundError, ProcessLookupError):
            continue
        if b"/opt/open-bot/vnc-loop.sh" in args and display.encode() in args and port.encode() in args:
            return True
    for path in pathlib.Path("/proc/net").glob("tcp*"):
        for line in path.read_text().splitlines()[1:]:
            row = line.split()
            if row[3] == "0A" and int(row[1].split(":")[1], 16) == int(port):
                return True
    return False

for _ in range(50):
    if not running():
        break
    time.sleep(.1)
else:
    sys.exit(1)
PYTHON
  fi
  rm -rf "$run_dir"
  echo stopped
else
  rm -rf "$run_dir"
  echo ok
fi
