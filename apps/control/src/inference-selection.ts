import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"
import { inferenceConfig, pluginPrefix } from "./plugin-providers"

export const reselectMessage = "This plugin model is unavailable. Select and save another model for this conversation before sending again."
const unavailable = "obp-unavailable"
type Catalog = Record<string, { models: object }>

function stale(catalog: Catalog, provider: string | null, model: string | null) {
  return provider?.startsWith(pluginPrefix) && (!model || !Object.hasOwn(catalog[provider]?.models ?? {}, model))
}

export function reconcileSelections(db: Db, uid: string, catalog: Catalog) {
  const desktop = db.desktop(uid)
  if (desktop && stale(catalog, desktop.selectedProvider, desktop.selectedModel))
    db.clearDesktopModel(uid)
  // Null means inherit. Keep a reserved, non-routable pair until the user
  // explicitly replaces it, even if the old destination is enabled again.
  for (const row of db.threadModels(uid)) {
    if (row.providerId === unavailable || !stale(catalog, row.providerId, row.modelId)) continue
    db.setThreadModel({userId: uid, sessionId: row.sessionId, providerId: unavailable,
      modelId: "select-another-model", effort: null})
  }
}

export function selectionError(db: Db, uid: string, pick?: {providerID: string | null; modelID: string | null} | null) {
  if (!pick?.providerID?.startsWith(pluginPrefix)) return null
  if (pick.providerID === unavailable) return reselectMessage
  const user = db.userById(uid)
  return !user || stale(inferenceConfig(db, user), pick.providerID, pick.modelID) ? reselectMessage : null
}

export function requireSelection(...args: Parameters<typeof selectionError>) {
  const error = selectionError(...args)
  if (error) throw new HttpError(409, error, "plugin_model_unavailable")
}
