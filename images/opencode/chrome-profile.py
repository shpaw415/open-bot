"""Local part of a control-issued Chrome binding. No user-facing profile names here.

screen-up/down hold the command, display and session locks, in that order.
The named directory lock is inherited by Chrome's runuser supervisor. A PID
or a ticket alone never authorizes deleting a directory or stopping a process.
"""

import fcntl
import http.client
import json
import os
import pwd
import re
import select
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

HOME = Path("/home/agent")
ROOT = HOME / ".config/open-bot-chrome"
DATA = HOME / ".open-bot"
RUN = Path("/run/open-bot/screens")
GATES = RUN / ".commands"
AGENT = pwd.getpwnam("agent")
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
UUID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")


def require(ok, code="browser_unverified"):
    if not ok:
        sys.exit(code)


def atomic(path, text, mode=0o644):
    tmp = path.with_suffix(".next")
    tmp.write_text(text + "\n")
    tmp.chmod(mode)
    tmp.replace(path)


def user_dir(parent, name):
    fd = os.open(name, DIRECTORY, dir_fd=parent)
    require(os.fstat(fd).st_uid == AGENT.pw_uid, "profile_unavailable")
    return fd


def profile_path(session, key):
    return (
        HOME / ".config/chromium-threads" / session if key == "default" else ROOT / key
    )


