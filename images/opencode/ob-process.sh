#!/bin/sh
# ob-process — start and manage background processes on this desktop.
# Every job started here is registered under ~/.open-bot/processes so the
# dashboard Processus view (and any thread) can watch it and stop it.
# Processes started any other way are not tracked; raw pids are never accepted.
set -eu

usage() {
  echo "usage: ob-process start [--name NAME] [--session SESSION] [--env KEY=VALUE]... -- CMD [ARG...]" >&2
  echo "       ob-process list [--json]" >&2
  echo "       ob-process log ID [--tail N]" >&2
  echo "       ob-process wait ID [--timeout SEC]   block for a registered job's exit status (cap 1800)" >&2
  echo "       ob-process stop ID [--grace SEC]     cleanup-aware stop: TERM, bounded wait, then KILL, outcome reported" >&2
  echo "       ob-process history [--name NAME] [--limit N] [--json]   completed jobs (newest first)" >&2
  echo "       ob-process lost [--session SESSION] [--limit N] [--json]   jobs a desktop restart killed, not relaunched" >&2
  echo "       ob-process relaunch ID [--force]   re-run a finished, stopped or lost job's exact command as a new job" >&2
  echo "       ob-process kill ID" >&2
  exit 1
}

REG="${HOME:-/home/agent}/.open-bot/processes"

# Screen and agent-runtime infrastructure is never a managed process.
REFUSED="opencode Xvfb x11vnc websockify ttyd vncdo screen-heal ob-tab-sweep"

# Names a job's --env may not set (#392). ob-preview and the screen
# scripts tell a session's own processes by the first two, read back from
# /proc/<pid>/environ by exact value, so a job started with either would
# be killed by another session's cleanup. The relaunch tag is read back by
# `start` from its own environment (and is already kept out of a job's),
# and the session is the name the registry writes receive theirs under.
RESERVED_ENV="OB_PREVIEW_SESSION OB_SCREEN_SESSION OB_RELAUNCH_OF OB_SESSION"
# A job's --env assignments: at most this many entries, none with a value
# past this many bytes. The registry row and the finished record keep them
# all, and `relaunch` replays them on one command line.
ENV_MAX=64
ENV_VALUE_MAX=8192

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

# One --env assignment (#392), checked before anything is started: a bad
# entry is a usage error that names the entry, and no job is launched. The
# value is never printed back — it may be something the caller should not
# have put on a command line at all.
check_env() {
  assignment=$1
  if [ "$env_n" -ge "$ENV_MAX" ]; then
    echo "too many --env entries: the most is $ENV_MAX" >&2
    return 1
  fi
  case "$assignment" in
    *=*) ;;
    *)
      echo "bad --env entry $((env_n + 1)): expected KEY=VALUE" >&2
      return 1
      ;;
  esac
  key=${assignment%%=*}
  case "$key" in
    "" | [!A-Za-z_]* | *[!A-Za-z0-9_]*)
      echo "bad --env key in entry $((env_n + 1)): \"$key\" — a letter or an underscore, then letters, digits and underscores" >&2
      return 1
      ;;
  esac
  for reserved in $RESERVED_ENV; do
    if [ "$key" = "$reserved" ]; then
      echo "--env $key is reserved: ob-preview, the screen scripts and ob-process itself tell a session's own processes and a job's relaunch by these names — pick another name" >&2
      return 1
    fi
  done
  size=$(printf '%s' "${assignment#*=}" | wc -c | tr -d ' ')
  if [ "$size" -gt "$ENV_VALUE_MAX" ]; then
    echo "bad --env value for $key: $size bytes, the most is $ENV_VALUE_MAX" >&2
    return 1
  fi
  return 0
}

validate_id() {
  case "$1" in
    p-*[!0-9a-f]* | "") usage ;;
  esac
  [ "${#1}" -eq 10 ] || usage
}

