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
  echo "       ob-process lost [--session SESSION] [--json]   jobs a desktop restart killed (tombstones)" >&2
  echo "       ob-process relaunch ID   re-run a finished or lost job's exact command as a new job" >&2
  echo "       ob-process kill ID" >&2
  exit 1
}

REG="${HOME:-/home/agent}/.open-bot/processes"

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
    printf "{\"id\":\"%s\",\"name\":\"%s\",\"exitCode\":%s,\"signal\":\"\",\"finishedAt\":%s,\"estimated\":false}\n" \
      "$job_id" "$job_name" "$rc" "$(date +%s)" > "$marker" 2>/dev/null || true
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

  # The container's own identity (pid 1 start time). A registered job whose
  # boot differs from the current one did not exit on its own: the whole
  # desktop was restarted under it (#291).
  boot=$(sed -e 's/.*) //' /proc/1/stat 2>/dev/null | awk '{print $20}') || boot=""
  case "$boot" in
    '' | *[!0-9]*) boot="" ;;
  esac

  # The exact argv is kept beside the display string so `relaunch` re-runs the
  # same command, quotes included.
  REG="$REG" OB_ID="$id" OB_NAME="$name" OB_SESSION="$session" \
    OB_PID="$pid" OB_PGRP="$pgrp" OB_STARTTICKS="$start_ticks" OB_CMD="$*" \
    OB_BOOT="$boot" OB_RELAUNCH_OF="${OB_RELAUNCH_OF:-}" \
    OB_LOG="$log" OB_CWD="$(pwd -P)" python3 - "$@" <<'PY'
import json, os, sys, time
row = {
    "id": os.environ["OB_ID"],
    "name": os.environ["OB_NAME"],
    "session": os.environ["OB_SESSION"],
    "pid": int(os.environ["OB_PID"]),
    "pgid": int(os.environ["OB_PGRP"]),
    "startTime": int(os.environ["OB_STARTTICKS"]),
    "cmd": os.environ["OB_CMD"][:8192],
    "argv": sys.argv[1:],
    "startedAt": int(time.time() * 1000),
    "cwd": os.environ["OB_CWD"],
    "log": os.environ["OB_LOG"],
}
if os.environ.get("OB_BOOT"):
    row["boot"] = os.environ["OB_BOOT"]
if os.environ.get("OB_RELAUNCH_OF"):
    row["relaunchOf"] = os.environ["OB_RELAUNCH_OF"]
reg = os.environ["REG"]
tmp = os.path.join(reg, f".{row['id']}.tmp")
with open(tmp, "w") as fh:
    json.dump(row, fh)
os.replace(tmp, os.path.join(reg, f"{row['id']}.json"))
PY
  printf '{"ok":true,"id":"%s","name":"%s","pid":%s,"log":"%s"}\n' \
    "$id" "$name" "$pid" "$log"
  exit 0
fi

if [ "${1:-}" = "list" ]; then
  shift
  [ "$#" -le 1 ] || usage
  case "${1:-}" in
    "" | --json) ;;
    *) usage ;;
  esac
  REG="$REG" OB_JSON="${1:-}" python3 - <<'PY'
import glob, json, os, sys, time

reg = os.environ["REG"]
as_json = os.environ.get("OB_JSON") == "--json"
clk = os.sysconf("SC_CLK_TCK")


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


def current_boot():
    try:
        with open("/proc/1/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        tail = data[data.rfind(")") + 1 :].split()
        return tail[19]
    except Exception:
        return None


BOOT = current_boot()


def last_phase(log_path):
    # The job's last known phase: its last non-empty log line, printable.
    try:
        with open(log_path, "rb") as fh:
            lines = fh.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return None
    for line in reversed(lines):
        text = "".join(ch for ch in line if ch == "\t" or ch >= " ").strip()
        if text:
            return text[:160]
    return None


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
        marker = {
            "id": job_id,
            "name": row.get("name", "?"),
            "exitCode": None,
            "signal": "",
            "finishedAt": finished_at,
            "estimated": True,
        }
        # The launch record rides along so `relaunch` can re-run the job.
        for key in ("session", "cmd", "argv", "cwd", "log"):
            if row.get(key) is not None:
                marker[key] = row[key]
        boot = str(row.get("boot") or "")
        if boot and BOOT and boot != BOOT:
            # The desktop was restarted under this job (#291). Never an exit
            # status: a phase whose receipt was cut short by the kill must
            # not read as success.
            marker["killedBy"] = "desktop_restart"
            marker["lastPhase"] = last_phase(log_path)
        with open(marker_path, "w") as fh:
            json.dump(marker, fh)
    except Exception:
        pass


