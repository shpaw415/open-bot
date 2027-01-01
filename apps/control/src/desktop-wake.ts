import type { Db } from "@open-bot/db"
import { startDesktop } from "./docker"
import { resolveDesktopProviders } from "./key-vault"
import { resolveUserSharedProjectMounts } from "./shared-projects"
import { resolveDesktopSharedVikingMode } from "./viking-shared"

export async function wakeDesktop(db: Db, userId: string): Promise<boolean> {
  const desktop = db.desktop(userId)
  if (!desktop) return false
  const auth = resolveDesktopProviders(db, userId)
  await startDesktop(
    userId,
    desktop,
    auth.viking,
    auth.image,
    auth.system1,
    auth.video,
    auth.model3d,
    auth.chatKeys,
    auth.teamOpencodeAuth,
    resolveDesktopSharedVikingMode(db),
    resolveUserSharedProjectMounts(db, userId),
    auth.mode,
    db,
  )
  db.touchDesktop(userId)
  return true
}
