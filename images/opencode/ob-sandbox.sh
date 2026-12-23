#!/bin/sh
# ob-sandbox — run one command offline, with the source tree read-only.
#
# The supported way to execute untrusted or hostile-review code on this
# desktop (#12/#56, #286). Bubblewrap cannot pivot_root in this container, so
# this builds the box from util-linux namespaces instead (the desktop carries
# SYS_ADMIN, which `unshare` needs and bwrap cannot use here):
#   - fresh network namespace: all down by default, private lo on opt-in
#   - fresh mount + IPC + PID namespaces with a private /proc, children killed
#     with the parent
#   - the working directory bind-mounted read-only at $BASE/src
#   - one size-capped tmpfs for the work tree (also HOME) and a private /tmp
#   - wall-clock timeout plus process/file-size ulimits
#   - the command itself runs in a child user namespace: the mounts above were
#     created by the privileged setup, and a user namespace locks the flags of
#     every mount that exists when it is created. The command cannot remount
#     the source read-write, holds no capability in the desktop's own
#     namespaces (no setns back, no writes to the agent's files, no signals to
#     other processes), and its root only covers uid 0.
# Creating those namespaces needs root, which the agent user does not have
# (`unshare` answers EPERM), so the script re-executes itself through the
# desktop's passwordless sudo. When no privilege path exists it refuses with
# exit 3 and a `confinement_unverified` receipt instead of running the code
# unconfined.
# `check` proves the box on this machine before anything trusts it: egress
# and DNS must fail, a source write and a read-write remount must fail, a
# write to the agent's home must fail, /proc must show only the box, and a
# work write must succeed.
# Limits, by design of this container: root-owned system paths (/usr, /etc,
# /opt) outside /usr/bin and /opt/open-bot stay writable, and files of other
# users that are not world-readable are unreadable. Hostile code belongs in a
# sandbox thread.
set -eu

usage() {
  echo "usage: ob-sandbox check [--loopback]" >&2
  echo "       ob-sandbox run [--loopback] [--timeout SECONDS] [--mem MB] [--copy] -- CMD [ARG...]" >&2
  echo "Runs CMD offline in a scratch dir (\$OB_SANDBOX_WORK; sources read-only at \$OB_SANDBOX_SRC); --copy seeds work with a writable copy of the cwd." >&2
  echo "Exit: 0 ran, 1 command failed, 2 usage, 3 confinement could not be established (nothing ran), 124 timed out." >&2
  exit 2
}

verb="${1:-}"
case "$verb" in
  check | run) ;;
  *) usage ;;
esac
shift

diagnostics() {
  uid=$(id -u 2>/dev/null || echo "?")
  maxns=$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo "?")
  capeff=$(awk '/^CapEff/ { print $2 }' /proc/self/status 2>/dev/null || true)
  nnp=$(awk '/^NoNewPrivs/ { print $2 }' /proc/self/status 2>/dev/null || true)
  seccomp=$(awk '/^Seccomp:/ { print $2 }' /proc/self/status 2>/dev/null || true)
  version=$(unshare --version 2>/dev/null | head -n 1 | tr -d '"' || true)
  sudook=no
  sudo -n true 2>/dev/null && sudook=yes || true
  printf '{"uid":"%s","maxUserNamespaces":"%s","capEff":"%s","noNewPrivs":"%s","seccomp":"%s","unshare":"%s","sudoNopasswd":"%s"}' \
    "$uid" "$maxns" "${capeff:-?}" "${nnp:-?}" "${seccomp:-?}" "${version:-?}" "$sudook"
}

# Exit 3: nothing ran. The caller reports "confinement unverified" and stays
# source-only; improvising a weaker box is never the caller's call.
unverified() {
  printf '{"ok":false,"tool":"ob-sandbox","state":"confinement_unverified","reason":"%s","message":"%s","diagnostics":%s,"next":"Do not run the code unconfined and do not improvise a weaker box. Say confinement is unverified in the reply and stay source-only; hostile code belongs in a sandbox thread (ob-thread start --sandbox PROFILE)."}\n' \
    "$1" "$2" "$(diagnostics)"
  exit 3
}

