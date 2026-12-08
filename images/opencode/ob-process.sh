#!/bin/sh
# ob-process — start and manage background processes on this desktop.
# Every job started here is registered under ~/.open-bot/processes so the
# dashboard Processus view (and any thread) can watch it and stop it.
# Processes started any other way are not tracked; raw pids are never accepted.
set -eu

usage() {
  echo "usage: ob-process start [--name NAME] [--session SESSION] -- CMD [ARG...]" >&2
  echo "       ob-process list [--json]" >&2
  echo "       ob-process log ID [--tail N]" >&2
  echo "       ob-process wait ID [--timeout SEC]   block for a registered job's exit status (cap 1800)" >&2
  echo "       ob-process stop ID [--grace SEC]     cleanup-aware stop: TERM, bounded wait, then KILL, outcome reported" >&2
  echo "       ob-process history [--name NAME] [--limit N] [--json]   completed jobs (newest first)" >&2
  echo "       ob-process relaunch ID           re-run a job that died with a desktop restart as a new job" >&2
  echo "       ob-process kill ID" >&2
  exit 1
}

REG="${HOME:-/home/agent}/.open-bot/processes"

# Python helpers shared by the commands below (registry, boot marker, log
# sanitizer, lost-job tombstones). The commands embed their Python as
# heredocs, so the shared part is prepended through a pipe:
#   { printf '%s\n' "$PY_HELPERS"; cat <<'PY' … PY } | python3 - ARGS
# python3 reads the program from stdin; no command here reads stdin itself.
PY_HELPERS=$(cat <<'PY'
import glob, json, os, re, sys, time

REG = os.environ["REG"]
ANSI_RE = re.compile(
    r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]{0,2048}(?:\x07|\x1b\\)?)"
)
CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def sanitize(data):
    # Text fit to show: NUL and other control characters removed (tab and
    # newline kept), ANSI escapes dropped, undecodable bytes replaced.
    decoded = ANSI_RE.sub("", data.decode("utf-8", "replace"))
    nul = decoded.count("\x00")
    return CONTROL_RE.sub("", decoded), nul


def boot_marker():
    # Identity of the current desktop boot: PID 1's start time over the
    # host boot time. A container restart changes the first, a host reboot
    # the second. Unreadable is unknown, and unknown never claims a restart.
    try:
        with open("/proc/1/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        start = data[data.rfind(")") + 1 :].split()[19]
    except Exception:
        return ""
    btime = ""
    try:
        with open("/proc/stat") as fh:
            for line in fh:
                if line.startswith("btime "):
                    btime = line.split()[1]
                    break
    except Exception:
        pass
    return f"{btime}:{start}"


def lost_to_restart(row, current_boot):
    # Only a stored marker that differs from the current one proves the
    # desktop restarted under the job (#291). Rows written before the
    # marker existed, and an unreadable marker on either side, stay unknown.
    stored = row.get("bootMarker") or ""
    return bool(stored and current_boot and stored != current_boot)


def read_json(path):
    try:
        with open(path) as fh:
            value = json.load(fh)
        return value if isinstance(value, dict) else None
    except Exception:
        # Absent, unreadable, or half-written by a kill mid-write.
        return None


def write_json_atomic(path, value):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as fh:
        json.dump(value, fh)
    os.replace(tmp, path)


def read_tail(path, limit):
    # The last `limit` bytes, with a partial first line dropped like tail.
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            start = max(0, size - limit)
            fh.seek(start)
            data = fh.read()
    except OSError:
        return b""
    if start > 0:
        return data[data.find(b"\n") + 1 :] if b"\n" in data else b""
    return data


def last_phase(log_path, limit=65536):
    # Last non-empty log line, sanitized: the job's last known phase.
    text, _ = sanitize(read_tail(log_path, limit))
    for line in reversed(text.split("\n")):
        line = line.strip()
        if line:
            return line[:200]
    return ""


def marker_path_for(job_id):
    return os.path.join(REG, "finished", f"{job_id}.json")


def mark_lost(row, now_s):
    # The desktop restarted under this job: its runner died with it and
    # never recorded an exit. The row becomes a tombstone instead of being
    # pruned, and exitCode stays null — a lost job never reads as exit 0.
    job_id = row.get("id", "")
    log_path = row.get("log") or os.path.join(REG, "logs", f"{job_id}.log")
    phase = last_phase(log_path)
    try:
        finished_at = int(os.path.getmtime(log_path))
    except OSError:
        finished_at = now_s
    tombstone = {
        "id": job_id,
        "name": row.get("name", "?"),
        "exitCode": None,
        "signal": "",
        "finishedAt": finished_at,
        "estimated": True,
        "killedBy": "desktop_restart",
        "lastPhase": phase,
        "session": row.get("session", "unknown"),
        "cmd": row.get("cmd", ""),
        "cwd": row.get("cwd", ""),
        "startedAt": row.get("startedAt", 0),
        "log": log_path,
    }
    if isinstance(row.get("argv"), list):
        tombstone["argv"] = row["argv"]
    os.makedirs(os.path.join(REG, "finished"), exist_ok=True)
    write_json_atomic(marker_path_for(job_id), tombstone)
    lost = dict(row)
    lost.update(
        {
            "state": "lost",
            "finished": "desktop_restart",
            "killedBy": "desktop_restart",
            "lostAt": now_s * 1000,
            "lastPhase": phase,
        }
    )
    write_json_atomic(os.path.join(REG, f"{job_id}.json"), lost)
    return lost


def registered_alive(row, current_boot=None):
    # The registered process is still the one we started: same pid, same
    # start time (pid reuse guard) and, when given, the same desktop boot.
    try:
        with open(f"/proc/{int(row['pid'])}/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        tail = data[data.rfind(")") + 1 :].split()
        if int(tail[19]) != int(row.get("startTime")):
            return False
        if current_boot is not None and row.get("bootMarker") != current_boot:
            return False
        return True
    except Exception:
        return False
