#!/bin/sh
set -eu

# The registry the control plane reads back (previewRegistryPath in
# apps/control/src/preview.ts); the override is a test seam only.
REGDIR="${OB_PREVIEW_REGDIR:-/home/agent/.open-bot/preview}"
BASE="${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}"
PORT_MIN=4700
PORT_MAX=4719
SPAWN=/opt/open-bot/preview-spawn.ts
FRAME_SCRIPT="${OB_PREVIEW_FRAME_SCRIPT:-/opt/open-bot/preview-frame.js}"

usage() {
  echo "usage: ob-preview up --session SESSION DIR [--proxy http://127.0.0.1:PORT] [--spa]" >&2
  echo "       ob-preview up --session SESSION --entry FILE" >&2
  echo "       ob-preview restart --session SESSION" >&2
  echo "       ob-preview down --session SESSION" >&2
  echo "       ob-preview status --session SESSION [--json]" >&2
  echo "       ob-preview relay --session SESSION [--path /route]" >&2
  echo "       ob-preview frame --session SESSION [--path /route] [--port PORT]" >&2
  exit 2
}

valid_session() {
  printf '%s' "$1" | grep -Eq '^[A-Za-z0-9_-]{1,128}$'
}

allowed_path() {
  case "$1" in
    /home/agent/workspace | /home/agent/workspace/*) return 0 ;;
    /home/agent/plugins-create | /home/agent/plugins-create/*) return 0 ;;
    *) return 1 ;;
  esac
}

# The one upstream a preview may proxy to (#399): `http://127.0.0.1:PORT` or
# `http://localhost:PORT` and nothing else — no path, no other host, no
# https, no port without a plain number. The preview ports (4700-4719) are
# refused: a preview proxying a preview would loop or borrow another
# session's. preview-server.ts (`parsePreviewProxy`) holds the same rule.
valid_proxy() {
  case "$1" in
    http://127.0.0.1:*) proxy_port=${1#http://127.0.0.1:} ;;
    http://localhost:*) proxy_port=${1#http://localhost:} ;;
    *) return 1 ;;
  esac
  case "$proxy_port" in
    '' | 0* | *[!0-9]* | ??????*) return 1 ;;
  esac
  [ "$proxy_port" -le 65535 ] || return 1
  if [ "$proxy_port" -ge "$PORT_MIN" ] && [ "$proxy_port" -le "$PORT_MAX" ]; then
    return 1
  fi
  return 0
}

# The port and host of a proxy URL already validated.
proxy_host() {
  case "$1" in
    http://localhost:*) printf 'localhost' ;;
    *) printf '127.0.0.1' ;;
  esac
}

# One bounded GET on the loopback route the preview serves: what this
# desktop gets straight from the server, never what the dashboard's relay
# answers (that is `relay`). Prints "<status> <ms>" for any HTTP answer
# (3xx included, never followed) and "0 <ms> <reason>" when nothing
# answered. An observation only: it never fails the caller. The route is
# $2 ("/" by default) and reaches the script through argv, never its text.
# The registered page tokens go to the preview's own port only: `bare` (the
# third word) sends none, for a dev server the preview proxies to, and the
# fourth word names its host (`localhost` as the proxy URL spells it).
# Startup can request a shorter timeout in milliseconds as the fifth.
http_probe() {
  if [ "${3:-}" = bare ]; then
    probe_page=""
    probe_owner=""
  else
    probe_page=${reg_page:-}
    probe_owner=${reg_owner:-}
  fi
  OB_LOCAL_PAGE="$probe_page" OB_LOCAL_OWNER="$probe_owner" bun -e '
    const port = process.argv[1]
    const route = process.argv[2] ?? "/"
    const host = process.argv[3] || "127.0.0.1"
    const started = performance.now()
    const ms = () => Math.round(performance.now() - started)
    try {
      const res = await fetch(`http://${host}:${port}${route}`, {
        headers:process.env.OB_LOCAL_PAGE ? {"x-open-bot-page-token":process.env.OB_LOCAL_PAGE,"x-open-bot-owner-token":process.env.OB_LOCAL_OWNER??""}:undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(Number(process.argv[4])),
      })
      await res.body?.cancel().catch(() => {})
      console.log(`${res.status} ${ms()}`)
    } catch (error) {
      const code = String(error?.code ?? "")
      const name = String(error?.name ?? "")
      if (name === "TimeoutError" || code === "ETIMEDOUT")
        console.log(`0 ${ms()} timeout`)
      else if (code === "ECONNREFUSED")
        console.log(`0 ${ms()} connection_refused`)
      else if (code === "ECONNRESET" || code === "ECONNPIPE" || name === "ConnectionClosed")
        console.log(`0 ${ms()} connection_reset`)
      else console.log(`0 ${ms()} unreachable`)
    }
  ' "$1" "${2:-/}" "${4:-}" "${5:-2000}" 2>/dev/null || printf '0 0 unavailable\n'
}

json_int() {
  case "$1" in
    '' | *[!0-9]*) printf 'null' ;;
    *) printf '%s' "$1" ;;
  esac
}

# Fills the st_* variables with the LOCAL view of one session's preview:
# the registered process, and one HTTP probe of the port it registered.
read_status() {
  st_up=false
  st_port=""
  st_pid=""
  st_root=""
  st_entry=""
  st_http_status=""
  st_http_ms=0
  st_http_error=""
  st_port_probed=""
  st_path=""
  st_proxy=""
  st_spa=""
  st_proxy_status=""
  st_proxy_ms=0
  st_proxy_error=""

# The probe as one word for the plain `status` line.
http_note() {
  if [ -z "$st_port_probed" ]; then
    http_text=""
  elif [ "$st_http_status" = "0" ]; then
    http_text="http=unreachable($st_http_error)"
  else
    http_text="http=$st_http_status"
  fi
}
  if [ -f "$reg" ]; then
    read_reg "$reg"
    st_port=$reg_port
    st_pid=$reg_pid
    st_root=$reg_root
    st_entry=$reg_entry
    st_proxy=$reg_proxy
    st_spa=$reg_spa
    if alive "$reg_pid"; then st_up=true; fi
  else
    reg_port=""
    reg_root=""
    reg_pid=""
    reg_kind=""
    reg_entry=""
    reg_proxy=""
    reg_spa=""
  fi
  # The probe runs whenever a port is registered, even for a dead pid: a
  # port that still answers belongs to someone else now.
  if [ -n "$st_port" ]; then
    st_port_probed=$st_port
    probe=$(http_probe "$st_port")
    st_http_status=$(printf '%s\n' "$probe" | awk '{print $1}')
    st_http_ms=$(printf '%s\n' "$probe" | awk '{print $2}')
    st_http_error=$(printf '%s\n' "$probe" | awk '{print $3}')
    case "$st_http_ms" in
      '' | *[!0-9]*) st_http_ms=0 ;;
    esac
  fi
  # The dev server a proxied preview fronts is probed beside the preview's
  # own port, without the page tokens: a preview that answers 502 for a dev
  # server nobody started reads differently from one whose server is down.
  if [ -n "$st_proxy" ]; then
    probe=$(http_probe "${st_proxy##*:}" / bare "$(proxy_host "$st_proxy")")
    st_proxy_status=$(printf '%s\n' "$probe" | awk '{print $1}')
    st_proxy_ms=$(printf '%s\n' "$probe" | awk '{print $2}')
    st_proxy_error=$(printf '%s\n' "$probe" | awk '{print $3}')
    case "$st_proxy_ms" in
      '' | *[!0-9]*) st_proxy_ms=0 ;;
    esac
  fi
}

# The proxied dev server's probe as one word for the plain `status` line.
proxy_note() {
  proxy_text=""
  [ -n "$st_proxy" ] || return 0
  if [ "$st_proxy_status" = "0" ]; then
    proxy_text="proxy=$st_proxy upstream=unreachable($st_proxy_error)"
  else
    proxy_text="proxy=$st_proxy upstream=$st_proxy_status"
  fi
  if [ "$st_spa" = 1 ]; then proxy_text="$proxy_text spa"; fi
}

# The local view as one JSON object, shared by `status --json` and `relay`.
status_json() {
  if [ -z "$st_port_probed" ]; then
    http=null
  elif [ "$st_http_status" = "0" ]; then
    http=$(jq -c -n --argjson ms "$st_http_ms" --arg error "$st_http_error" \
      '{status:null, ms:$ms, error:$error}')
  else
    http=$(jq -c -n --argjson status "$st_http_status" --argjson ms "$st_http_ms" \
      '{status:$status, ms:$ms}')
  fi
  if [ -z "$st_proxy" ]; then
    proxy_json=null
  elif [ "$st_proxy_status" = "0" ]; then
    proxy_json=$(jq -c -n --arg url "$st_proxy" --argjson spa "$([ "$st_spa" = 1 ] && echo true || echo false)" \
      --argjson ms "$st_proxy_ms" --arg error "$st_proxy_error" \
      '{url:$url, spa:$spa, upstream:{status:null, ms:$ms, error:$error}}')
  else
    proxy_json=$(jq -c -n --arg url "$st_proxy" --argjson spa "$([ "$st_spa" = 1 ] && echo true || echo false)" \
      --argjson status "$st_proxy_status" --argjson ms "$st_proxy_ms" \
      '{url:$url, spa:$spa, upstream:{status:$status, ms:$ms}}')
  fi
  jq -c -n --argjson up "$st_up" \
    --argjson port "$(json_int "$st_port")" \
    --argjson pid "$(json_int "$st_pid")" \
    --arg root "$st_root" --arg kind "$reg_kind" --arg entry "$st_entry" \
    --argjson http "$http" --arg path "$st_path" --argjson proxy "$proxy_json" \
    '{up:$up, port:$port, pid:$pid, root:(if $root == "" then null else $root end),
      entry:(if $kind == "entry" and $entry != "" then $entry else null end),
      http:$http}
      + (if $path != "" then {path:$path} else {} end)
      + (if $proxy != null then {proxy:$proxy} else {} end)'
}

# One bounded call to the control plane. Fills call_rc (curl's exit code, 0
# when it answered), call_code (HTTP status, 0 when none), call_ms, and
# call_body (the response body file). curl's own stderr is kept out of the
# output: a transport failure is reported by the typed envelope below.
control_call() {
  call_method=$1
  call_path=$2
  call_body_file=${3:-}
  call_max=$4
  call_auth=${5:-1}
  call_rc=0
  call_code=0
  call_ms=0
  call_body="$relay_tmp/body"
  : >"$call_body"
  : >"$relay_tmp/headers"
  set -- --silent --show-error --connect-timeout 5 --max-time "$call_max" \
    --request "$call_method" --header "content-type: application/json" \
    --output "$call_body" --dump-header "$relay_tmp/headers" \
    --write-out '%{http_code} %{time_total}'
  if [ "$call_auth" = 1 ]; then
    set -- "$@" --header "Authorization: Bearer $TOKEN"
  fi
  if [ -n "$call_body_file" ]; then
    set -- "$@" --data-binary "@$call_body_file"
  fi
  call_meta=$(curl "$@" "$BASE$call_path" 2>"$relay_tmp/err") || call_rc=$?
  if [ "$call_rc" -eq 0 ]; then
    call_code=${call_meta% *}
    case "$call_code" in
      [1-5][0-9][0-9]) ;;
      *) call_code=0 ;;
    esac
    call_ms=$(printf '%s\n' "${call_meta#* }" | awk '{printf "%d", $1 * 1000}')
    case "$call_ms" in
      '' | *[!0-9]*) call_ms=0 ;;
    esac
  fi
}

# A lost transport answer is not a verdict: stdout stays a typed JSON
# envelope and the exit code is 3 (waitable), never a raw curl line.
transport_error() {
  retryable=false
  case "$2" in 6 | 7 | 18 | 28 | 52 | 55 | 56) retryable=true ;; esac
  jq -c -n --arg step "$1" --argjson rc "$2" --argjson retryable "$retryable" \
    --argjson local "$local_json" \
    '{code:"transport_unavailable", step:$step, curlExit:$rc, retryable:$retryable,
      error:("the control plane did not answer the " + $step + " request (curl " + ($rc|tostring) + ") — relay result NOT confirmed; rerun ob-preview relay"),
      local:$local}'
  if [ "$retryable" = true ]; then exit 3; fi
  exit 1
}

# Reads the first 64 KB of a response body as JSON and prints one field:
# `.code // empty` style lookups that answer empty for any non-JSON body
# (an edge error page), so such a body never becomes a raw line.
body_field() {
  head -c 65536 "$1" 2>/dev/null | jq -r "$2" 2>/dev/null || printf ''
}

# The human-facing detail of an error body: a JSON body's `error` field,
# else a bare text line. HTML (an edge error page) and anything unreadable
# answer empty, so no page markup ever reaches the receipt.
body_detail() {
  if head -c 65536 "$1" 2>/dev/null | jq -e 'type == "object"' >/dev/null 2>&1; then
    body_field "$1" '.error // empty'
    return
  fi
  detail=$(head -c 201 "$1" 2>/dev/null | tr '\n\r\t' '   ' | sed 's/^ *//;s/ *$//')
  case "$detail" in
    '' | '<'* | *'<!DOCTYPE'*) detail="" ;;
  esac
  if [ "${#detail}" -gt 200 ]; then detail=""; fi
  printf '%s' "$detail"
}

