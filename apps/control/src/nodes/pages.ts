import type { Db } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { pagesOrigin } from "../env"
import { sanitizeTabContextId } from "../plugin-pages"
import {
  type FrameApproval,
  type FrameController,
  staticFramePilot,
} from "./static-frame"

export type PageInstallation = {
  pluginId: string
  tabId: string
  installId: string
  frameRevision: string
}

export function pageInstallationActive(
  db: Db,
  owner: string,
  { pluginId, installId, frameRevision, tabId }: PageInstallation,
) {
  if (
    pagesOrigin() ||
    !/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId) ||
    !installId ||
    !tabId ||
    !/^[a-f0-9]{32}$/.test(frameRevision)
  )
    return false
  const row = db.installedPlugin(owner, pluginId)
  if (
    !row?.enabled ||
    row.applied?.worker !== undefined ||
    row.id !== installId ||
    row.frameRevision !== frameRevision
  )
    return false
  const manifest = row.manifest as PluginManifest
  const { pages, tabs } = manifest.dashboard ?? {}
  return (
    manifest.id === pluginId &&
    manifest.worker === undefined &&
    typeof pages?.entry === "string" &&
    !!pages.entry.trim() &&
    (pages.public === undefined || pages.public === false) &&
    pages.publicRoutes === undefined &&
    pages.uiRuntime === undefined &&
    pages.ui === undefined &&
    Array.isArray(tabs) &&
    tabs.some(
      (tab) =>
        tab?.kind === "app" &&
        tab.id === tabId &&
        (tab.path === undefined || tab.path === "/"),
    )
  )
}

// Classic only. Never register this capability in the local page proxy or
// grant a desktop lease, a plugin bridge, an embed ticket or a Worker route.
export function pagePilot(
  db: Db,
  coordinator: FrameController,
  select: (owner: string) => string | null,
) {
  const frame = staticFramePilot<PageInstallation>(db, coordinator, select, {
    service: "page",
    endpoint: "/api/pages/frame",
    prefix: "/api/pages/_frame/",
    handles: (path) =>
      path.startsWith("/hooks/") ||
      path === "/api/plugin-action-badge" ||
      path === "/api/pages" ||
      path.startsWith("/api/pages/") ||
      path.startsWith("/api/desk-frames/") ||
      /^\/api\/plugins\/installed\/[^/]+\/page(?:\/|$)/.test(path),
    valid: (owner, binding) => pageInstallationActive(db, owner, binding),
    async mint(input, { binding }) {
      // Require a matching shell that keeps the iframe sandboxed across
      // navigations and never attaches the ordinary Classic host bridge.
      const spec = input.staticFrame
      if (
        !spec ||
        typeof spec !== "object" ||
        Array.isArray(spec) ||
        Object.keys(spec).length !== 4 ||
        !("version" in spec && spec.version === 1) ||
        !("installId" in spec && spec.installId === binding.installId) ||
        !(
          "frameRevision" in spec &&
          spec.frameRevision === binding.frameRevision
        ) ||
        !("tabId" in spec && spec.tabId === binding.tabId)
      )
        return false
      return (
        Object.keys(input).every((key) =>
          [
            "pluginId",
            "path",
            "passive",
            "tabContextId",
            "staticFrame",
          ].includes(key),
        ) &&
        input.pluginId === binding.pluginId &&
        (input.path === undefined || input.path === "/") &&
        (input.passive === undefined || input.passive === false) &&
        (input.tabContextId === undefined ||
          !!sanitizeTabContextId(input.tabContextId))
      )
    },
  })
  return {
    ...frame,
    approve(approval: FrameApproval & PageInstallation) {
      const { pluginId, installId, frameRevision, tabId } = approval
      return frame.approve(approval, {
        pluginId,
        installId,
        frameRevision,
        tabId,
      })
    },
  }
}