live = []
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
    first = sample(pid, want)
    if first is None:
        # Dead: drop the registry row; the captured log survives so the
        # reason a job died stays readable with `ob-process log`, and a
        # finished marker keeps `wait`/`history` answerable.
        record_dead(row, reg)
        try:
            os.unlink(path)
        except OSError:
            pass
        continue
    live.append((row, first))

# One shared window for the CPU delta, whatever the process count.
time.sleep(0.3)
still = []
for row, first in live:
    second = sample(int(row["pid"]), int(row["startTime"]))
    if second is None:
        record_dead(row, reg)
        try:
            os.unlink(
                os.path.join(reg, f"{row.get('id', '')}.json")
            )
        except OSError:
            pass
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

if as_json:
    print(json.dumps(out))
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
PY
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
  # Job output can be binary (a killed build, a tool dumping bytes): strip
  # NUL, say so once, and never refuse the file (#291).
  OB_LOG="$log" OB_TAIL="$tail_n" python3 - <<'PY'
import os, sys

data = open(os.environ["OB_LOG"], "rb").read()
lines = data.split(b"\n")
if lines and lines[-1] == b"":
    lines.pop()
chunk = b"\n".join(lines[-int(os.environ["OB_TAIL"]) :])
nuls = chunk.count(b"\0")
text = chunk.replace(b"\0", b"").decode("utf-8", "replace")
sys.stdout.write(text + ("\n" if text else ""))
if nuls:
    print(
        f"ob-process: stripped {nuls} NUL byte(s) from the log tail "
        "(the job wrote binary output)",
        file=sys.stderr,
    )
PY
  exit 0
fi

if [ "${1:-}" = "kill" ]; then
  [ "$#" -eq 2 ] || usage
  id=$2
  validate_id "$id"
  REG="$REG" OB_ID="$id" python3 - <<'PY'
import json, os, signal, sys, time

reg = os.environ["REG"]
row_path = os.path.join(reg, f"{os.environ['OB_ID']}.json")


def write_marker(job_id, job_name, exit_code, sig, estimated=True):
    try:
        fin = os.path.join(reg, "finished")
        os.makedirs(fin, exist_ok=True)
        marker_path = os.path.join(fin, f"{job_id}.json")
        if os.path.exists(marker_path):
            return
        with open(marker_path, "w") as fh:
            json.dump(
                {
                    "id": job_id,
                    "name": job_name or "?",
                    "exitCode": exit_code,
                    "signal": sig,
                    "finishedAt": int(time.time()),
                    "estimated": estimated,
                },
                fh,
            )
    except Exception:
        pass


try:
    with open(row_path) as fh:
        row = json.load(fh)
except Exception:
    # No registry row: either a bad id or a job that already exited (list
    # prunes dead rows but keeps their logs). Tell the two apart so the
    # caller can still read why the job died.
    log_path = os.path.join(reg, "logs", f"{os.environ['OB_ID']}.log")
    if os.path.exists(log_path):
        write_marker(os.environ["OB_ID"], "?", None, "", estimated=True)
        print(
            json.dumps(
                {
                    "ok": True,
                    "id": os.environ["OB_ID"],
                    "killed": False,
                    "exited": True,
                    "log": log_path,
                }
            )
        )
        print(
            f"job {os.environ['OB_ID']} already exited — "
            f"read its output with: ob-process log {os.environ['OB_ID']}",
            file=sys.stderr,
        )
    else:
        print(f"no managed process {os.environ['OB_ID']}", file=sys.stderr)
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
        os.environ["OB_ID"],
        job_name,
        None,
        "KILL" if escalated else "TERM",
    )