# A stable machine name for what the relay answered: the control plane's
# structured `code` when it sent one, else its plain-text verdict, else the
# HTTP status.
relay_error_name() {
  name=$(body_field "$2" '.code // empty')
  if [ -z "$name" ]; then
    name=$(body_field "$2" '
      if .error == "preview expired" then "preview_expired"
      elif .error == "preview is not running" then "preview_not_running"
      elif .error == "unauthorized" then "unauthorized"
      else empty end')
  fi
  if [ -z "$name" ]; then
    text=$(body_detail "$2")
    case "$text" in
      "preview expired") name=preview_expired ;;
      "preview is not running") name=preview_not_running ;;
      not_found | "not found") name=not_found ;;
      *) name="" ;;
    esac
  fi
  if [ -z "$name" ]; then
    if [ "$1" = "0" ]; then name="no_answer"; else name="http_$1"; fi
  fi
  printf '%s' "$name"
}

port_free() {
  bun -e '
    const port = Number(process.argv[1])
    try {
      const server = Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } })
      server.stop(true)
      process.exit(0)
    } catch {
      process.exit(1)
    }
  ' "$1"
}

# A pid is a number above 1 and nothing else: `kill 0` signals the caller's
# own process group, and an empty or textual value is no pid at all. A
# corpse awaiting its reap is not alive either — `kill -0` still finds it,
# and its environment is already empty.
alive() {
  case "${1:-}" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$1" -gt 1 ] 2>/dev/null && kill -0 "$1" 2>/dev/null || return 1
  state=$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | awk '{print $1}')
  [ -n "$state" ] && [ "$state" != "Z" ] && [ "$state" != "X" ]
}