# Retires every registry row whose process is gone (#291): lands the finished
# marker (the runner's own, or an estimated one that carries the launch
# record so `relaunch` can re-run the job), tombstones a job the desktop
# restart killed, prunes the row, and drops markers older than a week. Runs
# before list, wait, stop, history, lost and relaunch, so no answer depends
# on which verb ran first. Prints nothing.
sweep_registry() {
  REG="$REG" python3 - <<'PY'
import glob, json, os, re, time

reg = os.environ["REG"]
RETENTION_S = 7 * 86400
# A test seam only: the sweep's "now", in seconds.
NOW = int(os.environ.get("OB_PROCESS_NOW") or time.time())
LAUNCH_KEYS = ("session", "cmd", "argv", "cwd", "log", "env")


def read_json(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except Exception:
        return None


def write_json(path, row):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as fh:
            json.dump(row, fh)
    except Exception:
        pass


def current_boot():
    try:
        with open("/proc/1/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        return data[data.rfind(")") + 1 :].split()[19]
    except Exception:
        return None


# Terminal colour and cursor sequences (CSI, and the two-character ESC
# ones): dropped while the ESC is still there to mark them, or a job's
# "[32;1mBUILDING[0m" would reach the prompt with its brackets.
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]")


def as_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def last_phase(log_path):
    # The job's last known phase: its last non-empty log line, printable.
    # Only the file's last 64 KiB is read: job logs reach hundreds of MB.
    # Up to 2000 characters travel: the control plane redacts secrets
    # before it caps the line, so a token is never cut into an unrecognisable
    # prefix first.
    try:
        with open(log_path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - 65536))
            lines = fh.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return None
    for line in reversed(lines):
        text = "".join(
            ch for ch in ANSI.sub("", line) if ch == "\t" or ch >= " "
        ).strip()
        if text:
            return text[:2000]
    return None


def launch_fields(row):
    return {k: row[k] for k in LAUNCH_KEYS if row.get(k) is not None}


def alive(row):
    try:
        pid = int(row["pid"])
        with open(f"/proc/{pid}/stat", "rb") as fh:
            data = fh.read().decode("utf-8", "replace")
        return int(data[data.rfind(")") + 1 :].split()[19]) == int(
            row["startTime"]
        )
    except Exception:
        return False


boot_now = current_boot()
fin = os.path.join(reg, "finished")
os.makedirs(fin, exist_ok=True)
now = NOW
for path in glob.glob(os.path.join(fin, "*.json")):
    marker = read_json(path)
    if not isinstance(marker, dict):
        continue
    # A job the sweep found dead keeps its marker a week from that sweep:
    # an estimated exit time is the log's last write, which for a quiet job
    # can be older than the week itself.
    kept_from = as_int(marker.get("sweptAt")) or as_int(marker.get("finishedAt"))
    if kept_from and now - kept_from > RETENTION_S:
        try:
            os.unlink(path)
        except OSError:
            pass
for path in sorted(glob.glob(os.path.join(reg, "*.json"))):
    row = read_json(path)
    if not isinstance(row, dict) or not row.get("id"):
        try:
            os.unlink(path)
        except OSError:
            pass
        continue
    if alive(row):
        # Alive again under an id that has a finished marker: the marker is
        # a previous incarnation's. `ob-preview up` re-registers under its
        # deterministic id after a restart, and the marker the last sweep
        # left would answer `wait` and `stop` for a job that is running.
        stale = os.path.join(fin, f"{row['id']}.json")
        if os.path.exists(stale):
            try:
                os.unlink(stale)
            except OSError:
                pass
        continue
    marker_path = os.path.join(fin, f"{row['id']}.json")
    marker = read_json(marker_path)
    if marker is None:
        log_path = row.get("log") or os.path.join(reg, "logs", f"{row['id']}.log")
        try:
            finished_at = int(os.path.getmtime(log_path))
        except OSError:
            finished_at = now
        marker = {
            "id": row["id"],
            "name": row.get("name", "?"),
            "exitCode": None,
            "signal": "",
            "finishedAt": finished_at,
            "estimated": True,
            "sweptAt": now,
            **launch_fields(row),
        }
        boot = str(row.get("boot") or "")
        if boot and boot_now and boot != boot_now:
            # The desktop was restarted under this job (#291). Never an exit
            # status: a phase whose receipt was cut short by the kill must
            # not read as success. A row written before the marker existed
            # carries no boot and retires as an ordinary exit.
            marker["killedBy"] = "desktop_restart"
            # A job can echo any part of a --env value, even across lines.
            # Keep its output in the log, out of notices and listings.
            marker["lastPhase"] = None if row.get("env") else last_phase(log_path)
        write_json(marker_path, marker)
    else:
        # The runner's own marker carries no launch record: merge it, so
        # `relaunch` can re-run a job that finished or was stopped.
        missing = {
            k: v for k, v in launch_fields(row).items() if marker.get(k) is None
        }
        if missing:
            write_json(marker_path, {**marker, **missing})
    try:
        os.unlink(path)
    except OSError:
        pass
