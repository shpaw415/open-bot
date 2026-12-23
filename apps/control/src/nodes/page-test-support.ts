import type { Db } from "@open-bot/db"

export function pageBody({
  installId,
  frameRevision,
  tabId,
}: ReturnType<typeof installPage>) {
  return {
    staticFrame: { version: 1, installId, frameRevision, tabId },
    pluginId: "report",
    path: "/",
    passive: false,
    tabContextId: "tab-example",
  }
}

export const pageManifest = {
  id: "report",
  version: "1.0.0",
  dashboard: {
    pages: { entry: "server.ts" },
    actions: [{ id: "count", tab: "report", badge: true, title: "Report" }],
    tabs: [{ id: "report", title: "Report", kind: "app" }],
  },
}

export function installPage(
  db: Db,
  manifest: unknown = pageManifest,
  pluginId = "report",
) {
  db.createInstalledPlugin({
    id: "report-install",
    userId: "alice",
    pluginId,
    version: "1.0.0",
    manifest: JSON.stringify(manifest),
    readme: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  const row = db.installedPlugin("alice", pluginId)
  if (!row?.frameRevision) throw Error("missing plugin revision")
  return {
    pluginId: row.pluginId,
    tabId: "report",
    installId: row.id,
    frameRevision: row.frameRevision,
  }
}
