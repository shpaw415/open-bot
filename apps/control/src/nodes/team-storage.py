"""Forced-command probe inside a disposable Linux container. No user paths."""
import errno
import fcntl
import os
from pathlib import Path
import re
import signal
import stat
import sys

ROOT = Path("/project")
BACKUP = Path("/backup")


def require(condition):
    if not condition:
        raise RuntimeError("storage probe failed")


def check_mount(path, readonly):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode))
    require((info.st_uid, info.st_gid) == (1000, 1000))
    require(stat.S_IMODE(info.st_mode) == 0o700)
    with open("/proc/self/mountinfo", encoding="ascii", errors="replace") as mounts:
        require(sum(line.split()[4] == str(path) for line in mounts) == 1)
    require(bool(os.statvfs(path).f_flag & os.ST_RDONLY) == readonly)
    require(next(path.iterdir(), None) is None)


def absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return
    raise RuntimeError("unexpected entry")


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create(path, data):
    with path.open("xb") as handle:
        require(handle.write(data) == len(data))
        handle.flush()
        os.fsync(handle.fileno())


def existing(path, writable=False):
    fd = os.open(path, os.O_NOFOLLOW | os.O_NONBLOCK |
                 (os.O_RDWR if writable else os.O_RDONLY))
    info = os.fstat(fd)
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    require((info.st_uid, info.st_gid) == (1000, 1000))
    require(stat.S_IMODE(info.st_mode) == 0o600)
    return os.fdopen(fd, "r+b" if writable else "rb")


def read(path):
    with existing(path) as handle:
        return handle.read(128)


def locks(root, blocked=False):
    # Exercise each primitive on a separate inode. They can interact on NFS.
    handles = []
    for name, lock in [("flock", fcntl.flock), ("posix", fcntl.lockf)]:
        handle = existing(root / name, True)
        try:
            lock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            require(blocked and error.errno in (errno.EAGAIN, errno.EACCES))
            handle.close()
        else:
            require(not blocked)
            handles.append(handle)
    return handles


def release(handles):
    for handle in handles:
        handle.close()


def run(role):
    signal.alarm(90)
    os.umask(0o077)
    require((os.geteuid(), os.getegid()) == (1000, 1000))
    first = sys.stdin.buffer.readline(80)
    require(re.fullmatch(rb"ready [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\n", first))
    nonce = first[6:-1].decode("ascii")
    root = ROOT / ("ob-probe-" + nonce)
    backup = BACKUP / ("ob-snapshot-" + nonce)
    document = root / "document"
    original, changed, published = [f"{nonce}-{n}".encode() for n in range(3)]

    def wait(phase):
        require(sys.stdin.buffer.readline(80) == f"{phase} {nonce}\n".encode())

    def done(phase):
        print(role, phase, nonce, flush=True)

    def replace(data):
        stage = root / "stage"
        create(stage, data)
        os.replace(stage, document)
        sync_dir(root)

    check_mount(ROOT, role == "viewer")
    if role == "source":
        check_mount(BACKUP, False)
        require(not ROOT.samefile(BACKUP))
    done("ready")

    if role == "source":
        wait("create")
        root.mkdir()
        sync_dir(ROOT)
        for name in ("flock", "posix"):
            create(root / name, b"")
        held = locks(root)
        create(document, original)
        sync_dir(root)
        create(backup, read(document))
        sync_dir(BACKUP)
        absent(ROOT / backup.name)
        done("create")
        wait("replace")
        replace(changed)
        release(held)
        done("replace")
        wait("contend")
        require(read(document) == published)
        locks(root, blocked=True)
        done("contend")
        wait("restore")
        held = locks(root)
        snapshot = read(backup)
        require(snapshot == original)
        replace(snapshot)
        release(held)
        done("restore")
        wait("remove")
        require(read(document) == original)
        for item in (document, root / "flock", root / "posix"):
            item.unlink()
        root.rmdir()
        backup.unlink()
        sync_dir(ROOT)
        sync_dir(BACKUP)
        done("remove")
    else:
        if role == "peer":
            wait("contend")
            absent(ROOT / backup.name)
            locks(root, blocked=True)
            with existing(document) as old:
                done("contend")
                wait("publish")
                held = locks(root)
                require(old.read(128) == original and read(document) == changed)
                replace(published)
                done("publish")
            wait("release")
            release(held)
            done("release")
        else:
            wait("inspect")
            absent(ROOT / backup.name)
            require(read(document) == original)
            try:
                fd = os.open(document, os.O_WRONLY | os.O_NOFOLLOW)
            except OSError as error:
                require(error.errno == errno.EROFS)
            else:
                os.close(fd)
                raise RuntimeError("writable viewer")
            done("inspect")
            wait("published")
            require(read(document) == published)
            done("published")
        wait("restored")
        require(read(document) == original)
        done("restored")
        wait("removed")
        absent(root)
        done("removed")
    require(sys.stdin.buffer.read(1) == b"")


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 2 and sys.argv[1] in ("source", "peer", "viewer"))
        run(sys.argv[1])
    except Exception:
        sys.exit(1)
