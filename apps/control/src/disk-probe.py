"""Run inside a disposable, read-only helper. Never traverse desktop content."""
import json
import os
import stat
import sys


def require(ok):
    if not ok:
        raise ValueError("unverified desktop disk")


def probe(owner, gib):
    mounts = {}
    with open("/proc/self/mountinfo", encoding="utf8") as table:
        for line in table:
            spec, info = line.split(" - ", 1)
            fields = spec.split()
            target = fields[4]
            if target == "/disk" or target.startswith(("/disk/", "/check/")):
                require(target not in mounts and "ro" in fields[5].split(","))
                mounts[target] = (fields[2], fields[3], info.split()[0])

    # A bind of a subdirectory on the host drive is not a dedicated disk.
    device, root, kind = mounts["/disk"]
    require(root == "/" and kind == "ext4")
    with open("/sys/dev/block/" + device + "/size", encoding="ascii") as size:
        require(int(size.read()) * 512 == int(gib) * 1024**3)
    marker = "/disk/.open-bot-owner"
    attr = os.lstat(marker)
    require(stat.S_ISREG(attr.st_mode) and attr.st_uid == 0 and attr.st_size < 256)
    with open(marker, encoding="ascii") as f:
        require(f.read() == owner + "\n")
    require(len(mounts) == 5)
    for role in ("home", "local", "viking", "x11"):
        path = "/check/" + role
        require(mounts[path] == (device, "/" + role, kind))
        require(stat.S_ISDIR(os.lstat("/disk/" + role).st_mode))
        require(os.path.samefile(path, "/disk/" + role))
    fs = os.statvfs("/disk")
    capacity = fs.f_blocks * fs.f_frsize
    require(0 < capacity <= int(gib) * 1024**3)
    print(json.dumps(dict(capacity=capacity, used=capacity - fs.f_bavail * fs.f_frsize,
                          device=device, full=fs.f_favail == 0 or fs.f_bavail == 0)))


if __name__ == "__main__":
    probe(*sys.argv[1:])