PY
)

# Screen and agent-runtime infrastructure is never a managed process.
REFUSED="opencode Xvfb x11vnc websockify ttyd vncdo screen-heal ob-tab-sweep"

refused() {
  check=$1
  for bad in $REFUSED; do
    if [ "$check" = "$bad" ]; then
      return 0
    fi
  done
  return 1
}

validate_name() {
  case "$1" in
    "" | *[!A-Za-z0-9._-]*) return 1 ;;
  esac
  [ "${#1}" -le 64 ] || return 1
}

validate_session() {
  case "$1" in
    "" | *[!A-Za-z0-9_-]*) return 1 ;;
  esac
  [ "${#1}" -le 128 ] || return 1
}

validate_id() {
  case "$1" in
    p-*[!0-9a-f]* | "") usage ;;
  esac
  [ "${#1}" -eq 10 ] || usage
}

if [ "${1:-}" = "start" ]; then
  shift
  name=""
  session=""
  relaunch_of=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --name)
        [ "$#" -ge 2 ] || usage
        name=$2
        shift 2
        ;;
      --name=*)
        name=${1#--name=}
        shift
        ;;
      --session)
        [ "$#" -ge 2 ] || usage
        session=$2
        shift 2
        ;;
      --session=*)
        session=${1#--session=}
        shift
        ;;
      --relaunch-of)
        [ "$#" -ge 2 ] || usage
        relaunch_of=$2
        shift 2
        ;;
      --relaunch-of=*)
        relaunch_of=${1#--relaunch-of=}
        shift
        ;;
      --)
        shift
        break
        ;;
      *)
        usage
        ;;
    esac
  done
  [ "$#" -ge 1 ] || usage
  # A relative path binary resolves against this cwd, which the detached
  # process inherits. Fail fast with the cwd named instead of an instant
  # background death that only shows up as "module not found" in the log.
  case "$1" in
    /*) ;;
    */*)
      if [ ! -e "$1" ]; then
        echo "not found: $1 (started from cwd $(pwd -P)) — pass an absolute path" >&2
        exit 1
      fi
      ;;
  esac
  case "$1" in
    */*) base=${1##*/} ;;
    *) base=$1 ;;
  esac
  if refused "$base"; then
    echo "refusing to track $base — screen and agent infrastructure is not a managed process" >&2
    exit 1
  fi
  if [ -z "$name" ]; then
    name=$base
  fi
  if ! validate_name "$name"; then
    echo "bad name: letters, digits, dot, dash, underscore; at most 64 chars" >&2
    exit 1
  fi
  if [ -z "$session" ]; then
    session="unknown"
  fi
  if ! validate_session "$session"; then
    echo "bad session id" >&2
    exit 1
  fi
  if [ -n "$relaunch_of" ]; then
    validate_id "$relaunch_of"
  fi

  mkdir -p "$REG/logs" "$REG/finished"
  id="p-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  log="$REG/logs/$id.log"
  if ! : >"$log" 2>/dev/null; then
    echo "cannot write $log" >&2
    exit 1
  fi

  # The detached runner records the final exit in finished/<id>.json so
  # `wait` can report a real exit status for a process this shell can no
  # longer waitpid on (#241/#267): it runs CMD, writes the marker, and
  # exits with CMD's status. setsid keeps the wrapper as its own session
  # leader, so pgid-based kill/stop still reach the whole group.
  setsid sh -c '
    marker=$1; job_id=$2; job_name=$3
    shift 3
    # Catch TERM so a group-wide stop that the child handles still lets this
    # runner observe and record the child'\''s real exit status (#245); an
    # escalating KILL is uncatchable and leaves the marker to `stop`.
    trap ":" TERM
    rc=0
    "$@" || rc=$?
    # The marker lands atomically (tmp + rename): a hard kill mid-write must
    # never leave a half-written receipt that later reads as a real one
    # (#291 — the container was killed with files cut at 0 bytes).
    tmp="$marker.tmp.$$"
    printf "{\"id\":\"%s\",\"name\":\"%s\",\"exitCode\":%s,\"signal\":\"\",\"finishedAt\":%s,\"estimated\":false}\n" \
      "$job_id" "$job_name" "$rc" "$(date +%s)" > "$tmp" 2>/dev/null && mv -f "$tmp" "$marker" 2>/dev/null || true
    exit "$rc"
  ' ob-process-runner "$REG/finished/$id.json" "$id" "$name" \
    "$@" >>"$log" 2>&1 </dev/null &
  pid=$!
  sleep 0.5
  if ! kill -0 "$pid" 2>/dev/null; then
    # Keep the log and name the id: `ob-process log ID` reads the retained
    # file by id, which is the only way back to the full failure output
    # (#76 — the old message dropped both and deleted the log).
    exit_status=unknown
    if wait "$pid" 2>/dev/null; then exit_status=0; else exit_status=$?; fi
    echo "the process id $id exited immediately (status $exit_status, cwd $(pwd -P)). Full log: $log (read it with: ob-process log $id). Last log lines:" >&2
    tail -n 5 "$log" >&2 || true
    exit 1
  fi
  # pgrp (field 5) and starttime (field 22) come from /proc; the stored
  # starttime detects pid reuse later. Strip through the last ")" (comm) the
  # same way the python side does; remaining tokens start at field 3.
  proc_stats=$(sed -e 's/.*) //' "/proc/$pid/stat" 2>/dev/null | awk '{print $3, $20}') || proc_stats=""
  pgrp=$(printf '%s\n' "$proc_stats" | awk '{print $1}')
  start_ticks=$(printf '%s\n' "$proc_stats" | awk '{print $2}')
  case "$pgrp" in '' | *[!0-9]*) pgrp=$pid ;; esac
  case "$start_ticks" in '' | *[!0-9]*) start_ticks=0 ;; esac

  REG="$REG" OB_ID="$id" OB_NAME="$name" OB_SESSION="$session" \
    OB_RELAUNCH_OF="$relaunch_of" \
    OB_PID="$pid" OB_PGRP="$pgrp" OB_STARTTICKS="$start_ticks" \
    OB_LOG="$log" OB_CWD="$(pwd -P)" python3 - "$@" <<'PY'
