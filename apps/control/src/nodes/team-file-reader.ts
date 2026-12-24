import { PROJECT_VOLUME_PREFIX } from "../../../../packages/team-projects"
import { SHARED_PROJECTS_ROOT } from "../projects"
import { unavailable } from "./protocol"
import { dockerCLI, dockerEnv } from "./supervisor"
import { fileLimit, matchesFile } from "./team-files"
import type { TeamGrant } from "./team-grant"

// Run in the verified agent, traversing only directories and never opening
// a device, pipe or symlink for reading. No project data in process arguments.
const reader = `
import os, signal, stat, sys
signal.alarm(2)
def mount_id(fd):
    with open(f"/proc/self/fdinfo/{fd}", "rb") as info:
        for line in info:
            if line.startswith(b"mnt_id:"):
                return int(line.split()[1])
    sys.exit(1)

parts = sys.stdin.buffer.read(512).decode("ascii").split("/")
flags = os.O_PATH | os.O_NOFOLLOW
parent = os.open("/", flags | os.O_DIRECTORY)
for part in parts[:-2]:
    if not part or part.startswith("."):
        sys.exit(1)
    child = os.open(part, flags | os.O_DIRECTORY, dir_fd=parent)
    os.close(parent)
    parent = child
# An ordinary directory substituted under the writable home is not the
# pinned volume. Require the mount exactly at the project boundary.
project = os.open(parts[-2], flags | os.O_DIRECTORY, dir_fd=parent)
volume = mount_id(project)
if volume == mount_id(parent):
    sys.exit(1)
fd = os.open(parts[-1], flags, dir_fd=project)
if mount_id(fd) != volume:
    sys.exit(1)
info = os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= ${fileLimit}:
    sys.exit(1)
with open(f"/proc/self/fd/{fd}", "rb", buffering=0) as stream:
    data = stream.read(info.st_size + 1)
if len(data) != info.st_size or os.fstat(fd).st_ctime_ns != info.st_ctime_ns:
    sys.exit(1)
sys.stdout.buffer.write(data)
`

// Called only for the checked, immutable Team grant after a fresh renewal.
export function readTeamFile(grant: TeamGrant, index: string) {
  const file = grant.projectFiles?.[Number(index)]
  const mount = grant.assignment.teamStorage?.projects.find(
    (p) => p.projectId === file?.projectId,
  )
  if (!/^(0|[1-9][0-9]?)$/.test(index) || !file || !mount) throw unavailable()
  const slug = mount.volume.slice(PROJECT_VOLUME_PREFIX.length)
  const path = `${SHARED_PROJECTS_ROOT.slice(1)}/${slug}/${file.name}`
  const child = Bun.spawnSync(
    [
      ...dockerCLI,
      "exec",
      "-i",
      "--user",
      "1000:1000",
      "--workdir",
      "/",
      grant.agent,
      "/usr/bin/python3",
      "-IS",
      "-c",
      reader,
    ],
    {
      env: dockerEnv,
      stdin: Buffer.from(path),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 1500,
      killSignal: "SIGKILL",
      maxBuffer: fileLimit + 1,
    },
  )
  // A NUL sentinel cannot be a valid text reply. Never relay unapproved bytes.
  return child.exitCode === 0 && matchesFile(child.stdout, file)
    ? child.stdout.toString("base64")
    : "AA=="
}
