import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { digest, unavailable } from "./placement"

// Linux flock is held by the open file description shared with the child.
// Never unlink a sidecar or open SQLite itself to lock it. Closing a second
// descriptor on the database could drop SQLite's POSIX locks.
export function lockSidecar(
  path: string,
  mode: "create" | "inspect" = "create",
) {
  const fd = openSync(
    path,
    (mode === "inspect"
      ? constants.O_RDONLY
      : constants.O_CREAT | constants.O_RDWR) |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  )
  try {
    const lock = Bun.spawnSync(["/usr/bin/flock", "-n", "0"], {
      stdin: fd,
      stdout: "ignore",
      stderr: "ignore",
      timeout: 2000,
    })
    if (lock.exitCode !== 0) throw unavailable()
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n) throw unavailable()
    return { fd, stat, release: () => closeSync(fd) }
  } catch {
    closeSync(fd)
    throw unavailable()
  }
}

// Take ownership before even a pending database restore. A previously
// enabled instance still needs its lease to clean up after a crash on disable.
export function workerLease(dir: string, requested: boolean) {
  const path = join(dir, ".worker-instance.lock")
  if (process.platform !== "linux") return
  mkdirSync(dir, { recursive: true })
  const { fd, stat, release } = lockSidecar(path)
  try {
    // Even a disabled controller excludes a second process before restore.
    // An empty sidecar means there has never been anything to reap.
    if (!requested && !stat.size) return { release, instance: undefined }
    if (stat.size !== 0n && stat.size !== 36n) throw unavailable()
    const seed = stat.size ? readFileSync(fd, "utf8") : crypto.randomUUID()
    if (!/^[a-f0-9-]{36}$/.test(seed)) throw unavailable()
    if (!stat.size) {
      writeFileSync(fd, seed)
      fsyncSync(fd)
    }
    // A copied data directory must not reap the original's containers.
    // Both the private nonce and the local inode survive a DB restore.
    const instance = `control-${digest(`${seed}/${stat.ino}`).slice(0, 48)}`
    return { instance, release }
  } catch {
    release()
    throw unavailable()
  }
}