else:
    # The row survived but the job is gone: same answer as the pruned-row
    # path — the log tells the story.
    write_marker(os.environ["OB_ID"], job_name, None, "", estimated=True)
    log_path = row.get("log") or os.path.join(
        reg, "logs", f"{os.environ['OB_ID']}.log"
    )
    where = row.get("cwd")
    print(
        json.dumps(
            {
                "ok": True,
                "id": os.environ["OB_ID"],
                "killed": False,
                "exited": True,
                "log": log_path,
            }
        )
    )
    print(
        f"job {os.environ['OB_ID']} already exited"
        + (f" (was started in {where})" if where else "")
        + f" — read its output with: ob-process log {os.environ['OB_ID']}",
        file=sys.stderr,
    )
    raise SystemExit(0)

print(json.dumps({"ok": True, "id": os.environ["OB_ID"], "killed": killed}))
PY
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
  REG="$REG" OB_ID="$id" OB_TIMEOUT="$timeout_s" python3 - <<'PY'
import json, os, sys, time

reg = os.environ["REG"]
job_id = os.environ["OB_ID"]
timeout = int(os.environ["OB_TIMEOUT"])
marker_path = os.path.join(reg, "finished", f"{job_id}.json")


def read_json(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except Exception:
        return None


def output(running, exit_code, waited, timed_out, note=None, extra=None):
    row = {
        "id": job_id,
        "running": running,
        "state": "running" if running else "exited",
        "exitCode": exit_code,
        "signal": "",
        "waitedSeconds": int(waited),
        "timeout": timed_out,
    }
    if note:
        row["note"] = note
    if extra:
        row.update(extra)
    print(json.dumps(row))


marker = read_json(marker_path)
if marker is not None:
    if marker.get("killedBy"):
        # A desktop restart killed this job (#291): no exit status exists.
        output(
            False,
            None,
            0,
            False,
            "the desktop restarted under this job; it has no exit status",
            {
                "state": "lost",
                "killedBy": marker["killedBy"],
                "lastPhase": marker.get("lastPhase"),
                "relaunch": f"ob-process relaunch {job_id}",
            },
        )
    else:
        output(False, marker.get("exitCode"), 0, False)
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
            "started before exit capture; exit status unknown",
        )
        raise SystemExit(0)
    print(f"no managed process {job_id}", file=sys.stderr)
    raise SystemExit(1)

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
output(False, marker.get("exitCode"), time.time() - start, False)
PY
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
  REG="$REG" OB_ID="$id" OB_GRACE="$grace_s" python3 - <<'PY'
import json, os, sys, time

reg = os.environ["REG"]
job_id = os.environ["OB_ID"]
grace = float(os.environ["OB_GRACE"])
row_path = os.path.join(reg, f"{job_id}.json")
marker_path = os.path.join(reg, "finished", f"{job_id}.json")


def read_json(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except Exception:
        return None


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


if marker is not None or not leader_alive():
    print(
        json.dumps(
            {
                "id": job_id,
                "ok": True,
                "stopped": False,
                "escalated": False,
                "state": "exited",
                "exitCode": (marker or {}).get("exitCode"),
            }
        )
    )
    print(
        f"job {job_id} already exited",
        file=sys.stderr,
    )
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
  exit 0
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
        signal = row.get("signal") or row.get("killedBy") or ""
        if row.get("estimated"):
            exited = f"{exited}~"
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

if [ "${1:-}" = "lost" ]; then
  shift
  session=""
  as_json=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --session)
        [ "$#" -ge 2 ] || usage
        session=$2
        shift 2
        ;;
      --session=*)
        session=${1#--session=}
        shift
        ;;
      --json)
        as_json="--json"
        shift
        ;;
      *)
        usage
        ;;
    esac
  done
  if [ -n "$session" ] && ! validate_session "$session"; then
    echo "bad session id" >&2
    exit 1
  fi
  # Tombstones (#291): jobs a desktop restart killed, with their last known
  # phase and the command that re-runs each as a new job.
  REG="$REG" OB_SESSION="$session" OB_JSON="$as_json" python3 - <<'PY'
import glob, json, os, sys, time

