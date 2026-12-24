// Local change detection between reconciliation and promotion. The witness
// keeps the digest off-host. Require the same exclusive Linux filesystem,
// inode identities and mount layout. Never follow a guest symlink.
import { createHash } from "node:crypto"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import {
  check,
  identity,
  privateDirectory,
  stat,
  storageMounts,
} from "./offline-storage"

export function standbyTree(root: string) {
  privateDirectory(root)
  const hash = createHash("sha256")
  const mounts = storageMounts([root])
  for (const { path } of mounts)
    check(path !== root && !path.startsWith(`${root}/`))
  hash.update(JSON.stringify(mounts))
  function visit(part: string) {
    const path = join(root, part)
    const file = stat(path)
    check(file.isDirectory() || file.isFile() || file.isSymbolicLink())
    // Publishing the tree changes only the top directory's ctime.
    hash.update(
      JSON.stringify([
        part,
        identity(file),
        String(file.mode),
        String(file.uid),
        String(file.gid),
        String(file.size),
        String(file.mtimeNs),
        part ? String(file.ctimeNs) : null,
      ]),
    )
    if (file.isDirectory()) {
      for (const raw of readdirSync(path, { encoding: "buffer" }).sort(
        Buffer.compare,
      )) {
        const name = raw.toString()
        check(raw.equals(Buffer.from(name)))
        visit(join(part, name))
      }
    }
  }
  visit("")
  return hash.digest("hex")
}