# Whether a pid leads a process group of its own. The spawn starts a
# preview server detached, so its group holds the server and nothing but
# what the server started; a pid that leads no group (a job of somebody
# else's shell) is never taken with its neighbours.
leads_own_group() {
  [ -n "${1:-}" ] &&
    [ "$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | awk '{print $3}')" = "$1" ]
}

# One signal to the server and, when it leads its own group, to every
# process it started — a dev tool's children outlive their parent
# otherwise. `kill -s SIG -- -PID` is the one spelling dash accepts for a
# process group.
signal_tree() {
  if leads_own_group "$1"; then
    kill -s "$2" -- "-$1" 2>/dev/null
  else
    kill -s "$2" "$1" 2>/dev/null
  fi
}

stop_pid() {
  pid=$1
  alive "$pid" || return 0
  signal_tree "$pid" TERM || true
  i=0
  while [ "$i" -lt 20 ] && alive "$pid"; do
    i=$((i + 1))
    sleep 0.1
  done
  if alive "$pid"; then
    signal_tree "$pid" KILL || true
  fi
}

# Whether a pid is really one of this script's preview servers — and, when
# a session is given, that session's. `up` registers the server process the
# spawn starts (its command line is the dev tool's own: `bun --hot …`), so
# the mark is in its environment: `OB_PREVIEW_SESSION`, set at launch the
# way the screens set `OB_SCREEN_SESSION`. A process without the mark is
# not ours, whatever its command line says: no command line is ours alone,
# and after a desktop restart pids start over — a registered number can be
# anyone's process by then, and it is never signalled. (A server from
# before the mark existed outlives no desktop restart, so none meets this
# test.)
is_preview_pid() {
  pid=${1:-}
  session=${2:-}
  alive "$pid" || return 1
  # stderr first: a redirection that fails must not print either.
  mark=$(tr '\0' '\n' 2>/dev/null <"/proc/$pid/environ" |
    grep '^OB_PREVIEW_SESSION=' | head -n 1)
  [ -n "$mark" ] || return 1
  [ -z "$session" ] || [ "$mark" = "OB_PREVIEW_SESSION=$session" ]
}

