import { createHmac, randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
import { managedPlugin } from "./pack-plugin-state"
import { packHold } from "./pack-state"

// Rotating this key invalidates plans on restart. An opaque revision also
// prevents comparing private settings with an offline dictionary.
const epoch = randomBytes(32)
export function revision(value: unknown) {
  return createHmac("sha256", epoch).update(JSON.stringify(value)).digest("hex")
}
export function writerVersion(db: Db, user: string, id: string, slug?: string) {
  const row = db.installedPlugin(user, id)
  return revision([
    user,
    id,
    row?.id,
    row?.frameRevision,
    row?.enabled,
    packHold(db, user, id),
    managedPlugin(db, user, id)?.settings,
    slug,
    slug ? db.getUserKey(user, slug) : db.pluginSettings(user, id),
  ])
}