import json, os, sys, time

argv = sys.argv[1:]


def boot_marker():
    # Identity of the current desktop boot: PID 1's start time over the
    # host boot time. A container restart changes the first, a host reboot
    # the second. Unreadable is unknown, and unknown never claims a restart.
    try:
        with open("/proc/1/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        start = data[data.rfind(")") + 1 :].split()[19]
    except Exception:
        return ""
    btime = ""
    try:
        with open("/proc/stat") as fh:
            for line in fh:
                if line.startswith("btime "):
                    btime = line.split()[1]
                    break
    except Exception:
        pass
    return f"{btime}:{start}"


# The exact argv is what `relaunch` re-runs (#288); `cmd` is the one-line
# display form, stored whole — the old 256-character cut could turn a
# relaunch into a different command.
row = {
    "id": os.environ["OB_ID"],
    "name": os.environ["OB_NAME"],
    "session": os.environ["OB_SESSION"],
    "pid": int(os.environ["OB_PID"]),
    "pgid": int(os.environ["OB_PGRP"]),
    "startTime": int(os.environ["OB_STARTTICKS"]),
    "cmd": " ".join(argv),
    "argv": argv,
    "startedAt": int(time.time() * 1000),
    "cwd": os.environ["OB_CWD"],
    "log": os.environ["OB_LOG"],
    "bootMarker": boot_marker(),
}
relaunch_of = os.environ.get("OB_RELAUNCH_OF", "")
if relaunch_of:
    row["relaunchOf"] = relaunch_of
reg = os.environ["REG"]
tmp = os.path.join(reg, f".{row['id']}.tmp")
with open(tmp, "w") as fh:
    json.dump(row, fh)
os.replace(tmp, os.path.join(reg, f"{row['id']}.json"))
if relaunch_of:
    # Point the predecessor's marker at its successor (best-effort), so
    # `history` shows the lost job was relaunched and by which id.
    try:
        old_path = os.path.join(reg, "finished", f"{relaunch_of}.json")
        with open(old_path) as fh:
            old = json.load(fh)
        if isinstance(old, dict):
            old["relaunchedBy"] = row["id"]
            old_tmp = os.path.join(reg, "finished", f".{relaunch_of}.tmp")
            with open(old_tmp, "w") as fh:
                json.dump(old, fh)
            os.replace(old_tmp, old_path)
    except Exception:
        pass
PY
  relaunch_field=""
  if [ -n "$relaunch_of" ]; then relaunch_field=",\"relaunchOf\":\"$relaunch_of\""; fi
  printf '{"ok":true,"id":"%s","name":"%s","pid":%s,"log":"%s"%s}\n' \
    "$id" "$name" "$pid" "$log" "$relaunch_field"
  exit 0
fi