# Every pid carrying the session's mark, with one read of /proc: the
# server `up` started and whatever it started (a child inherits its
# environment). The mark is written into a process's environment at its
# launch and cannot be put on one later, so a hit is that process — never
# a number a desktop restart handed to somebody else.
marked_pids() {
  grep -a -z -l -x "OB_PREVIEW_SESSION=$1" /proc/[0-9]*/environ 2>/dev/null |
    sed 's|^/proc/||; s|/environ$||' || true
}

# Stops and forgets one registration. The session is the registry file's
# own name — wherever this is called from (`down`, `restart`, an `up` that
# replaces a server, the eviction of the oldest), it is never a second
# argument to get wrong. What the server started is taken with it, even
# once the server itself is gone — so the stop is the sweep below, and the
# registered pid is only read, to say when it is somebody else's.
forget_registration() {
  read_reg "$1"
  owner=$(basename "$1")
  if alive "$reg_pid" && ! is_preview_pid "$reg_pid" "$owner"; then
    # Said, not hidden: the row is gone, so `status` will not list that
    # process again, and its port stays taken for as long as it runs.
    echo "ob-preview: registered pid $reg_pid is alive but carries no mark of $owner — left running" >&2
  fi
  for pid in $(marked_pids "$owner"); do stop_pid "$pid"; done
  deregister_process "$owner"
  rm -f "$1"
}

# The registry is a plain file in the home volume. Its port is only
# trusted as a port: a value that is not a number inside the range the
# control plane proxies (4700-4719) reads as no port — never probed, never
# reused as the preferred port of a next `up`, and never a way to put text
# in front of a probe. The rest of the row (its pid above all) still reads
# back, so a stale or damaged registration is still stopped.
read_reg() {
  file=$1
  reg_port=$(sed -n '1p' "$file" 2>/dev/null || true)
  reg_root=$(sed -n '2p' "$file" 2>/dev/null || true)
  reg_pid=$(sed -n '3p' "$file" 2>/dev/null || true)
  reg_kind=$(sed -n '4p' "$file" 2>/dev/null || true)
  reg_entry=$(sed -n '5p' "$file" 2>/dev/null || true)
  reg_page=$(sed -n '6p' "$file" 2>/dev/null || true)
  reg_owner=$(sed -n '7p' "$file" 2>/dev/null || true)
  reg_proxy=$(sed -n '8p' "$file" 2>/dev/null || true)
  reg_spa=$(sed -n '9p' "$file" 2>/dev/null || true)
  # The proxy target is trusted the way the port is: only as the one shape
  # `up` accepts. Anything else in the row reads as no proxy, and the
  # probe and the restart never see it.
  reg_bad_proxy=""
  if [ -n "$reg_proxy" ] && ! valid_proxy "$reg_proxy"; then
    reg_bad_proxy=1
    reg_proxy=""
  fi
  [ "$reg_spa" = 1 ] || reg_spa=""
  # One to five digits — no digit string can overflow the shell's integers
  # — and inside the range; a pid is a number above 1.
  case "$reg_port" in
    '' | *[!0-9]* | ??????*) reg_port="" ;;
  esac
  if [ -n "$reg_port" ] && { [ "$reg_port" -lt "$PORT_MIN" ] || [ "$reg_port" -gt "$PORT_MAX" ]; }; then
    reg_port=""
  fi
  case "$reg_pid" in
    '' | *[!0-9]* | ??????????*) reg_pid="" ;;
  esac
  if [ -n "$reg_pid" ]; then
    [ "$reg_pid" -gt 1 ] 2>/dev/null || reg_pid=""
  fi
}

write_reg() {
  tmp="$1.tmp"
  (umask 077; printf '%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n' "$2" "$3" "$4" "$5" "${6:-}" "${page_token:-}" "${owner_token:-}" "${proxy:-}" "${spa:-}" >"$tmp")
  mv "$tmp" "$1"
}

# Preview servers also register in the shared ob-process registry (#13) so
# `ob-process list` and the dashboard Processes view show every persistent
# server, not only ob-process-started ones. Best-effort: registration must
# never fail a preview start. One preview per session -> a deterministic
# p-<8 hex> id derived from the session id.
PROC_REG="${HOME:-/home/agent}/.open-bot/processes"
process_row_id() {
  printf 'p-%s' "$(printf '%s' "preview:$1" | sha256sum 2>/dev/null | cut -c1-8)"
}
register_process() {
  # $1 session, $2 pid, $3 cmd label, $4 cwd, $5 log
  proc_id=$(process_row_id "$1") || return 0
  [ -n "$proc_id" ] && [ "$proc_id" != "p-" ] || return 0
  proc_stats=$(sed -e 's/.*) //' "/proc/$2/stat" 2>/dev/null | awk '{print $3, $20}') || proc_stats=""
  proc_pgrp=$(printf '%s\n' "$proc_stats" | awk '{print $1}')
  proc_ticks=$(printf '%s\n' "$proc_stats" | awk '{print $2}')
  case "$proc_pgrp" in '' | *[!0-9]*) proc_pgrp=$2 ;; esac
  case "$proc_ticks" in '' | *[!0-9]*) proc_ticks=0 ;; esac
  mkdir -p "$PROC_REG/logs" 2>/dev/null || return 0
  REG="$PROC_REG" OB_ID="$proc_id" OB_NAME="preview" OB_SESSION="$1" \
    OB_PID="$2" OB_PGRP="$proc_pgrp" OB_STARTTICKS="$proc_ticks" OB_CMD="$3" \
    OB_LOG="$5" OB_CWD="$4" python3 - <<'PYEOF' 2>/dev/null || true