PY
}

if [ "${1:-}" = "start" ]; then
  shift
  name=""
  session=""
  env_n=0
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
      --env | --env=*)
        # The assignment is turned to the back of the parameters, behind
        # the command still to be read, and stays a parameter of its own
        # until the spawn below: no value is ever split into words.
        if [ "$1" = "--env" ]; then
          [ "$#" -ge 2 ] || usage
          assignment=$2
          skip=2
        else
          assignment=${1#--env=}
          skip=1
        fi
        check_env "$assignment" || exit 1
        set -- "$@" "$assignment"
        shift "$skip"
        env_n=$((env_n + 1))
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
  # The trailing assignments are not a command. Even after --, env
  # consumes a command containing = as another assignment and, with no
  # command left, would print the entire environment to the job log.
  [ "$#" -gt "$env_n" ] || usage
  if [ "$env_n" -gt 0 ]; then
    case "$1" in "" | *=*) usage ;; esac
  fi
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
  # env -u keeps OB_RELAUNCH_OF (the tag `relaunch` passes to this verb)
  # out of the job's own environment.
  # Only the command gets --env. The runner needs its own PATH for date,
  # and its bookkeeping variables must never overwrite the job's values.
  # Rotate the command behind the assignments here so the registry still
  # sees the original parameters. Each value stays a single argument.
  spawn_runner() {
    if [ "$env_n" -gt 0 ]; then
      i=$#
      while [ "$i" -gt "$env_n" ]; do
        set -- "$@" "$1"
        shift
        i=$((i - 1))
      done
      set -- env -- "$@"
    fi
    setsid env -u OB_RELAUNCH_OF sh -c '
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
  }
  spawn_runner "$@"
  sleep 0.5
  if ! kill -0 "$pid" 2>/dev/null; then
    # Keep the log and name the id: `ob-process log ID` reads the retained
    # file by id, which is the only way back to the full failure output
    # (#76 — the old message dropped both and deleted the log).
    exit_status=unknown
    if wait "$pid" 2>/dev/null; then exit_status=0; else exit_status=$?; fi
    echo "the process id $id exited immediately (status $exit_status, cwd $(pwd -P)). Full log: $log (read it with: ob-process log $id)." >&2
    # relaunch also forwards this diagnostic. An explicit log read is
    # the only way to see output that might include the job's --env.
    if [ "$env_n" -eq 0 ]; then
      echo "Last log lines:" >&2
      tail -n 5 "$log" >&2 || true
    fi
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
  # same command, quotes included. The --env assignments follow the command
  # in the parameters (their count comes first): they are kept as the job's
  # `env`, so `relaunch` re-applies them too.
  REG="$REG" OB_ID="$id" OB_NAME="$name" OB_SESSION="$session" \
    OB_PID="$pid" OB_PGRP="$pgrp" OB_STARTTICKS="$start_ticks" \
    OB_BOOT="$boot" OB_RELAUNCH_OF="${OB_RELAUNCH_OF:-}" \
    OB_LOG="$log" OB_CWD="$(pwd -P)" python3 - "$env_n" "$@" <<'PY'
import json, os, sys, time

args = sys.argv[2:]
env_n = int(sys.argv[1])
argv = args[: len(args) - env_n]
env = {}
for assignment in args[len(args) - env_n :]:
    key, _, value = assignment.partition("=")
    env[key] = value
row = {
    "id": os.environ["OB_ID"],
    "name": os.environ["OB_NAME"],
    "session": os.environ["OB_SESSION"],
    "pid": int(os.environ["OB_PID"]),
    "pgid": int(os.environ["OB_PGRP"]),
    "startTime": int(os.environ["OB_STARTTICKS"]),
    "cmd": " ".join(argv)[:256],
    "argv": argv,
    "startedAt": int(time.time() * 1000),
    "cwd": os.environ["OB_CWD"],
    "log": os.environ["OB_LOG"],
}
if env:
    # Only the registry row and the finished record hold the values: no
    # listing prints them (#392).
    row["env"] = env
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
  sweep_registry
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
        # Dead: left out of the listing; the captured log survives so the
        # reason a job died stays readable with `ob-process log`.
        # `sweep_registry`, run before this and before every other read,
        # retires the row with its marker.
        continue
    live.append((row, first))

