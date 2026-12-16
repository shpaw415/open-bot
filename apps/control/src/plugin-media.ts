import type { Db, User } from "@open-bot/db"
import { selectedService } from "./plugin-providers"
import { handlePluginMedia } from "./plugin-media-handler"

export async function pluginMedia(req: Request, db: Db, user: User, kind: "image" | "video" | "model3d"): Promise<Response> {
  return handlePluginMedia(req, db, user, kind, selectedService)
}
