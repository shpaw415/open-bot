import { lstatSync, unlinkSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"

export function checkDirectory(dir: string) {
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (stat.mode & 0o027) !== 0)
    throw Error("Hosting socket directory requires mode 0700 or 2750")
}

// Bun leaves a Unix socket on abrupt container exit. Only retire a socket
// that actively refused our connection, in the restricted operator directory.
export async function prepareSockets(dir: string) {
  checkDirectory(dir)
  for (const name of ["sites.sock", "management.sock"]) {
    const path = join(dir, name)
    const old = lstatSync(path, { throwIfNoEntry: false })
    if (!old) continue
    if (!old.isSocket()) throw Error("Unexpected file at hosting socket")
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(path)
      const busy = () => {
        socket.destroy()
        reject(Error("Hosting socket already in use"))
      }
      socket.setTimeout(1000, busy)
      socket.once("connect", busy)
      socket.once("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "ECONNREFUSED") resolve()
        else reject(e)
      })
    })
    const current = lstatSync(path)
    if (
      !current.isSocket() ||
      old.dev !== current.dev ||
      old.ino !== current.ino
    )
      throw Error("Hosting socket changed")
    unlinkSync(path)
  }
}