# One shared window for the CPU delta, whatever the process count.
time.sleep(0.3)
still = []
for row, first in live:
    second = sample(int(row["pid"]), int(row["startTime"]))
    if second is None:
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
            "relaunchOf": row.get("relaunchOf"),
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

# Only the file's last 1 MiB is read: job logs reach hundreds of MB, and
# reading one whole used more memory than the desktop can spare.
WINDOW = 1024 * 1024
want = int(os.environ["OB_TAIL"])
with open(os.environ["OB_LOG"], "rb") as fh:
    fh.seek(0, os.SEEK_END)
    size = fh.tell()
    start = max(0, size - WINDOW)
    fh.seek(start)
    chunk = fh.read()
partial = start > 0
lines = chunk.split(b"\n")
if lines and lines[-1] == b"":
    lines.pop()
if partial and len(lines) > 1:
    lines = lines[1:]
elif partial:
    # One line fills the whole window (a job that never prints a newline):
    # its readable end, not a megabyte on one line — and not nothing.
    lines = [lines[0][-65536:]]
if len(lines) > want:
    lines = lines[-want:]
    partial = False
nuls = sum(line.count(b"\0") for line in lines)
text = b"\n".join(line.replace(b"\0", b"") for line in lines).decode(
    "utf-8", "replace"
)
sys.stdout.write(text + ("\n" if text else ""))
if partial and lines:
    print(
        f"ob-process: only the last {len(lines)} line(s) fit in a 1 MiB read "
        "of this log's end",
        file=sys.stderr,
    )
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
  sweep_registry
  REG="$REG" OB_ID="$id" python3 - <<'PY'
import json, os, signal, sys, time

reg = os.environ["REG"]
row_path = os.path.join(reg, f"{os.environ['OB_ID']}.json")


def write_marker(job_id, job_name, exit_code, sig, estimated=True, row=None):
    # The launch record rides into the marker so `relaunch` can re-run the
    # job afterwards.
    launch = {
        k: row[k]
        for k in ("session", "cmd", "argv", "cwd", "log", "env")
        if isinstance(row, dict) and row.get(k) is not None
    }
    try:
        fin = os.path.join(reg, "finished")
        os.makedirs(fin, exist_ok=True)
        marker_path = os.path.join(fin, f"{job_id}.json")
        if os.path.exists(marker_path):
            # The runner landed its own marker during the wait: add only
            # what it cannot know (the launch record).
            with open(marker_path) as fh:
                existing = json.load(fh)
            missing = {k: v for k, v in launch.items() if existing.get(k) is None}
            if missing:
                with open(marker_path, "w") as fh:
                    json.dump({**existing, **missing}, fh)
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
                    **launch,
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
        row=row,
    )
else:
    # The row survived but the job is gone: same answer as the pruned-row
    # path — the log tells the story.
    write_marker(os.environ["OB_ID"], job_name, None, "", estimated=True, row=row)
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
  sweep_registry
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
                "lastPhase": None if marker.get("env") else marker.get("lastPhase"),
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
                    **{
                        k: row[k]
                        for k in ("session", "cmd", "argv", "cwd", "log", "env")
                        if row.get(k) is not None
                    },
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
  sweep_registry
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


def keep_launch(marker):
    # The launch record rides into the marker so `relaunch` can re-run the
    # job afterwards.
    if not isinstance(marker, dict) or not isinstance(row, dict):
        return marker
    missing = {
        k: row[k]
        for k in ("session", "cmd", "argv", "cwd", "log", "env")
        if row.get(k) is not None and marker.get(k) is None
    }
    if not missing:
        return marker
    marker = {**marker, **missing}
    try:
        with open(marker_path, "w") as fh:
            json.dump(marker, fh)
    except OSError:
        pass
    return marker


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

