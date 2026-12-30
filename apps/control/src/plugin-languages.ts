import type { Db } from "@open-bot/db"
import {
  compareApiVersion,
  type DashboardLanguage,
  PLUGIN_API_VERSION,
  type PluginManifest,
  validateDashboardLanguages,
} from "@open-bot/plugin-kit"
import { packHold } from "./pack-state"

const key = (account: string) => "plugin_language:" + account

// Store a reference only. A change of revision, including disabling and
// re-enabling an installation, requires a fresh choice by this account.
function catalog(db: Db, userId: string) {
  const entries = new Map<string, DashboardLanguage & { pluginId: string }>()
  for (const row of db.installedPlugins(userId)) {
    const manifest = row.manifest as PluginManifest
    const languages = manifest?.dashboard?.languages
    const min = manifest?.compatibility?.minApiVersion
    if (
      !languages ||
      !row.enabled ||
      !row.frameRevision ||
      typeof min !== "string" ||
      compareApiVersion(min, "1.10.0") < 0 ||
      compareApiVersion(min, PLUGIN_API_VERSION) > 0 ||
      validateDashboardLanguages(languages).length ||
      packHold(db, userId, row.pluginId) === "released"
    )
      continue
    for (const pack of languages) {
      const id = [row.pluginId, row.frameRevision, pack.code].join(":")
      entries.set(id, { ...pack, pluginId: row.pluginId })
    }
  }
  return entries
}

export function dashboardLanguages(db: Db, userId: string, change?: unknown) {
  const entries = catalog(db, userId)
  const headers = { "cache-control": "private, no-store" }
  if (change !== undefined) {
    if (
      !change ||
      typeof change !== "object" ||
      !Object.hasOwn(change, "selection") ||
      !("selection" in change) ||
      Object.keys(change).length !== 1 ||
      typeof change.selection !== "string"
    )
      return Response.json(
        { error: "Expected a dashboard language selection" },
        { status: 400, headers },
      )
    if (change.selection && !entries.has(change.selection))
      return Response.json(
        { error: "Language unavailable" },
        { status: 409, headers },
      )
    db.setSetting(key(userId), change.selection)
  }
  const saved = db.getSetting(key(userId)) ?? ""
  return Response.json(
    {
      account: userId,
      options: Array.from(entries, ([id, { code, name, pluginId }]) => ({
        id,
        code,
        name,
        pluginId,
      })),
      selection: entries.has(saved) ? saved : "",
      language: entries.get(saved) ?? null,
    },
    { headers },
  )
}