if [ "${1:-}" = "list" ]; then
  shift
  [ "$#" -le 1 ] || usage
  case "${1:-}" in
    "" | --json) ;;
    *) usage ;;
  esac
  # A lost row stays listed this long; its finished/ tombstone (exit status
  # unknown, relaunchable) outlives it like every other marker.
  { printf '%s\n' "$PY_HELPERS"; cat <<'PY'
LOST_RETENTION_S = 7 * 86400
reg = REG
as_json = os.environ.get("OB_JSON") == "--json"
clk = os.sysconf("SC_CLK_TCK")


def record_dead(row, reg):
    # Dead jobs started before exit capture have no runner marker; record a
    # best-effort one so `wait` and `history` keep answering for them. The
    # log's mtime is the closest observable exit time.
    try:
        job_id = row.get("id", "")
        if not job_id:
            return
        fin = os.path.join(reg, "finished")
        os.makedirs(fin, exist_ok=True)
        marker_path = os.path.join(fin, f"{job_id}.json")
        if os.path.exists(marker_path):
            return
        log_path = row.get("log") or os.path.join(
            reg, "logs", f"{job_id}.log"
        )
        finished_at = (
            int(os.path.getmtime(log_path))
            if os.path.exists(log_path)
            else int(time.time())
        )
        with open(marker_path, "w") as fh:
            json.dump(
                {
                    "id": job_id,
                    "name": row.get("name", "?"),
                    "exitCode": None,
                    "signal": "",
                    "finishedAt": finished_at,
                    "estimated": True,
                },
                fh,
            )
    except Exception:
        pass


def retire_dead(row, path, current_boot, now_s):
    # Dead: a job the desktop restarted under keeps a tombstone (#291).
    # Anything else drops the registry row; the captured log survives so
    # the reason a job died stays readable with `ob-process log`, and a
    # finished marker keeps `wait`/`history` answerable.
    job_id = row.get("id", "")
    if (
        read_json(marker_path_for(job_id)) is None
        and lost_to_restart(row, current_boot)
    ):
        return mark_lost(row, now_s)
    record_dead(row, reg)
    try:
        os.unlink(path)
    except OSError:
        pass
    return None


def sample(pid, want_start):
    try:
        with open(f"/proc/{pid}/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        tail = data[data.rfind(")") + 1 :].split()
        start = int(tail[19])
        if want_start is not None and start != want_start:
            return None
        cpu = (int(tail[11]) + int(tail[12])) / clk
    except (OSError, IndexError, ValueError):
        return None
    rss = None
    try:
        with open(f"/proc/{pid}/status") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    rss = int(line.split()[1]) * 1024
                    break
    except (OSError, ValueError, IndexError):
        pass
    return {"cpu": cpu, "rss": rss}


def uptime_text(seconds):
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m{seconds % 60:02d}s"
    if seconds < 86400:
        return f"{seconds // 3600}h{(seconds % 3600) // 60:02d}m"
    return f"{seconds // 86400}d{(seconds % 86400) // 3600:02d}h"


current_boot = boot_marker()
now_s = int(time.time())
live = []
lost_rows = []
for path in sorted(glob.glob(os.path.join(reg, "*.json"))):
    try:
        with open(path) as fh:
            row = json.load(fh)
        pid = int(row["pid"])
        want = int(row["startTime"])
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        continue
    if row.get("state") == "lost":
        # Already a tombstone: it stays listed (and answerable to `wait`)
        # until the retention passes; the finished/ marker outlives it.
        lost_at = int(row.get("lostAt") or 0)
        if now_s * 1000 - lost_at > LOST_RETENTION_S * 1000:
            try:
                os.unlink(path)
            except OSError:
                pass
            continue
        if read_json(marker_path_for(row.get("id", ""))) is None:
            row = mark_lost(row, now_s)
        lost_rows.append(row)
        continue
    first = sample(pid, want)
    if first is None:
        lost = retire_dead(row, path, current_boot, now_s)
        if lost is not None:
            lost_rows.append(lost)
        continue
    live.append((row, first, path))

# One shared window for the CPU delta, whatever the process count.
time.sleep(0.3)
still = []
for row, first, path in live:
    second = sample(int(row["pid"]), int(row["startTime"]))
    if second is None:
        lost = retire_dead(row, path, current_boot, now_s)
        if lost is not None:
            lost_rows.append(lost)
        continue
    still.append((row, first, second))

out = []
for row, first, second in still:
    cpu_pct = 0.0
    if second["cpu"] > first["cpu"]:
        cpu_pct = round((second["cpu"] - first["cpu"]) / 0.3 * 100, 1)
    started_at = row.get("startedAt", 0)
    out.append(
        {
            "id": row.get("id", ""),
            "state": "running",
            "name": row.get("name", "?"),
            "session": row.get("session", "unknown"),
            "pid": row.get("pid", 0),
            "cmd": row.get("cmd", ""),
            "startedAt": started_at,
            "uptimeSeconds": max(
                0, round(time.time() - (started_at or time.time() * 1000) / 1000)
            ),
            "cpuPercent": cpu_pct,
            "rssBytes": second["rss"],
            "cwd": row.get("cwd", ""),
        }
    )
lost_out = []
for row in lost_rows:
    lost_out.append(
        {
            "id": row.get("id", ""),
            "state": "lost",
            "finished": row.get("finished", "desktop_restart"),
            "killedBy": row.get("killedBy", "desktop_restart"),
            "name": row.get("name", "?"),
            "session": row.get("session", "unknown"),
            "pid": row.get("pid", 0),
            "cmd": row.get("cmd", ""),
            "startedAt": row.get("startedAt", 0),
            "uptimeSeconds": 0,
            "cpuPercent": None,
            "rssBytes": None,
            "cwd": row.get("cwd", ""),
            "lostAt": row.get("lostAt", 0),
            "lastPhase": row.get("lastPhase", ""),
        }
    )

if as_json:
    print(json.dumps(out + lost_out))
else:
    print(
        f"{'ID':<12} {'NAME':<18} {'PID':>7} {'CPU%':>6} {'MEM':>9} "
        f"{'UP':>8}  CMD"
    )
    for row in out:
        mem = (
            "-"
            if row["rssBytes"] is None
            else f"{row['rssBytes'] / 1048576:.1f} MB"
        )
        cpu = "-" if row["cpuPercent"] is None else f"{row['cpuPercent']:.1f}"
        print(
            f"{row['id']:<12} {row['name'][:18]:<18} {row['pid']:>7} "
            f"{cpu:>6} {mem:>9} {uptime_text(row['uptimeSeconds']):>8}  "
            f"{row['cmd'][:60]}"
        )
    if lost_out:
        print()
        print(
            "Lost with a desktop restart (exit status unknown — the desktop "
            "restarted under them):"
        )
        print(f"{'ID':<12} {'NAME':<18} {'LOST':>8}  LAST LOG LINE")
        for row in lost_out:
            lost = time.strftime(
                "%m-%d %H:%M", time.localtime(int(row.get("lostAt") or 0) / 1000)
            )
            print(
                f"{row['id']:<12} {str(row['name'])[:18]:<18} {lost:>8}  "
                f"{str(row.get('lastPhase') or '')[:80]}"
            )
        print("relaunch one with: ob-process relaunch ID")
PY
  } | REG="$REG" OB_JSON="${1:-}" python3 -
  exit 0
fi