if marker is not None and row is None:
    # Retired already (a sweep or a list): there is nothing left to stop.
    extra = (
        {"state": "lost", "killedBy": marker["killedBy"]}
        if marker.get("killedBy")
        else {}
    )
    print(
        json.dumps(
            {
                "id": job_id,
                "ok": True,
                "stopped": False,
                "escalated": False,
                "state": "exited",
                "exitCode": marker.get("exitCode"),
                **extra,
            }
        )
    )
    print(
        f"job {job_id} already exited — read its output with: "
        f"ob-process log {job_id}",
        file=sys.stderr,
    )
    raise SystemExit(0)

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
    keep_launch(marker)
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

marker = keep_launch(marker)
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
# The runner may have landed its marker during the wait above: merge the
# launch record into whichever marker ended up on disk.
marker = keep_launch(marker)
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
  sweep_registry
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
    # A marker holds the job's --env assignments, values included (#392):
    # `history` names the variables and never prints what they hold.
    for row in rows:
        env = row.pop("env", None)
        if env and "lastPhase" in row:
            row["lastPhase"] = None
        if isinstance(env, dict):
            row["envNames"] = sorted(str(key) for key in env)
    print(json.dumps(rows))
else:
    print(f"{'ID':<12} {'NAME':<18} {'EXIT':>6} {'FINISHED':>10}  SIGNAL")
    for row in rows:
        exit_code = row.get("exitCode")
        exited = "-" if exit_code is None else str(exit_code)
        signal = row.get("signal") or row.get("killedBy") or ""
        if row.get("killedBy"):
            # A restart kill has no exit status to estimate
            exited = "lost"
        elif row.get("estimated"):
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
  limit_n=50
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
        as_json="--json"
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
  if [ -n "$session" ] && ! validate_session "$session"; then
    echo "bad session id" >&2
    exit 1
  fi
  # Tombstones (#291): jobs a desktop restart killed and nobody has
  # relaunched yet, with their last known phase and the command that re-runs
  # each as a new job. A job restarted before this image recorded the boot
  # marker retires as an ordinary exit and is not listed here.
  sweep_registry
  REG="$REG" OB_SESSION="$session" OB_JSON="$as_json" OB_LIMIT="$limit_n" \
    python3 - <<'PY'
import glob, json, os, sys, time

reg = os.environ["REG"]
session = os.environ.get("OB_SESSION", "")
limit = int(os.environ.get("OB_LIMIT", "50"))
rows = []
for path in glob.glob(os.path.join(reg, "finished", "*.json")):
    try:
        with open(path) as fh:
            row = json.load(fh)
    except Exception:
        continue
    if not isinstance(row, dict) or row.get("killedBy") != "desktop_restart":
        continue
    # Relaunching retires the tombstone: the job lives on under a new id.
    if row.get("relaunchedBy"):
        continue
    if session and row.get("session") != session:
        continue
    rows.append(row)
rows.sort(key=lambda r: int(r.get("finishedAt") or 0), reverse=True)
rows = rows[:limit]
out = [
    {
        "id": row.get("id"),
        "name": row.get("name", "?"),
        "session": row.get("session", "unknown"),
        "cmd": row.get("cmd", ""),
        "cwd": row.get("cwd", ""),
        "finishedAt": row.get("finishedAt"),
        "lastPhase": None if row.get("env") else row.get("lastPhase"),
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
            f"{str(row['session'])[:26]:<26} {killed:>8} {phase}"
        )
    print(
        f"{len(out)} job(s) killed by a desktop restart and not relaunched — "
        "`ob-process relaunch ID` re-runs one as a new job",
        file=sys.stderr,
    )
PY
  exit 0
fi

if [ "${1:-}" = "relaunch" ]; then
  id=""
  force=0
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --force)
        force=1
        shift
        ;;
      *)
        [ -z "$id" ] || usage
        id=$1
        shift
        ;;
    esac
  done
  [ -n "$id" ] || usage
  validate_id "$id"
  # The start below runs in the job's own directory, so this script's path
  # has to be absolute.
  self=$0
  case "$self" in
    /*) ;;
    */*) self=$PWD/${self} ;;
    *) self=$(command -v ob-process 2>/dev/null || echo "$PWD/$self") ;;
  esac
  # Re-run a job's exact stored command where it ran, as a NEW job that
  # records what it relaunches (#288/#291). Works for a job the desktop
  # restart killed, one that finished, and one that was stopped — any whose
  # launch record this image kept. Refuses a job still running, and one
  # already relaunched (unless --force).
  sweep_registry
  REG="$REG" OB_ID="$id" OB_SELF="$self" OB_FORCE="$force" python3 - <<'PY'