import json, os, time
row = {
    "id": os.environ["OB_ID"],
    "name": os.environ["OB_NAME"],
    "session": os.environ["OB_SESSION"],
    "pid": int(os.environ["OB_PID"]),
    "pgid": int(os.environ["OB_PGRP"]),
    "startTime": int(os.environ["OB_STARTTICKS"]),
    "cmd": os.environ["OB_CMD"][:256],
    "startedAt": int(time.time() * 1000),
    "cwd": os.environ["OB_CWD"],
    "log": os.environ["OB_LOG"],
}
reg = os.environ["REG"]
tmp = os.path.join(reg, f".{row['id']}.tmp")
with open(tmp, "w") as fh:
    json.dump(row, fh)
os.replace(tmp, os.path.join(reg, f"{row['id']}.json"))
PYEOF
}
deregister_process() {
  proc_id=$(process_row_id "$1") || return 0
  [ -n "$proc_id" ] && [ "$proc_id" != "p-" ] || return 0
  rm -f "$PROC_REG/$proc_id.json" 2>/dev/null || true
}

restore_options() {
  # Never turn a damaged proxy registration into a static file server
  # for the whole checkout.
  if [ -n "$reg_bad_proxy" ]; then
    echo "ob-preview: invalid saved proxy — run ob-preview down --session $session and register it again" >&2
    exit 1
  fi
  proxy=$reg_proxy
  spa=$reg_spa
}

# A plain GET on the reload socket answers 426 here without asking the
# upstream to render a page. Entry servers still answer on their own /.
preview_ready() {
  if [ -n "$proxy" ]; then
    [ "$(http_probe "$1" /__ob/reload bare "" "$2" | awk '{print $1}')" = 426 ]
  else
    [ "$(http_probe "$1" / "${3:-}" "" "$2" | awk '{print $1}')" != 0 ]
  fi
}

wait_ready() {
  port=$1
  pid=$2
  i=0
  while [ "$i" -lt 40 ]; do
    if preview_ready "$port" 400 bare; then
      return 0
    fi
    if ! alive "$pid"; then
      return 1
    fi
    i=$((i + 1))
    sleep 0.25
  done
  return 1
}

pick_port() {
  prefer=${1:-}
  if [ -n "$prefer" ] && port_free "$prefer"; then
    echo "$prefer"
    return 0
  fi
  p=$PORT_MIN
  while [ "$p" -le "$PORT_MAX" ]; do
    if port_free "$p"; then
      echo "$p"
      return 0
    fi
    p=$((p + 1))
  done
  return 1
}