if [ "${1:-}" = "log" ]; then
  shift
  id=${1:-}
  validate_id "$id"
  shift
  tail_n=50
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --tail)
        [ "$#" -ge 2 ] || usage
        tail_n=$2
        shift 2
        ;;
      --tail=*)
        tail_n=${1#--tail=}
        shift
        ;;
      *)
        usage
        ;;
    esac
  done
  case "$tail_n" in
    '' | *[!0-9]*) usage ;;
  esac
  [ "$tail_n" -ge 1 ] && [ "$tail_n" -le 500 ] || usage
  log="$REG/logs/$id.log"
  if [ ! -f "$log" ]; then
    echo "no log for $id (never started here, or the log was cleaned)" >&2
    exit 1
  fi
  # Text fit to read (#291): `tail` on a log with NUL bytes printed them raw
  # (or a "binary file matches" warning). NUL and other control characters
  # are stripped here with one warning on stderr; stdout stays the text.
  { printf '%s\n' "$PY_HELPERS"; cat <<'PY'
SCAN_BYTES = 2 * 1024 * 1024
LINE_CAP = 2000
TOTAL_CAP = 200_000

path = os.environ["OB_LOG"]
tail_n = int(os.environ["OB_TAIL"])
data = read_tail(path, SCAN_BYTES)
decoded = ANSI_RE.sub("", data.decode("utf-8", "replace"))
nul = decoded.count("\x00")
text = CONTROL_RE.sub("", decoded)
other = len(decoded) - len(text) - nul
lines = text.split("\n")
if lines and lines[-1] == "":
    lines.pop()
lines = lines[-tail_n:]

out = []
used = 0
omitted = 0
for line in reversed(lines):
    if len(line) > LINE_CAP:
        line = line[:LINE_CAP] + " …[truncated]"
    if used + len(line) + 1 > TOTAL_CAP and out:
        omitted += 1
        continue
    out.append(line)
    used += len(line) + 1
out.reverse()
sys.stdout.write("\n".join(out) + ("\n" if out else ""))
if nul or other:
    parts = []
    if nul:
        parts.append(f"{nul} NUL bytes stripped")
    if other:
        parts.append(f"{other} control characters stripped")
    print(
        "⚠ log is not pure text: "
        + ", ".join(parts)
        + f" (in the tail read of {path})",
        file=sys.stderr,
    )
if omitted:
    print(
        f"⚠ {omitted} older line(s) omitted to bound the output — read the file directly: {path}",
        file=sys.stderr,
    )
PY
  } | REG="$REG" OB_LOG="$log" OB_TAIL="$tail_n" python3 -
  exit 0
fi

if [ "${1:-}" = "kill" ]; then
  [ "$#" -eq 2 ] || usage
  id=$2
  validate_id "$id"
  { printf '%s\n' "$PY_HELPERS"; cat <<'PY'
import signal

reg = REG
job_id = os.environ["OB_ID"]
row_path = os.path.join(reg, f"{job_id}.json")


def write_marker(job_id, job_name, exit_code, sig, estimated=True, killed_by=None):
    try:
        fin = os.path.join(reg, "finished")
        os.makedirs(fin, exist_ok=True)
        marker_path = os.path.join(fin, f"{job_id}.json")
        if read_json(marker_path) is not None:
            return
        marker = {
            "id": job_id,
            "name": job_name or "?",
            "exitCode": exit_code,
            "signal": sig,
            "finishedAt": int(time.time()),
            "estimated": estimated,
        }
        if killed_by:
            marker["killedBy"] = killed_by
        with open(marker_path, "w") as fh:
            json.dump(marker, fh)
    except Exception:
        pass


def answer_lost(log_path):
    # A tombstone is not a registry row to retire: it stays listed, with
    # its null exit status, and `relaunch` is the way forward.
    marker = read_json(marker_path_for(job_id)) or {}
    print(
        json.dumps(
            {
                "ok": True,
                "id": job_id,
                "killed": False,
                "exited": True,
                "state": "lost",
                "exitCode": marker.get("exitCode"),
                "killedBy": marker.get("killedBy", "desktop_restart"),
                "log": log_path,
            }
        )
    )
    print(
        f"job {job_id} died with the last desktop restart (exit status unknown) "
        f"— relaunch it with: ob-process relaunch {job_id}",
        file=sys.stderr,
    )
    raise SystemExit(0)


row = read_json(row_path)
if row is None:
    # No registry row: either a bad id or a job that already exited (list
    # prunes dead rows but keeps their logs). Tell the two apart so the
    # caller can still read why the job died.
    log_path = os.path.join(reg, "logs", f"{job_id}.log")
    if os.path.exists(log_path):
        write_marker(job_id, "?", None, "", estimated=True)
        print(
            json.dumps(
                {
                    "ok": True,
                    "id": job_id,
                    "killed": False,
                    "exited": True,
                    "log": log_path,
                }
            )
        )
        print(
            f"job {job_id} already exited — "
            f"read its output with: ob-process log {job_id}",
            file=sys.stderr,
        )
    else:
        print(f"no managed process {job_id}", file=sys.stderr)
        raise SystemExit(1)
    raise SystemExit(0)

pid = int(row["pid"])
pgid = int(row.get("pgid", pid))
want = row.get("startTime")


def still_ours():
    try:
        with open(f"/proc/{pid}/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        tail = data[data.rfind(")") + 1 :].split()
        return int(tail[19]) == int(want) and int(tail[2]) == pgid
    except Exception:
        return False


killed = False
escalated = False
live = still_ours()
job_name = row.get("name")
log_path = row.get("log") or os.path.join(reg, "logs", f"{job_id}.log")
current_boot = boot_marker()
if not live and row.get("state") == "lost":
    answer_lost(log_path)
if (
    not live
    and read_json(marker_path_for(job_id)) is None
    and lost_to_restart(row, current_boot)
):
    # The job died with the desktop restart (#291): keep the tombstone
    # instead of retiring the row with an anonymous "exited".
    mark_lost(row, int(time.time()))
    answer_lost(log_path)
# Both outcomes retire the registry row: live means killed, dead means the
# job already exited (list would prune it on its next run anyway). A
# finished marker keeps `wait`/`history` answerable afterwards (#241).
try:
    os.unlink(row_path)
except OSError:
    pass
if live:
    try:
        os.killpg(pgid, signal.SIGTERM)
    except OSError:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    for _ in range(50):
        if not still_ours():
            killed = True
            break
        time.sleep(0.1)
    if still_ours():
        escalated = True
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass
        for _ in range(20):
            if not still_ours():
                killed = True
                break
            time.sleep(0.1)
        killed = killed or not still_ours()
    write_marker(
        job_id,
        job_name,
        None,
        "KILL" if escalated else "TERM",
    )
else:
    # The row survived but the job is gone: same answer as the pruned-row
    # path — the log tells the story.
    write_marker(job_id, job_name, None, "", estimated=True)
    where = row.get("cwd")
    print(
        json.dumps(
            {
                "ok": True,
                "id": job_id,
                "killed": False,
                "exited": True,
                "log": log_path,
            }
        )
    )
    print(
        f"job {job_id} already exited"
        + (f" (was started in {where})" if where else "")
        + f" — read its output with: ob-process log {job_id}",
        file=sys.stderr,
    )
    raise SystemExit(0)

print(json.dumps({"ok": True, "id": job_id, "killed": killed}))
PY
  } | REG="$REG" OB_ID="$id" python3 -
  exit 0