import json, os, subprocess, sys

reg = os.environ["REG"]
job_id = os.environ["OB_ID"]
force = os.environ.get("OB_FORCE") == "1"


def read_json(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except Exception:
        return None


def write_json(path, row):
    with open(path, "w") as fh:
        json.dump(row, fh)


def refuse(code, error, **extra):
    print(
        json.dumps(
            {
                "ok": False,
                "id": job_id,
                "relaunched": False,
                "code": code,
                "error": error,
                **extra,
            }
        )
    )
    raise SystemExit(1)


# The sweep ran first, so a row that is still here belongs to a live job.
if os.path.exists(os.path.join(reg, f"{job_id}.json")):
    refuse(
        "still_registered",
        f"job {job_id} is still running — stop it before relaunching",
    )
marker_path = os.path.join(reg, "finished", f"{job_id}.json")
marker = read_json(marker_path)
if not isinstance(marker, dict):
    refuse(
        "not_found",
        f"no finished job {job_id}: never started here, or its record is "
        "older than a week",
    )
if marker.get("relaunchedBy") and not force:
    refuse(
        "already_relaunched",
        f"job {job_id} was already relaunched as {marker['relaunchedBy']} — "
        "relaunch that one, or pass --force",
        relaunchedAs=marker["relaunchedBy"],
    )
argv = marker.get("argv")
if not isinstance(argv, list) or not argv:
    refuse(
        "no_launch_record",
        f"no launch record for {job_id} (it was started before this image "
        "kept one) — start it again with ob-process start",
    )
name = marker.get("name") or "relaunched"
cwd = marker.get("cwd") or os.getcwd()
if not os.path.isdir(cwd):
    refuse("cwd_missing", f"the job's working directory no longer exists: {cwd}")
# The job's --env assignments ride the launch record too (#392), replayed
# for `start`, which checks each again. A record whose environment cannot
# be read as one is refused, never run with part of it missing.
env = marker.get("env")
if env is None:
    env = {}
if not isinstance(env, dict) or not all(
    isinstance(key, str) and isinstance(value, str) for key, value in env.items()
):
    refuse(
        "no_launch_record",
        f"the launch record for {job_id} holds an environment that cannot be "
        "read — start it again with ob-process start",
    )
replay = [part for key, value in env.items() for part in ("--env", f"{key}={value}")]
proc = subprocess.run(
    [
        "sh",
        os.environ["OB_SELF"],
        "start",
        "--name",
        name,
        "--session",
        marker.get("session") or "unknown",
        *replay,
        "--",
        *argv,
    ],
    cwd=cwd,
    # The tag tells `start` to record what the new job relaunches; `start`
    # keeps it out of the job's own environment.
    env={**os.environ, "OB_RELAUNCH_OF": job_id},
    capture_output=True,
    text=True,
)
try:
    receipt = json.loads(proc.stdout.strip().splitlines()[-1])
except Exception:
    receipt = {}
if proc.returncode != 0 or not receipt.get("id"):
    lines = proc.stderr.strip().splitlines()
    print(
        json.dumps(
            {
                "ok": False,
                "id": job_id,
                "relaunched": False,
                "code": "start_failed",
                "error": (lines[-1] if lines else "the start failed")[:300],
            }
        )
    )
    if lines:
        print("\n".join(lines[-5:]), file=sys.stderr)
    raise SystemExit(1)
new_id = receipt["id"]
# Retire the tombstone: the job lives on under the new id.
marker["relaunchedBy"] = new_id
try:
    write_json(marker_path, marker)
except OSError:
    pass
print(
    json.dumps(
        {
            "ok": True,
            "id": new_id,
            "relaunchOf": job_id,
            "name": name,
            "relaunched": True,
        }
    )
)
PY
  # The heredoc's status is the verdict's (0 relaunched, 1 refused).
  exit $?
fi

usage
