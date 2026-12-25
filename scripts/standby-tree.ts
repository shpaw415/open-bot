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
  return standbySnapshot(root).tree
}

// A storage receipt belongs to one specific witness-approved tree.
export function storageReceipt(tree: string, storage: string) {
  check(/^[a-f0-9]{64}$/.test(tree))
  return createHash("sha256").update(tree).update(storage).digest("hex")
}

// Derive both digests in the same walk. The witness binds the whole
// tree before promotion. The inventory and node exports must still
// match after the first authorized controller database write.
export function standbySnapshot(root: string) {
  privateDirectory(root)
  const hash = createHash("sha256")
  const storage = createHash("sha256")
  const mounts = storageMounts([root])
  for (const { path } of mounts)
    check(path !== root && !path.startsWith(`${root}/`))
  hash.update(JSON.stringify(mounts))
  storage.update(JSON.stringify(mounts))
  function visit(part: string) {
    const path = join(root, part)
    const file = stat(path)
    check(file.isDirectory() || file.isFile() || file.isSymbolicLink())
    // Publishing the tree changes only the top directory's ctime.
    const metadata = [
      part,
      identity(file),
      String(file.mode),
      String(file.uid),
      String(file.gid),
    ]
    const record = JSON.stringify([
      ...metadata,
      String(file.size),
      String(file.mtimeNs),
      part ? String(file.ctimeNs) : null,
    ])
    hash.update(record)
    // SQLite updates the database in place and creates a transient journal
    // beside it. The hold, lease and all other files must remain unchanged.
    storage.update(
      part === "control" || part === "control/open-bot.sqlite"
        ? JSON.stringify(metadata)
        : record,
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
  return { tree: hash.digest("hex"), storage: storage.digest("hex") }
}
