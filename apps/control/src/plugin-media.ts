import type { Db, User } from "@open-bot/db"
import { selectedService } from "./plugin-providers"
import { handlePluginMedia } from "./plugin-media-handler"
import { managedService } from "./managed-services"
import { resolveImageProvider, resolveVideoProvider, resolveModel3dProvider } from "./key-vault"

const local = { image: resolveImageProvider, video: resolveVideoProvider, model3d: resolveModel3dProvider }

export async function pluginMedia(req: Request, db: Db, user: User, kind: keyof typeof local): Promise<Response> {
  return handlePluginMedia(req, db, user, kind, (db, uid, kind, edit) => {
    const plugin = selectedService(db, uid, kind)
    if (plugin || local[kind](db, uid)?.value.provider) return edit ? null : plugin
    return managedService(db, uid, edit ? "edit" : kind)
  })
}
