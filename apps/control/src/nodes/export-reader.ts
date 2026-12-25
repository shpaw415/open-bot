// One read per forced SSH connection. The fixed reader runs without a shell,
// site imports or application credentials. Only the relative name goes over
// stdin. The controller verifies the approved digest before serving any bytes.
export const exportLimit = 25 * 1024 * 1024
export const exportRoot = "/home/agent/workspace/exports/"

export const exportReader = String.raw`
import os, signal, stat, sys
signal.alarm(30)
print(sys.argv[1], flush=True)
line = sys.stdin.buffer.readline(4097)
if not line.endswith(b"\n") or len(line) > 4096:
    sys.exit(1)
name = line[:-1].decode("utf-8")
parts = name.split("/")
if any(not p or p.startswith(".") or "\\" in p or not p.isprintable() for p in parts):
    sys.exit(1)
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
parent = os.open("/", flags | os.O_DIRECTORY)
for part in "${exportRoot}".strip("/").split("/") + parts[:-1]:
    child = os.open(part, flags | os.O_DIRECTORY, dir_fd=parent)
    os.close(parent)
    parent = child
fd = os.open(parts[-1], flags, dir_fd=parent)
info = os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= ${exportLimit}:
    sys.exit(1)
sys.stdout.buffer.write(info.st_size.to_bytes(4, "big"))
remaining = info.st_size
while remaining:
    block = os.read(fd, min(65536, remaining))
    if not block:
        sys.exit(1)
    sys.stdout.buffer.write(block)
    remaining -= len(block)
if os.read(fd, 1) or os.fstat(fd).st_ctime_ns != info.st_ctime_ns:
    sys.exit(1)
`