reg = os.environ["REG"]
session = os.environ.get("OB_SESSION", "")
rows = []
for path in glob.glob(os.path.join(reg, "finished", "*.json")):
    try:
        with open(path) as fh:
            row = json.load(fh)
    except Exception:
        continue
    if not isinstance(row, dict) or row.get("killedBy") != "desktop_restart":
        continue
    if session and row.get("session") != session:
        continue
    rows.append(row)
rows.sort(key=lambda r: int(r.get("finishedAt") or 0), reverse=True)
out = [
    {
        "id": row.get("id"),
        "name": row.get("name", "?"),
        "session": row.get("session", "unknown"),
        "cmd": row.get("cmd", ""),
        "cwd": row.get("cwd", ""),
        "finishedAt": row.get("finishedAt"),
        "lastPhase": row.get("lastPhase"),
        "relaunchOf": row.get("relaunchOf"),
        "relaunch": f"ob-process relaunch {row.get('id')}",
    }
    for row in rows
]
if os.environ.get("OB_JSON") == "--json":
    print(json.dumps(out))
else:
    print(f"{'ID':<12} {'NAME':<18} {'SESSION':<26} {'KILLED':>8}  LAST PHASE")
    for row in out:
        killed = time.strftime(
            "%H:%M:%S", time.localtime(int(row.get("finishedAt") or 0))
        )
        phase = (row.get("lastPhase") or "-")[:60]
        print(
            f"{row['id']:<12} {str(row['name'])[:18]:<18} "
            f"{str(row['session'])[:26]:<26} {killed:>8}  {phase}"
        )
    print(
        f"{len(out)} job(s) killed by a desktop restart — "
        "`ob-process relaunch ID` re-runs one as a new job",
        file=sys.stderr,
    )
PY
  exit 0
fi

if [ "${1:-}" = "relaunch" ]; then
  [ "$#" -eq 2 ] || usage
  id=$2
  validate_id "$id"
  self=$0
  case "$self" in
    */*) ;;
    *) self=$(command -v ob-process 2>/dev/null || echo "$self") ;;
  esac
  # Re-run a job's exact stored command where it ran, as a NEW job that
  # records what it relaunches (#288/#291). Refuses a job still registered.
  REG="$REG" OB_ID="$id" OB_SELF="$self" python3 - <<'PY'
import json, os, subprocess, sys

reg = os.environ["REG"]
job_id = os.environ["OB_ID"]


def read_json(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except Exception:
        return None


def refuse(code, error):
    print(
        json.dumps(
            {"ok": False, "id": job_id, "relaunched": False, "code": code, "error": error}
        )
    )
    raise SystemExit(1)


if os.path.exists(os.path.join(reg, f"{job_id}.json")):
    refuse("still_registered", f"job {job_id} is still registered — stop it before relaunching")
marker = read_json(os.path.join(reg, "finished", f"{job_id}.json")) or {}
argv = marker.get("argv")
if not isinstance(argv, list) or not argv:
    refuse(
        "no_launch_record",
        f"no launch record for {job_id} (started before relaunch support) — "
        "start it again with ob-process start",
    )
name = marker.get("name") or "relaunched"
cwd = marker.get("cwd") or os.getcwd()
if not os.path.isdir(cwd):
    refuse("cwd_missing", f"the job's working directory no longer exists: {cwd}")
proc = subprocess.run(
    [
        "sh",
        os.environ["OB_SELF"],
        "start",
        "--name",
        name,
        "--session",
        marker.get("session") or "unknown",
        "--",
        *argv,
    ],
    cwd=cwd,
    env={**os.environ, "OB_RELAUNCH_OF": job_id},
    capture_output=True,
    text=True,
)
try:
    receipt = json.loads(proc.stdout.strip().splitlines()[-1])
except Exception:
    receipt = {}
print(
    json.dumps(
        {
            "ok": proc.returncode == 0,
            "id": receipt.get("id"),
            "relaunchOf": job_id,
            "name": name,
            "relaunched": proc.returncode == 0,
        }
    )
)
if proc.returncode != 0:
    print(proc.stderr.strip(), file=sys.stderr)
raise SystemExit(proc.returncode)
PY
fi

usage
