import type { Db, User } from "@open-bot/db"
import { type PluginManifest, pluginPathOk } from "@open-bot/plugin-kit"
import { DesktopLease, desktopModeEnabled, leaseFor } from "./desktop-lease"
import { instanceLanguage } from "./language"
import {
  mintPageEmbedTicket,
  mintPageFrameToken,
  sanitizeAppParams,
  sanitizePluginRest,
  sanitizeTabContextId,
  withFrameQuery,
} from "./plugin-pages"

function reply(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  })
}
function bad() {
  return reply({ error: "invalid desktop frame request" }, 400)
}
function forbidden() {
  return reply({ error: "desktop frame unavailable" }, 403)
}
function only(body: Record<string, unknown>, allowed: string[]) {
  return Object.keys(body).every((key) => allowed.includes(key))
}
function handleShape(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

// Cookie authentication, CSRF checks and rate limiting happen at the listener. Check the
// session again after reading the body, including on renewal.
export function handleDeskFrame(
  url: URL,
  db: Db,
  user: User,
  sessionHash: string,
  body: Record<string, unknown>,
) {
  if (!desktopModeEnabled()) return reply({ error: "not found" }, 404)
  const session = db.sessionByHash(sessionHash)
  if (!session || session.userId !== user.id || session.expiresAt <= Date.now())
    return forbidden()
  const owner = { userId: user.id, sessionHash }
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad()
  if (url.pathname === "/api/desk-frames/renew") {
    const { handles } = body
    if (
      !only(body, ["handles"]) ||
      !Array.isArray(handles) ||
      !handles.length ||
      handles.length > 8 ||
      !handles.every(handleShape) ||
      new Set(handles).size !== handles.length
    )
      return bad()
    const entries = handles.map((handle) => ({
      handle,
      ...leaseFor(handle, owner),
    }))
    if (entries.some((entry) => entry.denied)) return forbidden()
    return reply({
      results: entries.map(({ handle, lease, expired }) =>
        lease?.renew()
          ? { handle, status: "ok", expiresAt: lease.expiresAt }
          : { handle, status: expired ? "expired" : "revoked" },
      ),
    })
  }
  if (url.pathname === "/api/desk-frames/retire") {
    if (!only(body, ["handle"]) || !handleShape(body.handle)) return bad()
    const { lease, denied } = leaseFor(body.handle, owner)
    if (denied) return forbidden()
    lease?.retire()
    return reply({ ok: true })
  }
  const { pluginId, path = "/" } = body
  if (
    typeof pluginId !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId) ||
    !pluginPathOk(path) ||
    sanitizePluginRest(path) !== path
  )
    return bad()
  const row = db.installedPlugin(user.id, pluginId)
  if (!row?.enabled || !row.frameRevision) return forbidden()
  const revision = row.frameRevision
  const dashboard = (row.manifest as PluginManifest).dashboard
  const supportsTab = (id: unknown) =>
    typeof id === "string" &&
    dashboard?.pages?.entry &&
    Array.isArray(dashboard.tabs) &&
    dashboard.tabs.some((tab) => tab?.kind === "app" && tab.id === id)

  if (url.pathname === "/api/desk-frames/embed") {
    const { handle, tabId, theme, params } = body
    if (
      !only(body, [
        "handle",
        "pluginId",
        "installId",
        "frameRevision",
        "tabId",
        "path",
        "theme",
        "params",
      ]) ||
      !handleShape(handle) ||
      typeof tabId !== "string" ||
      (theme != null && theme !== "light" && theme !== "dark")
    )
      return bad()
    const { lease } = leaseFor(handle, owner)
    if (
      !lease ||
      !supportsTab(tabId) ||
      body.installId !== row.id ||
      body.frameRevision !== revision
    )
      return forbidden()
    const paramsJson = params == null ? null : sanitizeAppParams(params)
    if (params != null && paramsJson === null) return bad()
    const ticket = mintPageEmbedTicket(user.id, pluginId, path, {
      lang: instanceLanguage(db),
      paramsJson,
      theme,
      tabId,
      fromPluginId: lease.binding.pluginId,
      desktop: { parent: lease, revision },
    })
    return reply({
      embedUrl: ticket.embedUrl,
      expiresAt: ticket.expiresAt,
      isolated: ticket.isolated,
    })
  }
  if (url.pathname !== "/api/pages/frame")
    return reply({ error: "not found" }, 404)
  const { desktop, passive } = body
  if (
    !only(body, ["pluginId", "path", "tabContextId", "passive", "desktop"]) ||
    (passive !== undefined && passive !== false) ||
    !desktop ||
    typeof desktop !== "object" ||
    Array.isArray(desktop)
  )
    return bad()
  const spec = desktop as Record<string, unknown>
  if (
    !only(spec, ["version", "installId", "frameRevision", "tabId"]) ||
    spec.version !== 1
  )
    return bad()
  if (
    spec.installId !== row.id ||
    spec.frameRevision !== revision ||
    !supportsTab(spec.tabId)
  )
    return forbidden()
  const lease = new DesktopLease(db, { ...owner, pluginId, revision })
  if (!lease.valid()) return forbidden()
  const minted = mintPageFrameToken(
    user.id,
    pluginId,
    path,
    Date.now(),
    undefined,
    false,
    false,
    undefined,
    lease,
  )
  return reply({
    frameUrl: withFrameQuery(
      minted.frameUrl,
      instanceLanguage(db),
      sanitizeTabContextId(body.tabContextId),
    ),
    contextId: minted.contextId,
    passive: false,
    isolated: false,
    expiresAt: lease.expiresAt,
    desktop: {
      version: 1,
      frameRevision: revision,
      handle: lease.handle,
      proof: lease.proof,
      expiresAt: lease.expiresAt,
    },
  })
}
