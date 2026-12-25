import { MAX_JOIN_BYTES, MAX_JOIN_FILES } from "../join-file"

// Stage the whole batch in unnamed inodes. Publish only complete, verified
// files with no replacement. A lost connection after commit needs inspection.
export const uploadWriter = String.raw`
import hashlib, json, os, re, signal, sys
signal.alarm(30)
print(sys.argv[1], flush=True)
source = sys.stdin.buffer
line = source.readline(4097)
if not line.endswith(b"\n") or len(line) > 4096:
    sys.exit(1)
batch = json.loads(line)
if type(batch) is not list or not 1 <= len(batch) <= ${MAX_JOIN_FILES}:
    sys.exit(1)
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
parent = os.open("/", flags)
for part in ("home", "agent", "workspace", "uploads"):
    child = os.open(part, flags, dir_fd=parent)
    os.close(parent)
    parent = child
pending = {}
remaining = ${MAX_JOIN_BYTES}
for name, size, digest in batch:
    if not re.fullmatch(r"[a-f0-9]{16}-[a-zA-Z0-9_ ()\[\].-]{1,80}", name) or name in pending:
        sys.exit(1)
    if type(size) is not int or not 0 < size <= remaining:
        sys.exit(1)
    remaining -= size
    data = source.read(size)
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        sys.exit(1)
    fd = os.open(".", os.O_TMPFILE | os.O_WRONLY, 0o600, dir_fd=parent)
    with os.fdopen(fd, "wb", closefd=False) as file:
        file.write(data)
    os.fsync(fd)
    pending[name] = fd
if source.read(1) != b"!":
    sys.exit(1)
for name, fd in pending.items():
    os.link("/proc/self/fd/" + str(fd), name, dst_dir_fd=parent, follow_symlinks=True)
os.fsync(parent)
print("OK", flush=True)
`