fi

if [ "${1:-}" = "wait" ]; then
  shift
  id=${1:-}
  validate_id "$id"
  shift || true
  timeout_s=120
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --timeout)
        [ "$#" -ge 2 ] || usage
        timeout_s=$2
        shift 2
        ;;
      --timeout=*)
        timeout_s=${1#--timeout=}
        shift
        ;;
      *)
        usage
        ;;
    esac
  done
  case "$timeout_s" in
    '' | *[!0-9]*) usage ;;
  esac
  [ "$timeout_s" -ge 1 ] && [ "$timeout_s" -le 1800 ] || usage
  # Bounded wait for a registered job's exit (#241/#267): the runner marker
  # carries the real exit status; pre-capture jobs answer exited with a null
  # status. Unknown is only ever "never started here" — never a guess.
  { printf '%s\n' "$PY_HELPERS"; cat <<'PY'
reg = REG
job_id = os.environ["OB_ID"]
timeout = int(os.environ["OB_TIMEOUT"])
marker_path = marker_path_for(job_id)


def output(running, exit_code, waited, timed_out, marker=None, note=None):
    marker = marker or {}
    killed_by = marker.get("killedBy") or ""
    row = {
        "id": job_id,
        "running": running,
        # A job the desktop restarted under has no exit status: it reports
        # `lost`, never a plain exited and never 0 (#291).
        "state": "running" if running else ("lost" if killed_by else "exited"),
        "exitCode": exit_code,
        "signal": marker.get("signal") or "",
        "waitedSeconds": int(waited),
        "timeout": timed_out,
    }
    if killed_by:
        row["killedBy"] = killed_by
        row["lastPhase"] = marker.get("lastPhase") or ""
        row["relaunch"] = f"ob-process relaunch {job_id}"
    if marker.get("relaunchedBy"):
        row["relaunchedBy"] = marker["relaunchedBy"]
    if note:
        row["note"] = note
    print(json.dumps(row))


current_boot = boot_marker()
marker = read_json(marker_path)
if marker is not None:
    output(False, marker.get("exitCode"), 0, False, marker)
    raise SystemExit(0)
row = read_json(os.path.join(reg, f"{job_id}.json"))
if row is None:
    log_path = os.path.join(reg, "logs", f"{job_id}.log")
    if os.path.exists(log_path):
        output(
            False,
            None,
            0,
            False,
            None,
            "started before exit capture; exit status unknown",
        )
        raise SystemExit(0)
    print(f"no managed process {job_id}", file=sys.stderr)
    raise SystemExit(1)
if row.get("state") == "lost":
    # A listed tombstone whose finished marker went missing: restore it.
    marker = read_json(marker_path)
    if marker is None:
        mark_lost(row, int(time.time()))
        marker = read_json(marker_path) or {}
    output(False, marker.get("exitCode"), 0, False, marker)
    raise SystemExit(0)

pid = int(row["pid"])
want = row.get("startTime")


def alive():
    try:
        with open(f"/proc/{pid}/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        tail = data[data.rfind(")") + 1 :].split()
        return int(tail[19]) == int(want)
    except Exception:
        return False


start = time.time()
while alive() and time.time() - start < timeout:
    time.sleep(0.25)
if alive():
    output(True, None, time.time() - start, True)
    raise SystemExit(0)

# Died: give the runner a moment to land its marker before answering.
for _ in range(12):
    marker = read_json(marker_path)
    if marker is not None:
        break
    time.sleep(0.25)
if marker is None:
    if lost_to_restart(row, current_boot):
        # No runner will ever land a marker: the desktop restarted under
        # this job. Leave a tombstone so it never reads as a clean exit.
        mark_lost(row, int(time.time()))
        marker = read_json(marker_path) or {}
    else:
        marker = {"exitCode": None, "signal": ""}
        try:
            os.makedirs(os.path.dirname(marker_path), exist_ok=True)
            with open(marker_path, "w") as fh:
                json.dump(
                    {
                        "id": job_id,
                        "name": row.get("name", "?"),
                        "exitCode": None,
                        "signal": "",
                        "finishedAt": int(time.time()),
                        "estimated": True,
                    },
                    fh,
                )
        except OSError:
            pass
output(False, marker.get("exitCode"), time.time() - start, False, marker)
PY
  } | REG="$REG" OB_ID="$id" OB_TIMEOUT="$timeout_s" python3 -
  exit 0
fi