def storage(op, key, nonce):
    require(UUID.fullmatch(key) and UUID.fullmatch(nonce), "profile_unavailable")
    # Open every component without following links. No operations below the
    # user data root use a name received from a browser or an owner label.
    config = user_dir(os.open(HOME, DIRECTORY), ".config")
    parent = user_dir(config, ROOT.name)
    trash = ".deleting-" + key + "-" + nonce
    if op != "delete":
        space = os.fstatvfs(parent)
        # Leave room for Chrome's first database writes. ENOSPC after
        # admission is handled by the normal fenced launch failure path.
        require(space.f_bavail * space.f_frsize >= 64 * 1024 * 1024, "profile_storage")
    if op != "prepare":
        lock = os.open(GATES / (key + ".writer"), os.O_CREAT | os.O_RDONLY, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("profile_busy")
    if op == "create":
        try:
            os.mkdir(key, 0o700, dir_fd=parent)
        except FileExistsError:
            pass  # Retry after a lost reply must match the existing nonce.
        else:
            fd = os.open(key, DIRECTORY, dir_fd=parent)
            marker = os.open(
                ".pair", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd
            )
            os.write(marker, nonce.encode())
            os.fsync(marker)
            os.fchown(fd, AGENT.pw_uid, AGENT.pw_gid)
            os.fsync(fd)
            os.fsync(parent)
    name = key
    try:
        folder = user_dir(parent, name)
    except FileNotFoundError:
        require(op == "delete", "profile_unavailable")
        name = trash
        try:
            folder = user_dir(parent, name)
        except FileNotFoundError:
            return  # Already removed.
    require(os.fstat(folder).st_mode & 0o077 == 0, "profile_unavailable")
    try:
        marker = os.open(
            ".pair", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder
        )
        require(os.read(marker, 64) == nonce.encode(), "profile_unavailable")
    except FileNotFoundError:
        # An interrupted recursive removal may already have removed .pair.
        # Only the private trash name binds that retry to the same nonce.
        require(op == "delete" and name == trash, "profile_unavailable")
    if op != "prepare":
        require(not browsers(ROOT / key, children=True), "profile_busy")
    if op == "delete":
        if name == key:
            os.rename(key, trash, src_dir_fd=parent, dst_dir_fd=parent)
            os.fsync(parent)
        require(
            os.path.samestat(
                os.fstat(folder), os.stat(trash, dir_fd=parent, follow_symlinks=False)
            )
        )
        shutil.rmtree(trash, dir_fd=parent)
        os.fsync(parent)


def procs():
    for path in Path("/proc").glob("[0-9]*"):
        try:
            args = (path / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
            yield int(path.name), args
        except (FileNotFoundError, ProcessLookupError):
            continue


def browsers(path, children=False):
    flag = b"--user-data-dir=" + os.fsencode(path)
    return [
        pid
        for pid, args in procs()
        if flag in args
        and os.path.basename(args[0]) in (b"chrome", b"chromium", b"google-chrome")
        and (children or not any(a.startswith(b"--type=") for a in args))
    ]


def started(pid):
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]


def browser(state, *, launching=False):
    path = profile_path(state["session"], state["key"])
    matches = browsers(path)
    # A fork can still carry the browser command line before exec. Only the
    # bounded launch probe can defer this check. Never pick one of several PIDs.
    if not matches or (launching and len(matches) > 1):
        return None
    require(len(matches) == 1)
    pid = matches[0]
    stamp = started(pid)
    if "pid" in state:
        require((pid, stamp) == (state["pid"], state["start"]))
    display = state["display"]
    args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
    require(f"--remote-debugging-port={9222 + display}".encode() in args)
    # Docker root lacks SYS_PTRACE. Read the same-UID browser's environment
    # as the desktop user and never emit it in a command response.
    env = subprocess.check_output(
        ["runuser", "-u", "agent", "--", "cat", f"/proc/{pid}/environ"],
        stderr=subprocess.DEVNULL,
    ).split(b"\0")
    require(b"OB_SCREEN_SESSION=" + state["session"].encode() in env)
    require(f"DISPLAY=:{display}".encode() in env)
    require(started(pid) == stamp)
    return pid, stamp


def cdp(display, route="/json/version"):
    connection = http.client.HTTPConnection("127.0.0.1", 9222 + display, timeout=1)
    try:
        connection.request("GET", route)
        response = connection.getresponse()
        require(response.status == 200)
        return json.loads(response.read(512 * 1024))
    except ConnectionRefusedError:
        return None
    finally:
        connection.close()


def identity(state):
    version = cdp(state["display"])
    if not version:
        return None
    address = version["webSocketDebuggerUrl"]
    require(
        address.startswith(
            f"ws://127.0.0.1:{9222 + state['display']}/devtools/browser/"
        )
    )
    require(address == state.get("address", address))
    return address


def idle(session):
    for suffix in (".login", ".hold"):
        require(not (DATA / "vnc" / (session + suffix)).exists(), "screen_held")
    for file in (DATA / "apps" / session).glob("*.pid"):
        require(not Path("/proc", str(int(file.read_text()))).exists(), "screen_busy")
    record = DATA / "recordings" / session / "current.json"
    if record.exists():
        pid = int(json.loads(record.read_text())["pid"])
        require(not Path("/proc", str(pid)).exists(), "screen_busy")


def stop(state):
    display = state["display"]
    found = browser(state)
    if found:
        pid, stamp = found
        address = identity(state)
        require(address and started(pid) == stamp)
        subprocess.run(
            [
                "runuser",
                "-u",
                "agent",
                "--",
                "bun",
                "--no-env-file",
                "/opt/open-bot/close-screen-browser.ts",
                address,
            ],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
    for _ in range(80):
        if not browsers(profile_path(state["session"], state["key"]), children=True):
            break
        time.sleep(0.1)
    else:
        sys.exit("browser_unverified")
    require(cdp(display) is None)


def reset_artifacts(session, display):
    # Includes lazy recorders, which have no screen-up pidfile.
    waiting = []
    for pid, args in procs():
        if (
            args[1:] == [b"/opt/open-bot/nav/devtools.ts", session.encode()]
            and os.path.basename(args[0]) == b"bun"
        ):
            try:
                handle = os.pidfd_open(pid)
                if (
                    Path(f"/proc/{pid}/cmdline").read_bytes().rstrip(b"\0").split(b"\0")
                    == args
                ):
                    signal.pidfd_send_signal(handle, signal.SIGTERM)
                    waiting.append(handle)
            except (FileNotFoundError, ProcessLookupError):
                continue
    for handle in waiting:
        require(select.select([handle], [], [], 2)[0])
    # Remove only as agent. Do not follow a replaced home subtree as root.
    subprocess.run(
        [
            "runuser",
            "-u",
            "agent",
            "--",
            "rm",
            "-rf",
            "--",
            DATA / "devtools" / session,
            DATA / "cdp" / (session + ".tab"),
            DATA / "cdp" / (session + ".epoch"),
            DATA / f"capture-{9222 + display}.json",
        ],
        check=True,
        stderr=subprocess.DEVNULL,
    )


def ticket(state):
    return " ".join(
        str(state[k]) for k in ("epoch", "phase", "pid", "start", "display")
    )


def main(op, session, *args):
    GATES.mkdir(parents=True, exist_ok=True)
    if op in ("check", "create", "delete"):
        storage(op, session, *args)
        return "ok"
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session), "stale_binding")
    gate = GATES / (session + ".ticket")
    record = GATES / (session + ".json")
    if op in ("publish", "idle", "status", "empty"):
        lock = os.open(GATES / (session + ".lock"), os.O_CREAT | os.O_RDONLY, 0o644)
        try:
            fcntl.flock(
                lock,
                (fcntl.LOCK_EX if op == "publish" else fcntl.LOCK_SH) | fcntl.LOCK_NB,
            )
        except BlockingIOError:
            sys.exit("screen_busy")
    old = json.loads(record.read_text()) if record.exists() else None
    if op == "idle":
        idle(session)
        return "ok"
    if op == "prepare":
        display = int(args[0])
        require(2 <= display <= 9)
        key, nonce, epoch, *reservation = args[1:] or ["default", "none", "legacy"]
        switch = os.environ.get("OB_CHROME_SWITCH") == "1"
        require(
            epoch == "legacy" and len(args) == 1 or UUID.fullmatch(epoch),
            "stale_binding",
        )
        require(
            not reservation or len(reservation) == 1 and UUID.fullmatch(reservation[0]), "stale_binding"
        )
        if key != "default":
            storage("prepare", key, nonce)
        else:
            require(nonce == "none")
        target = {
            "session": session,
            "key": key,
            "display": display,
            "epoch": epoch,
            "phase": "pending" if reservation or switch else "ready",
        }
        if old:
            if not switch:
                if browser(old):
                    require(
                        old["key"] == key
                        and old["display"] == display
                        and identity(old),
                        "stale_binding",
                    )
                    require(
                        old["epoch"] == epoch
                        and (not reservation or old["phase"] == "pending"),
                        "stale_binding",
                    )
                    require(gate.read_text().strip() == ticket(old), "stale_binding")
                    return "reuse"
                require(
                    old["phase"] == "ready"
                    and (
                        epoch != "legacy"
                        and epoch != old["epoch"]
                        or epoch == old["epoch"] == "legacy"
                    ),
                    "stale_binding",
                )
        elif switch:
            sys.exit("stale_binding")
        elif gate.exists():
            previous = gate.read_text().strip()
            require(
                previous == "stopped" or previous == "enrolled" and epoch != "legacy",
                "stale_binding",
            )
        if switch:
            idle(session)
            require(
                old["display"] == display and old["epoch"] != epoch, "stale_binding"
            )
        if key != "default" and (not old or key != old["key"]):
            require(not browsers(ROOT / key, children=True), "profile_busy")
            writer_lock()
        atomic(gate, "blocked")
        if old:
            stop(old)
            if old["key"] == "default" and switch:
                subprocess.run(
                    ["/opt/open-bot/sync-chromium.sh", "push", session], check=True
                )
        if key != "default" and old and old["key"] == key:
            writer_lock(after_stop=True)
        require(not browsers(profile_path(session, key), children=True), "profile_busy")
        require(cdp(display) is None)
        reset_artifacts(session, display)
        atomic(record, json.dumps(target), 0o600)
        return "start"
    if op == "down":
        if args:
            require(
                old
                and (
                    old["epoch"] == args[0]
                    or args[0] == "crashed"
                    and not browser(old)
                    and cdp(old["display"]) is None
                ),
                "stale_binding",
            )
            if len(args) == 1:
                idle(session)
        if old:
            atomic(gate, "blocked")
            stop(old)
            reset_artifacts(session, old["display"])
            record.unlink()
            atomic(gate, "enrolled" if old["epoch"] != "legacy" else "stopped")
        return "named" if old and old["key"] != "default" else "default"
    if not old:
        require(
            not gate.exists() or gate.read_text().strip() in ("stopped", "enrolled")
        )
        require(not (RUN / session / "display").exists(), "browser_unverified")
        require(op == "status", "stale_binding")
        return "absent"
    if op == "finish":
        for _ in range(100):
            found = browser(old, launching=True)
            address = identity(old) if found else None
            if address:
                old["pid"], old["start"] = found
                old["address"] = address
                atomic(record, json.dumps(old), 0o600)
                atomic(gate, ticket(old))
                return "ok"
            time.sleep(0.1)
        sys.exit("browser_unverified")
    if not browser(old):
        require(op == "status" and cdp(old["display"]) is None)
        return "crashed"
    require(identity(old))
    issued = gate.read_text().strip()
    # A restart between the two atomic writes in publish leaves the old
    # pending ticket in force. Only the same browser and epoch can retry.
    if op in ("status", "publish") and old["phase"] == "ready":
        pending = {**old, "phase": "pending"}
        if issued == ticket(pending):
            old = pending
    require(issued == ticket(old))
    if op == "status":
        if args == ("--phase",) and old["phase"] == "pending":
            return "pending:" + old["epoch"]
        return old["epoch"]
    require(args == (old["epoch"],), "stale_binding")
    if op == "publish":
        old["phase"] = "ready"
        atomic(record, json.dumps(old), 0o600)
        atomic(gate, ticket(old))
        return "ok"
    if op == "empty":
        tabs = [t for t in cdp(old["display"], "/json/list") if t.get("type") == "page"]
        return (
            "empty"
            if len(tabs) == 1 and tabs[0].get("url") == "about:blank"
            else "unknown"
        )
    sys.exit("stale_binding")


def writer_lock(*, after_stop=False):
    # runuser holds the writer lease until it reaps Chrome. Only wait after
    # stop() proved this same profile's browser and its children have exited.
    deadline = time.monotonic() + (1 if after_stop else 0)
    while True:
        try:
            fcntl.flock(5, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                sys.exit("profile_busy")
            time.sleep(0.05)


if __name__ == "__main__":
    try:
        print(main(*sys.argv[1:]))
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        IndexError,
        subprocess.SubprocessError,
        http.client.HTTPException,
    ):
        sys.exit(
            "profile_unavailable"
            if sys.argv[1:2] in (["check"], ["create"], ["delete"])
            else "browser_unverified"
        )