evict_oldest() {
  oldest=""
  oldest_mtime=999999999999
  for f in "$REGDIR"/*; do
    [ -f "$f" ] || continue
    name=$(basename "$f")
    case "$name" in
      *.log | *.tmp | "$session") continue ;;
    esac
    mtime=$(stat -c %Y "$f" 2>/dev/null || echo 0)
    if [ "$mtime" -lt "$oldest_mtime" ]; then
      oldest_mtime=$mtime
      oldest=$f
    fi
  done
  [ -n "$oldest" ] || return 1
  forget_registration "$oldest"
  printf '%s' "$reg_port"
}

cmd=${1:-}
[ -n "$cmd" ] || usage
shift

session=""
entry=""
dir=""
path=""
frame_port=""
proxy=""
spa=""
json=0
while [ $# -gt 0 ]; do
  case "$1" in
    --session | --entry | --path | --port | --proxy)
      # A value is the next word: present, not empty, not another flag —
      # `--session --json` names no session.
      [ "$#" -ge 2 ] && [ -n "$2" ] &&
        case "$2" in -*) false ;; *) true ;; esac || usage
      case "$1" in
        --session) session=$2 ;;
        --entry) entry=$2 ;;
        --path) path=$2 ;;
        --port) frame_port=$2 ;;
        --proxy) proxy=$2 ;;
      esac
      shift 2
      ;;
    --spa)
      spa=1
      shift
      ;;
    --json)
      json=1
      shift
      ;;
    --)
      shift
      ;;
    -*)
      usage
      ;;
    *)
      dir=$1
      shift
      ;;
  esac
done

valid_session "$session" || usage
# --json is a status spelling; relay always answers JSON.
[ "$json" = 0 ] || case "$cmd" in status | relay) ;; *) usage ;; esac
# --port is only for the framed simulator.
[ -z "$frame_port" ] || [ "$cmd" = frame ] || usage
# --proxy and --spa belong to `up` (restart replays them from the registry).
[ -z "$proxy$spa" ] || [ "$cmd" = up ] || usage
if [ -n "$proxy" ] && ! valid_proxy "$proxy"; then
  echo "ob-preview: --proxy takes http://127.0.0.1:PORT or http://localhost:PORT (no path, no other host, no https, not a preview port 4700-4719)" >&2
  exit 2
fi
reg="$REGDIR/$session"
log="$REGDIR/$session.log"
mkdir -p "$REGDIR"

case "$cmd" in
  down)
    if [ -f "$reg" ]; then
      forget_registration "$reg"
    else
      deregister_process "$session"
    fi
    echo "preview down"
    exit 0
    ;;
  restart)
    # Reload rebuilt code in place (#42): --hot can retain stale generated
    # imports, and plain `up` on a live preview is a no-op. Restart re-runs
    # the stored root/entry through the normal up path below.
    [ -z "$entry" ] && [ -z "$dir" ] || usage
    [ -f "$reg" ] || { echo "no preview to restart for $session" >&2; exit 1; }
    read_reg "$reg"
    if [ "$reg_kind" = "entry" ] && [ -n "$reg_entry" ]; then
      entry=$reg_entry
    else
      dir=$reg_root
    fi
    # The port it had is the port it keeps: the dashboard remembers a
    # registration's port a moment, and a page left open keeps asking.
    prefer=$reg_port
    restore_options
    forget_registration "$reg"
    ;;
  status)
    # LOCAL health only (#182): the registered process plus one HTTP probe
    # of its port on this desktop. It says nothing about the dashboard's
    # relay — `ob-preview relay` answers that.
    [ -z "$entry" ] && [ -z "$dir" ] || usage
    read_status
    if [ "$json" = 1 ]; then
      jq -c -n --argjson local "$(status_json)" '{scope:"local"} + $local'
      exit 0
    fi
    if [ "$st_up" != true ]; then
      echo "down"
      exit 0
    fi
    http_note
    proxy_note
    # Name the served entry, not just the folder (#249): a directory can
    # hold several entries and `up` may have kept an older one alive.
    echo "up $st_port $st_root$([ -n "$st_entry" ] && printf ' entry=%s' "$st_entry") $http_text$([ -n "$proxy_text" ] && printf ' %s' "$proxy_text") (local)"
    exit 0
    ;;
  relay)
    # The user-facing truth (#182): mint a fresh frame through the control
    # plane with the desktop token, then fetch that frame once the way the
    # dashboard's embed does. `local` is this desktop's server; `relay` is
    # what the embed gets back from the control plane. The relay is
    # verified when both sides answer the same status for the same path,
    # whatever that status is — a 404 is the server's own answer, not the
    # relay's. Always one JSON line: exit 0 when verified, 1 for a definite
    # failure, 3 when the control plane did not answer (waitable).
    [ -z "$entry" ] && [ -z "$dir" ] || usage
    relay_path=${path#/}
    # A route, not a URL: no traversal segment, no query or fragment, no
    # backslash, nothing but printable ASCII without spaces (curl refuses
    # the rest, in its own words).
    case "/$relay_path/" in
      */../*) usage ;;
    esac
    case "$relay_path" in
      *'?'* | *'#'* | *'\'* | *[![:graph:]]*) usage ;;
    esac
    read_status
    if [ -n "$relay_path" ] && [ -n "$st_port_probed" ]; then
      # Like for like: the local view answers the same route.
      probe=$(http_probe "$st_port" "/$relay_path")
      st_http_status=$(printf '%s\n' "$probe" | awk '{print $1}')
      st_http_ms=$(printf '%s\n' "$probe" | awk '{print $2}')
      st_http_error=$(printf '%s\n' "$probe" | awk '{print $3}')
      case "$st_http_ms" in
        '' | *[!0-9]*) st_http_ms=0 ;;
      esac
      st_path="/$relay_path"
    fi
    local_json=$(status_json)
    if [ -z "${OPEN_BOT_LLM_TOKEN:-}" ]; then
      jq -c -n --argjson local "$local_json" \
        '{code:"token_missing", retryable:false, error:"OPEN_BOT_LLM_TOKEN is not set: ob-preview relay needs the desktop token", local:$local}'
      exit 1
    fi
    TOKEN=$OPEN_BOT_LLM_TOKEN
    relay_tmp=$(mktemp -d "$REGDIR/.relay.XXXXXX")
    trap 'rm -rf "$relay_tmp"' EXIT
    printf '{"sessionId":"%s"}\n' "$session" >"$relay_tmp/request"
    control_call POST /api/preview/frame "$relay_tmp/request" 45
    if [ "$call_rc" -ne 0 ]; then transport_error mint "$call_rc"; fi
    if [ "$call_code" != 200 ]; then
      error_name=$(relay_error_name "$call_code" "$call_body")
      # The agent's mint route is as old as the relay itself: a control
      # plane that answers 401 — or a 404 that is not the plain "not
      # running" refusal — does not have it, and is older than this image.
      case "$call_code" in
        401) error_name=control_plane_older ;;
        404)
          if [ -z "$(body_field "$call_body" '.error // empty')" ]; then
            error_name=control_plane_older
          fi
          ;;
      esac
      relay=$(jq -c -n --argjson status "$call_code" --argjson ms "$call_ms" \
        --arg error "$error_name" --arg code "$(body_field "$call_body" '.code // empty')" \
        --arg detail "$(body_detail "$call_body")" \
        '{status:$status, ms:$ms, error:$error}
          + (if $code != "" then {code:$code} else {} end)
          + (if $detail != "" then {detail:$detail} else {} end)')
      jq -c -n --argjson ok false --arg session "$session" \
        --argjson local "$local_json" --argjson relay "$relay" \
        --argjson expires null \
        '{ok:$ok, session:$session, local:$local, relay:$relay, frame:{expiresAt:$expires}}'
      case "$error_name" in
        preview_not_running)
          echo "ob-preview: no preview is registered for this session — start one with ob-preview up, then send the embed line again" >&2 ;;
        control_plane_older)
          echo "ob-preview: the control plane has no agent mint route — it is older than this image. Deploy the control plane first (bun run update), then the desktops (bun run images && bun run update); the relay stays unverified until then" >&2 ;;
        *)
          echo "ob-preview: the control plane refused to mint a preview frame — relay NOT verified" >&2 ;;
      esac
      exit 1
    fi
    frame_url=$(body_field "$call_body" '.frameUrl // empty')
    case "$frame_url" in
      /api/preview/frame/*) ;;
      *)
        jq -c -n --argjson local "$local_json" \
          '{code:"bad_mint_receipt", retryable:true, error:"the control plane answered no frame URL — relay NOT verified; rerun ob-preview relay", local:$local}'
        exit 1
        ;;
    esac
    expires=$(body_field "$call_body" '.expiresAt // null')
    case "$expires" in
      '' | *[!0-9]*) expires=null ;;
    esac
    # The frame URL is a capability: it is fetched, never printed.
    control_call GET "$frame_url$relay_path" "" 60 0
    if [ "$call_rc" -ne 0 ]; then transport_error frame "$call_rc"; fi
    ok=false
    reachable=false
    revived=false
    error_name=""
    # The control plane's own answer on the frame route — every structured
    # one it produces carries `x-open-bot-frame` — is never the preview's,
    # whatever its status or body: a status it produces says nothing about
    # the server, and a previewed app's JSON `code` or plain 404 says
    # nothing about the control plane. Any other pair of equal statuses
    # verifies: a 404 is the server's answer.
    case "$call_code" in
      2[0-9][0-9] | 3[0-9][0-9]) reachable=true ;;
    esac
    if ! grep -qi '^x-open-bot-frame:' "$relay_tmp/headers" 2>/dev/null; then
      if [ "$st_up" = true ] && [ -n "$st_http_status" ] && [ "$st_http_status" != 0 ]; then
        # Both sides answered: they have to agree, whatever the status is.
        if [ "$call_code" = "$st_http_status" ]; then ok=true; fi
      else
        # Nothing local to compare against (down, unreachable, no probe):
        # the relay has to answer with a success — and it is then the
        # relay's own request that relaunched the preview, which is said.
        case "$call_code" in
          2[0-9][0-9]) ok=true; revived=true ;;
        esac
      fi
    fi
    if [ "$ok" = true ]; then
      relay=$(jq -c -n --argjson status "$call_code" --argjson ms "$call_ms" \
        --argjson revived "$revived" \
        '{status:$status, ms:$ms} + (if $revived then {revived:true} else {} end)')
    else
      error_name=$(relay_error_name "$call_code" "$call_body")
      relay=$(jq -c -n --argjson status "$call_code" --argjson ms "$call_ms" \
        --arg error "$error_name" --arg code "$(body_field "$call_body" '.code // empty')" \
        --arg detail "$(body_detail "$call_body")" \
        --arg port "$(body_field "$call_body" '.port // null')" \
        --arg hop "$(body_field "$call_body" '.hop // empty')" \
        --argjson reachable "$reachable" \
        '{status:$status, ms:$ms, error:$error}
          + (if $code != "" then {code:$code} else {} end)
          + (if $detail != "" then {detail:$detail} else {} end)
          + (if $port == "" or $port == "null" then {} else {port:($port | tonumber)} end)
          + (if $hop != "" then {hop:$hop} else {} end)
          + (if $reachable then {reachable:true} else {} end)')
    fi
    jq -c -n --argjson ok "$ok" --arg session "$session" \
      --argjson local "$local_json" --argjson relay "$relay" --argjson expires "$expires" \
      '{ok:$ok, session:$session, local:$local, relay:$relay, frame:{expiresAt:$expires}}'
    if [ "$ok" = true ]; then
      if [ "$revived" = true ]; then
        echo "ob-preview: the preview was not answering here — the relay's own request relaunched it (local.http was down at probe time)" >&2
      fi
      exit 0
    fi
    case "$error_name" in
      preview_expired)
        echo "ob-preview: the dashboard's embed token is gone (control-plane restart, or ~10 idle minutes) — send the ![preview](open-bot://preview) line again so the chat re-mints it" >&2 ;;
      preview_not_running)
        echo "ob-preview: the control plane finds no preview for this session — run ob-preview up --session $session DIR (or --entry FILE), then send the embed line again" >&2 ;;
      preview_wake_failed)
        echo "ob-preview: the desktop could not be woken for the relay — retry once with ob-preview relay; a definite refusal (capacity, images) needs the user" >&2 ;;
      preview_desktop_asleep)
        echo "ob-preview: the control plane reports this desktop asleep although the command runs in it — a control-plane/desktop mismatch, not a preview problem. Rerun ob-preview relay once, then check the control plane" >&2 ;;
      preview_upstream_unreachable)
        echo "ob-preview: the control plane cannot reach the preview server — run ob-preview restart --session $session, then ob-preview relay again" >&2 ;;
      *)
        if [ "$reachable" = true ] && [ -n "$st_http_status" ] && [ "$st_http_status" != 0 ]; then
          echo "ob-preview: the relay answered $call_code where this desktop answers $st_http_status$st_path — the two paths diverge; check the control plane, then ob-preview relay again" >&2
        else
          echo "ob-preview: the relay answered $call_code — local health and relay answer differ; check the control plane, then ob-preview relay again" >&2
        fi
        ;;
    esac
    if [ "$st_up" != true ]; then
      echo "ob-preview: the local preview server is not running either (local.up=false) — ob-preview up --session $session DIR (or --entry FILE) first" >&2
    fi
    # Only the "still waking" answer is waitable; every other verdict is final.
    if [ "$error_name" = preview_waking ]; then
      echo "ob-preview: the control plane is still waking a desktop — rerun ob-preview relay in ~10 s" >&2
      exit 3
    fi
    exit 1
    ;;
  frame)
    [ -z "$entry" ] && [ -z "$dir" ] || usage
    if [ -n "$frame_port" ]; then
      case "$frame_port" in
        '' | *[!0-9]* | ??????*) usage ;;
      esac
      if [ "$frame_port" -ne 0 ] && { [ "$frame_port" -lt 1024 ] || [ "$frame_port" -gt 65535 ]; }; then
        usage
      fi
    else
      frame_port=0
    fi
    read_status
    if [ "$st_up" != true ] || [ -z "$st_port" ]; then
      echo "ob-preview: no preview is running for this session — run ob-preview up --session $session DIR (or --entry FILE) first" >&2
      exit 1
    fi
    if [ ! -f "$FRAME_SCRIPT" ]; then
      echo "ob-preview: framed simulator not installed ($FRAME_SCRIPT)" >&2
      exit 1
    fi
    frame_page=""
    frame_owner=""
    if [ "$reg_kind" = "entry" ]; then
      case "$reg_entry" in
        *..* | "") ;;
        /home/agent/plugins-create/*)
          if [ "$(dirname "$reg_entry")" = "$reg_root" ]; then
            frame_page="${reg_page:-}"
            frame_owner="${reg_owner:-}"
          fi
          ;;
      esac
    fi
    exec env OB_PREVIEW_PAGE_TOKEN="$frame_page" OB_PREVIEW_OWNER_TOKEN="$frame_owner" \
      bun "$FRAME_SCRIPT" \
      --upstream-port "$st_port" \
      --port "$frame_port" \
      --path "${path:-/}" \
      --session "$session" \
      --reg-file "$reg"
    ;;
  up) ;;
  *) usage ;;
esac

if [ -n "$entry" ]; then
  [ -f "$entry" ] || {
    echo "entry not found" >&2
    exit 1
  }
  entry=$(realpath "$entry")
  allowed_path "$entry" || {
    echo "entry must be under /home/agent/workspace or /home/agent/plugins-create" >&2
    exit 1
  }
  root=$(dirname "$entry")
  kind=entry
  if [ -n "$proxy$spa" ]; then
    echo "ob-preview: --proxy and --spa serve a folder — give a DIR, not --entry (an entry is its own server)" >&2
    exit 2
  fi
else
  [ -n "$dir" ] || usage
  [ -d "$dir" ] || {
    echo "directory not found" >&2
    exit 1
  }
  root=$(realpath "$dir")
  allowed_path "$root" || {
    echo "directory must be under /home/agent/workspace or /home/agent/plugins-create" >&2
    exit 1
  }
  [ -d "$root" ] || {
    echo "directory not found" >&2
    exit 1
  }
  kind=dir
  entry=""
fi

if [ -f "$reg" ]; then
  read_reg "$reg"
  # After sleep control replays only "up --session S DIR". Recover the
  # saved options for this directory if the marked process is gone (the
  # PID may already belong to someone else). Explicit flags always win.
  if [ "$kind" = dir ] && [ "$reg_kind" = dir ] && [ "$reg_root" = "$root" ] &&
    [ -z "$proxy$spa" ] && ! is_preview_pid "$reg_pid" "$session"; then
    restore_options
  fi
  # Same folder is not the same preview (#249): switching --entry inside one
  # directory must restart with the new entry, not report the old one as a
  # no-op. kind+entry both have to match the running registration — and
  # the port has to answer: a live pid is not a live preview. After a
  # desktop restart the registered number may be anyone's process, and a
  # server of ours can hang; either way the preview is not being served.
  if is_preview_pid "$reg_pid" "$session" && [ -n "$reg_port" ] && [ "$reg_root" = "$root" ] && [ "$reg_kind" = "$kind" ] && [ "$reg_entry" = "$entry" ] &&
    [ "$reg_proxy" = "$proxy" ] && [ "$reg_spa" = "$spa" ] &&
    preview_ready "$reg_port" 2000; then
    echo "![preview](open-bot://preview)"
    exit 0
  fi
  forget_registration "$reg"
  prefer=$reg_port
else
  prefer=${prefer:-}
fi

if ! port=$(pick_port "$prefer"); then
  freed=$(evict_oldest) || {
    echo "no preview port free" >&2
    exit 1
  }
  if [ -n "$freed" ] && port_free "$freed"; then
    port=$freed
  elif ! port=$(pick_port ""); then
    echo "no preview port free" >&2
    exit 1
  fi
fi

: >"$log"
page_token= owner_token=
if [ "$kind" = "entry" ]; then
  case "$entry" in
    /home/agent/plugins-create/*)
      page_token=$(bun -e 'console.log(crypto.randomUUID())')
      owner_token=$(bun -e 'console.log(crypto.randomUUID())') ;;
  esac
  pid=$(OB_PREVIEW_SESSION="$session" HOST=0.0.0.0 PORT="$port" \
    OPEN_BOT_PAGE_TOKEN="$page_token" OPEN_BOT_PAGE_OWNER_TOKEN="$owner_token" \
    bun "$SPAWN" "$log" "$entry" "$root")
else
  pid=$(OB_PREVIEW_SESSION="$session" HOST=0.0.0.0 PORT="$port" PREVIEW_DIR="$root" \
    PREVIEW_PROXY="$proxy" PREVIEW_SPA="$spa" \
    bun "$SPAWN" "$log" "" "$root")
fi

if ! wait_ready "$port" "$pid"; then
  stop_pid "$pid"
  echo "preview did not start" >&2
  tail -n 40 "$log" >&2 || true
  exit 1
fi

write_reg "$reg" "$port" "$root" "$pid" "$kind" "$entry"
register_process "$session" "$pid" "ob-preview $kind $root" "$root" "$log" || true
if [ -n "$proxy" ]; then
  # The preview starts either way — it answers 502 until the dev server
  # does — but a server nobody started is the usual reason, so it is said.
  # Only check for a listener. Leave the HTTP probes to status and relay.
  if ! bun -e '
    import { connect } from "node:net"
    const socket = connect(Number(process.argv[1]), process.argv[2])
    socket.once("connect", () => process.exit(0))
    socket.once("error", () => process.exit(1))
    setTimeout(() => process.exit(1), 2000)
  ' "${proxy##*:}" "$(proxy_host "$proxy")"; then
    echo "ob-preview: nothing answers on $proxy yet — start the dev server as its own job (ob-process start -- bun run dev); the preview proxies to it and answers 502 until then" >&2
  fi
fi
echo "![preview](open-bot://preview)"