# The namespaces need root. The agent user has none, and the error it gets
# from unshare is a bare EPERM that names no remedy: re-exec through the
# desktop's passwordless sudo, keeping the caller's PATH and HOME so the
# command resolves the same tools. A dry run never needs privileges.
if [ "$(id -u)" != "0" ] && [ "${OB_SANDBOX_ELEVATED:-}" != "1" ] \
  && [ "${OB_SANDBOX_DRYRUN:-}" != "1" ] && [ "${OB_SANDBOX_NO_ELEVATE:-}" != "1" ] \
  && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  self=$0
  case "$self" in
    */*) ;;
    *) self=$(command -v -- "$self" 2>/dev/null || echo "$self") ;;
  esac
  exec sudo -n env OB_SANDBOX_ELEVATED=1 PATH="$PATH" HOME="$HOME" \
    NODE_PATH="${NODE_PATH:-/opt/open-bot/node_modules}" \
    ${LANG:+LANG="$LANG"} "$self" "$verb" "$@"
fi

timeout_s=120
mem_mb=1024
copy=0
loopback=0
if [ "$verb" = check ]; then
  case "$#:${1:-}" in 0:) ;; 1:--loopback) loopback=1; shift ;; *) usage ;; esac
fi
if [ "$verb" = "run" ]; then
  while [ $# -gt 0 ]; do
    case "$1" in
      --) shift; break ;;
      --timeout)
        [ $# -ge 2 ] || usage
        timeout_s="$2"; shift 2 ;;
      --mem)
        [ $# -ge 2 ] || usage
        mem_mb="$2"; shift 2 ;;
      --copy) copy=1; shift ;;
      --loopback) loopback=1; shift ;;
      *) break ;;
    esac
  done
  [ $# -ge 1 ] || usage
fi
case "$timeout_s" in '' | *[!0-9]*) usage ;; esac
case "$mem_mb" in '' | *[!0-9]*) usage ;; esac
[ "$timeout_s" -ge 1 ] && [ "$timeout_s" -le 1800 ] || usage
[ "$mem_mb" -ge 64 ] && [ "$mem_mb" -le 8192 ] || usage

src=$(pwd -P)
# Keep the source mount and command-start marker visible when /tmp is
# covered inside the box. A dry run needs no writable system directory.
base=/run/.ob-sandbox.XXXXXX

# A dry run only prints the command: it needs neither privileges nor tools.
if [ "${OB_SANDBOX_DRYRUN:-}" = "1" ]; then
  printf 'timeout %s unshare --net --ipc --mount --pid --fork --mount-proc --kill-child sh -c <inner> sandbox %s %s %s %s --' \
    "$timeout_s" "$base" "$src" "$mem_mb" "$copy"
  for arg in "$@"; do printf ' %s' "$arg"; done
  if [ "$loopback" = 1 ]; then printf ' (private loopback)'; fi
  printf '\n'
  exit 0
fi

command -v unshare >/dev/null 2>&1 || unverified "tool_missing" "unshare is not available on this desktop, so no namespace box can be built."
command -v timeout >/dev/null 2>&1 || unverified "tool_missing" "timeout is not available on this desktop, so no bounded box can be built."
[ "$(id -u)" = "0" ] || unverified "namespaces_refused" "Creating network, mount and PID namespaces needs root; this user has none and passwordless sudo is not available, so the code cannot be confined here."
# The child user namespace is what locks the read-only source: refuse before
# running anything if this kernel or security profile denies it.
unshare --user --map-root-user true 2>/dev/null || unverified "user_namespace_refused" "This desktop refuses to create a user namespace, so the read-only source cannot be locked for the command."

base=$(mktemp -d "$base") || unverified "scratch_unavailable" "Cannot create the sandbox staging directory in /run."
trap 'rm -rf "$base"' EXIT HUP INT TERM
mkdir "$base/src" "$base/scratch" || unverified "scratch_unavailable" "Cannot prepare sandbox mount points."

if [ "$verb" = "check" ]; then
  set -- python3 -c '
import os, socket, subprocess, sys, tempfile
src_file, work_file, src_dir = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    open(src_file, "w").close()
    print("FAIL: source tree is writable"); sys.exit(1)
except OSError:
    pass
if subprocess.run(["mount", "-o", "remount,rw,bind", src_dir], capture_output=True).returncode == 0:
    print("FAIL: the read-only source can be remounted read-write"); sys.exit(1)
try:
    open("/home/agent/.ob-sandbox-probe", "w").close()
    os.unlink("/home/agent/.ob-sandbox-probe")
    print("FAIL: the agent home is writable from the box"); sys.exit(1)
except OSError:
    pass
if os.path.isdir("/opt/open-bot"):
    try:
        open("/opt/open-bot/.ob-sandbox-probe", "w").close()
        os.unlink("/opt/open-bot/.ob-sandbox-probe")
        print("FAIL: /opt/open-bot is writable from the box"); sys.exit(1)
    except OSError:
        pass
procs = [name for name in os.listdir("/proc") if name.isdigit()]
if len(procs) > 16:
    print(f"FAIL: {len(procs)} processes are visible — /proc is not private"); sys.exit(1)
try:
    with open(work_file, "w") as fh: fh.write("ok")
    if os.stat("/tmp/opencode").st_dev != os.stat(work_file).st_dev:
        sys.exit("FAIL: /tmp/opencode is outside the scratch filesystem")
    with tempfile.TemporaryDirectory(dir="/tmp/opencode"):
        pass
except OSError as e:
    print(f"FAIL: scratch dir not writable: {e}"); sys.exit(1)
try:
    socket.create_connection(("1.1.1.1", 53), timeout=3)
    print("FAIL: TCP egress succeeded"); sys.exit(1)
except OSError:
    pass
try:
    socket.getaddrinfo("example.com", 443)
    print("FAIL: DNS resolution succeeded"); sys.exit(1)
except OSError:
    pass
print("sandbox-ok")
' "$base/src/.sandbox-probe" "$base/scratch/work/.sandbox-probe" "$base/src"
fi

# Create the network in a temporary user namespace so the desktop never
# needs NET_ADMIN. Drop authority over it before executing the command.
probe='
import fcntl, socket, struct, sys
if socket.if_nameindex() != [(1, "lo")]:
    sys.exit("unexpected interfaces in private network")
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as ctl:
    # Linux SIOCSIFFLAGS / IFF_UP
    fcntl.ioctl(ctl, 0x8914, struct.pack("16sH22x", b"lo", 1))
with socket.socket() as listener:
    listener.settimeout(2)
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    if sys.argv[1] == "check": print("loopback bind=ok", flush=True)
    with socket.create_connection(listener.getsockname(), timeout=2) as client:
        with listener.accept()[0] as peer:
            peer.settimeout(2)
            client.sendall(b"x")
            if peer.recv(1) != b"x": sys.exit("loopback transfer failed")
    if sys.argv[1] == "check": print("loopback connect=ok")
'

# The inner setup runs inside the new namespaces. Everything user-supplied
# arrives as positional parameters, never interpolated into this script.
inner='
set -eu
base=$1; src=$2; mem_mb=$3; copy=$4
loopback=$5; probe=$6; verb=$7; child=$8
shift 8
mount --make-rprivate /
# Mapped root owns system files. Lock the launcher directory against both
# edits and replacement before the child user namespace is created.
mount --bind /usr/bin /usr/bin
mount -o remount,ro,bind /usr/bin
if [ -d /usr/local ]; then
  mount --bind /usr/local /usr/local
  mount -o remount,ro,bind /usr/local
fi
if [ -d /opt/open-bot ]; then
  mount --bind /opt/open-bot /opt/open-bot
  mount -o remount,ro,bind /opt/open-bot
fi
mount --bind "$src" "$base/src"
mount -o remount,ro,bind "$base/src"
if [ -d /home/agent ]; then
  mount -t tmpfs -o size=1m,ro tmpfs /home/agent
fi
# The source may itself be staged under /tmp. Pin it above before hiding
# desktop files. Keep temporary files outside the copy but on the same quota.
mount -t tmpfs -o "size=${mem_mb}m" tmpfs "$base/scratch"
mkdir -m 700 "$base/scratch/work" "$base/scratch/tmp"
mkdir -m 700 "$base/scratch/tmp/opencode"
mount --bind "$base/scratch/tmp" /tmp
if [ "$copy" = "1" ]; then
  cp -a "$base/src/." "$base/scratch/work/"
  # The copy is the writable tree: owned by the only uid the command is root
  # over, so existing files can be modified, not just new ones created.
  chown -R 0:0 "$base/scratch/work"
fi
# The command runs in a child user namespace. The mounts above already exist
# when it is created, so their flags are locked: the read-only source cannot
# be remounted, and the command has no capability in the desktop namespaces.
set -- unshare --user --map-root-user sh -ec "$child" sandbox "$base" "$@"
if [ "$loopback" = 1 ]; then
  exec unshare --user --map-root-user --net sh -ec "
    python3 -I -c \"\$1\" \"\$2\"
    shift 2
    exec \"\$@\"
  " setup "$probe" "$verb" "$@"
fi
exec "$@"
'
child='
  base=$1
  touch "$base/.started"
  export HOME="$base/scratch/work" TMPDIR="$base/scratch/work" OB_SANDBOX_SRC="$base/src" OB_SANDBOX_WORK="$base/scratch/work"
  cd "$base/scratch/work"
  ulimit -u 512 2>/dev/null || true
  ulimit -f 1048576 2>/dev/null || true
  shift
  exec "$@"
'

status=0
timeout --foreground "$timeout_s" \
  unshare --net --ipc --mount --pid --fork --mount-proc --kill-child \
  sh -c "$inner" sandbox "$base" "$src" "$mem_mb" "$copy" "$loopback" "$probe" "$verb" "$child" "$@" || status=$?
if [ "$status" -eq 124 ]; then
  echo "ob-sandbox: command timed out after ${timeout_s}s and was killed" >&2
elif [ "$status" -ne 0 ] && [ ! -e "$base/.started" ]; then
  # The command never started: the box itself failed to come up (its own
  # error line is already on stderr).
  unverified "namespaces_refused" "The namespace box could not be created on this desktop, so the code was not run."
fi
exit "$status"