if [ "${1:-}" = "stop" ]; then
  shift
  id=${1:-}
  validate_id "$id"
  shift || true
  grace_s=10
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --grace)
        [ "$#" -ge 2 ] || usage
        grace_s=$2
        shift 2
        ;;
      --grace=*)
        grace_s=${1#--grace=}
        shift
        ;;
      *)
        usage
        ;;
    esac
  done
  case "$grace_s" in
    '' | *[!0-9]*) usage ;;
  esac
  [ "$grace_s" -ge 1 ] && [ "$grace_s" -le 120 ] || usage
  # Cleanup-aware stop (#245): TERM the group, give the job's own disposal
  # a bounded grace, escalate to KILL only if it is still ours, and report
  # which signal landed. `kill` keeps its abrupt documented semantics.
  { printf '%s\n' "$PY_HELPERS"; cat <<'PY'
reg = REG
job_id = os.environ["OB_ID"]
grace = float(os.environ["OB_GRACE"])
row_path = os.path.join(reg, f"{job_id}.json")
marker_path = marker_path_for(job_id)

marker = read_json(marker_path)
row = read_json(row_path)
if marker is None and row is None:
    log_path = os.path.join(reg, "logs", f"{job_id}.log")
    if os.path.exists(log_path):
        print(
            json.dumps(
                {
                    "id": job_id,
                    "ok": True,
                    "stopped": False,
                    "escalated": False,
                    "state": "exited",
                    "exitCode": None,
                    "log": log_path,
                }
            )
        )
        print(
            f"job {job_id} already exited — read its output with: "
            f"ob-process log {job_id}",
            file=sys.stderr,
        )
        raise SystemExit(0)
    print(f"no managed process {job_id}", file=sys.stderr)
    raise SystemExit(1)

pid = int(row["pid"])
pgid = int(row.get("pgid", pid))
want = row.get("startTime")
name = row.get("name")


def group_alive():
    # Any live (non-zombie) process still in the job's process group — not
    # just the leader: children that ignore TERM keep the group alive after
    # the runner died, which is exactly the #245 false-success shape.
    try:
        entries = os.listdir("/proc")
    except OSError:
        return True
    for entry in entries:
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat", "rb") as fh:
                data = fh.read().decode("utf-8", "replace")
            tail = data[data.rfind(")") + 1 :].split()
            if tail[0] == "Z":  # zombie: already dead, being reaped
                continue
            if int(tail[2]) == pgid:
                return True
        except (OSError, IndexError, ValueError):
            continue
    return False


def leader_alive():
    try:
        with open(f"/proc/{pid}/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        tail = data[data.rfind(")") + 1 :].split()
        return int(tail[19]) == int(want) and int(tail[2]) == pgid
    except Exception:
        return False


if (
    marker is None
    and row is not None
    and row.get("state") != "lost"
    and not leader_alive()
    and lost_to_restart(row, boot_marker())
):
    # The desktop restarted under this job (#291): leave a tombstone
    # instead of retiring the row with an anonymous "exited".
    mark_lost(row, int(time.time()))
    marker = read_json(marker_path)

if marker is not None or not leader_alive():
    killed_by = (marker or {}).get("killedBy") or ""
    answer = {
        "id": job_id,
        "ok": True,
        "stopped": False,
        "escalated": False,
        "state": "lost" if killed_by else "exited",
        "exitCode": (marker or {}).get("exitCode"),
    }
    if killed_by:
        answer["killedBy"] = killed_by
    print(json.dumps(answer))
    print(
        f"job {job_id} already exited"
        + (
            f" (with the last desktop restart — relaunch: ob-process relaunch {job_id})"
            if killed_by
            else ""
        ),
        file=sys.stderr,
    )
    # A tombstone is not a registry row to retire: it stays listed.
    if row is not None and row.get("state") != "lost":
        try:
            os.unlink(row_path)
        except OSError:
            pass
    raise SystemExit(0)

try:
    os.killpg(pgid, 15)  # SIGTERM
except OSError:
    try:
        os.kill(pid, 15)
    except OSError:
        pass
deadline = time.time() + grace
while time.time() < deadline and group_alive():
    time.sleep(0.1)
escalated = False
if group_alive():
    escalated = True
    try:
        os.killpg(pgid, 9)  # SIGKILL
    except OSError:
        pass
    for _ in range(20):
        if not group_alive():
            break
        time.sleep(0.1)

# Retire the row and land a marker so wait/history answer afterwards.
try:
    os.unlink(row_path)
except OSError:
    pass
for _ in range(10):
    marker = read_json(marker_path)
    if marker is not None:
        break
    time.sleep(0.1)
if marker is None:
    marker = {"exitCode": None, "signal": "KILL" if escalated else "TERM"}
    try:
        os.makedirs(os.path.dirname(marker_path), exist_ok=True)
        with open(marker_path, "w") as fh:
            json.dump(
                {
                    "id": job_id,
                    "name": name or "?",
                    "exitCode": None,
                    "signal": "KILL" if escalated else "TERM",
                    "finishedAt": int(time.time()),
                    "estimated": True,
                },
                fh,
            )
    except OSError:
        pass
print(
    json.dumps(
        {
            "id": job_id,
            "ok": True,
            "stopped": True,
            "escalated": escalated,
            "state": "exited",
            "exitCode": marker.get("exitCode"),
            "signal": marker.get("signal", ""),
        }
    )
)
PY
  } | REG="$REG" OB_ID="$id" OB_GRACE="$grace_s" python3 -
  exit 0
fi

