import type { Db } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"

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

export const reactPageManifest: PluginManifest = {
  ...pageManifest,
  name: "Report",
  description: "Offline report",
  author: "Test",
  repo: "test/report",
  category: "tools",
  tags: [],
  compatibility: { minApiVersion: "1.5.0" },
  files: [
    { name: "server.ts", source: "server/server.ts", exec: true },
    { name: "index.html", source: "ui/index.html", exec: false },
    { name: "main.tsx", source: "ui/main.tsx", exec: false },
  ],
  dashboard: {
    tabs: [{ id: "report", title: "Report", kind: "app" }],
    pages: { entry: "server.ts", ui: "ui/index.html", uiRuntime: "react-v1" },
  },
}

export function installPage(
  db: Db,
  manifest: unknown = pageManifest,
  pluginId = "report",
  owner = "alice",
  source: "local" | "marketplace" = "marketplace",
) {
  db.createInstalledPlugin({
    id: owner === "alice" ? "report-install" : `report-install-${owner}`,
    userId: owner,
    source,
    localPath: source === "local" ? "/test" : null,
    pluginId,
    version: "1.0.0",
    manifest: JSON.stringify(manifest),
    readme: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  const row = db.installedPlugin(owner, pluginId)
  if (!row?.frameRevision) throw Error("missing plugin revision")
  return {
    pluginId: row.pluginId,
    tabId: "report",
    installId: row.id,
    frameRevision: row.frameRevision,
  }
}
