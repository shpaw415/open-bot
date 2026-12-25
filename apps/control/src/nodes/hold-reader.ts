// Read-only, unprivileged Linux probe. Guest markers can veto an operator
// grant, but cannot establish one. Pin the first snapshot for this stream.
export const holdReader = String.raw`
import os, re, signal, stat, sys

def marker(path, expected):
    fd = os.open("/", os.O_PATH | os.O_DIRECTORY)
    try:
        parts = path.split("/")
        for part in parts[:-1]:
            parent = fd
            fd = os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            os.close(parent)
        parent = fd
        fd = os.open(parts[-1], os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
        os.close(parent)
        info = os.fstat(fd)
        if info.st_nlink != 1:
            sys.exit(1)
        if expected is None:
            if not stat.S_ISSOCK(info.st_mode):
                sys.exit(1)
        else:
            if not stat.S_ISREG(info.st_mode) or info.st_size != len(expected):
                sys.exit(1)
            if expected:
                with open(f"/proc/self/fd/{fd}", "rb", buffering=0) as stream:
                    if stream.read(len(expected) + 1) != expected:
                        sys.exit(1)
        return info.st_dev, info.st_ino, info.st_ctime_ns
    finally:
        os.close(fd)

signal.alarm(15)
print(sys.argv[1], flush=True)
match = re.fullmatch(rb"(ses_[a-zA-Z0-9_-]{1,124}) ([2-9])\n", sys.stdin.buffer.readline(132))
if not match:
    sys.exit(1)
thread, display = (part.decode("ascii") for part in match.groups())
vnc = "home/agent/.open-bot/vnc/" + thread
initial = None
while True:
    signal.alarm(6)
    challenge = sys.stdin.buffer.read(16)
    if len(challenge) != 16:
        sys.exit(1)
    current = (
        marker(vnc + ".hold", b""),
        marker(vnc, f"computer::590{display}\n".encode()),
        marker(f"run/open-bot/screens/{thread}/display", f"{display}\n".encode()),
        marker("tmp/.X11-unix/X" + display, None),
    )
    if initial is not None and initial != current:
        sys.exit(1)
    initial = current
    sys.stdout.buffer.write(challenge)
    sys.stdout.buffer.flush()
`