if [ "${1:-}" = "relaunch" ]; then
  [ "$#" -eq 2 ] || usage
  id=$2
  validate_id "$id"
  # Re-run a job that died with a desktop restart (#291/#288) as a NEW job:
  # the exact stored argv runs in the stored cwd, and the new row references
  # this id as relaunchOf. The old row and tombstone stay as history.
  { printf '%s\n' "$PY_HELPERS"; cat <<'PY'
import shlex

reg = REG
job_id = os.environ["OB_ID"]
row = read_json(os.path.join(reg, f"{job_id}.json"))
marker = read_json(marker_path_for(job_id))


def fail(code, message):
    print(
        json.dumps({"ok": False, "id": job_id, "code": code, "message": message}),
        file=sys.stderr,
    )
    raise SystemExit(1)


source = row if row is not None else marker
if source is None:
    print(f"no managed process {job_id}", file=sys.stderr)
    raise SystemExit(1)
current_boot = boot_marker()
if (
    row is not None
    and row.get("state") != "lost"
    and registered_alive(row, current_boot)
):
    fail(
        "still_running",
        f"job {job_id} is still running — a relaunch would duplicate it; "
        "stop it first if you meant to replace it",
    )
argv = source.get("argv")
argv_source = "argv"
if not (
    isinstance(argv, list) and argv and all(isinstance(item, str) for item in argv)
):
    # Rows written before argv was stored hold one whitespace-joined line,
    # cut at 256 characters. A cut command may run as something else, so
    # only a certainly-whole line is split — and the split is announced.
    cmd = source.get("cmd") or ""
    if len(cmd) >= 256:
        fail(
            "cmd_truncated",
            f"the stored command of {job_id} reached the old 256-character cap "
            "and may be cut — start the job again with ob-process start",
        )
    try:
        argv = shlex.split(cmd)
    except ValueError:
        fail(
            "cmd_unparseable",
            f"the stored command of {job_id} could not be split safely — "
            "start the job again with ob-process start",
        )
    argv_source = "cmd-split"
    if not argv:
        fail("no_command", f"nothing is stored to relaunch for {job_id}")
cwd = source.get("cwd") or ""
if cwd and not os.path.isdir(cwd):
    fail(
        "cwd_missing",
        f"the working directory of {job_id} ({cwd}) is gone — start the job "
        "again from the right place",
    )
name = source.get("name") or ""
session = source.get("session") or "unknown"
args = ["sh", os.environ["OB_SELF"], "start"]
if name and name != "?":
    args += ["--name", name]
args += ["--session", session, "--relaunch-of", job_id, "--", *argv]
if argv_source != "argv" or not cwd:
    print(
        json.dumps(
            {
                "id": job_id,
                "note": "relaunching from a legacy row: the command was "
                + ("split on whitespace (arguments with spaces may differ)"
                    if argv_source == "cmd-split"
                    else "stored exactly")
                + ("" if cwd else "; its original working directory is unknown, using the current one"),
                "argvSource": argv_source,
                "cwd": cwd or None,
            }
        ),
        file=sys.stderr,
    )
if cwd:
    os.chdir(cwd)
os.execvp("sh", args)
PY
  } | REG="$REG" OB_ID="$id" OB_SELF="$0" python3 -
  exit $?
fi

if [ "${1:-}" = "history" ]; then
  shift
  name_filter=""
  limit_n=50
  as_json=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --name)
        [ "$#" -ge 2 ] || usage
        name_filter=$2
        shift 2
        ;;
      --name=*)
        name_filter=${1#--name=}
        shift
        ;;
      --limit)
        [ "$#" -ge 2 ] || usage
        limit_n=$2
        shift 2
        ;;
      --limit=*)
        limit_n=${1#--limit=}
        shift
        ;;
      --json)
        as_json=1
        shift
        ;;
      *)
        usage
        ;;
    esac
  done
  case "$limit_n" in
    '' | *[!0-9]*) usage ;;
  esac
  [ "$limit_n" -ge 1 ] && [ "$limit_n" -le 500 ] || usage
  # Completed jobs, newest first (#267): the runner markers survive registry
  # pruning, so a quickly finished job stays lookable-up by id or name.
  REG="$REG" OB_NAME="$name_filter" OB_LIMIT="$limit_n" OB_JSON="$as_json" \
    python3 - <<'PY'
import glob, json, os, sys, time

reg = os.environ["REG"]
name_filter = os.environ.get("OB_NAME", "")
try:
    limit = int(os.environ.get("OB_LIMIT", "50"))
except ValueError:
    limit = 50

rows = []
for path in glob.glob(os.path.join(reg, "finished", "*.json")):
    try:
        with open(path) as fh:
            row = json.load(fh)
    except Exception:
        continue
    if not isinstance(row, dict) or not row.get("id"):
        continue
    if name_filter and row.get("name") != name_filter:
        continue
    rows.append(row)
rows.sort(key=lambda r: int(r.get("finishedAt") or 0), reverse=True)
rows = rows[:limit]

if os.environ.get("OB_JSON") == "1":
    print(json.dumps(rows))
else:
    print(f"{'ID':<12} {'NAME':<18} {'EXIT':>6} {'FINISHED':>10}  SIGNAL")
    for row in rows:
        exit_code = row.get("exitCode")
        exited = "-" if exit_code is None else str(exit_code)
        signal = row.get("signal") or ""
        if row.get("estimated"):
            exited = f"{exited}~"
        # A job the desktop restarted under (#291): no exit status, the
        # restart named as the cause, and its last known phase.
        killed_by = row.get("killedBy") or ""
        if killed_by:
            signal = " ".join(part for part in (signal, killed_by) if part)
            phase = str(row.get("lastPhase") or "")
            if phase:
                signal += f" · last: {phase[:60]}"
        if row.get("relaunchedBy"):
            signal += f" · relaunched as {row['relaunchedBy']}"
        finished = time.strftime(
            "%H:%M:%S", time.localtime(int(row.get("finishedAt") or 0))
        )
        print(
            f"{row['id']:<12} {str(row.get('name','?'))[:18]:<18} "
            f"{exited:>6} {finished:>10}  {signal}"
        )
PY
  exit 0
fi

usage
