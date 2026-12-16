import type { Db, InstalledPlugin } from "@open-bot/db"
import type { EventHub } from "./events"
import { pageServerByToken } from "./plugin-pages"
import { pluginPresence } from "./plugin-presence"

type ObjectMap = Record<string, unknown>
type Target = { install: string; pluginId: string; id: string }
type Modal = Target & {
  requestId: string
  expiresAt: number
  deferred?: boolean
  data?: unknown
  result?: { status: "submitted" | "dismissed"; data?: unknown }
}
type State = { requests: Modal[]; widgets: (Target & { patch: ObjectMap })[] }
const day = 86_400_000
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })
const fail = (status: number, error: string) => json({ error }, status)
const object = (v: unknown): v is ObjectMap =>
  !!v && typeof v === "object" && !Array.isArray(v)

function allowed(
  row: InstalledPlugin,
  kind: "modal" | "widget" | "presence",
  id?: string,
) {
  const { permissions, dashboard } = row.manifest
  if (kind === "presence")
    return object(permissions) && permissions.presence === true
  if (!object(dashboard) || !id) return false
  const declared = (list: unknown) =>
    Array.isArray(list) && list.some((x) => x?.id === id)
  if (kind === "modal")
    return (
      object(permissions) &&
      permissions.modals === true &&
      declared(dashboard.modals)
    )
  return (
    declared(dashboard.floating) ||
    (Array.isArray(dashboard.contributions) &&
      dashboard.contributions.some(
        (x) => x?.slot === "floating.action" && x.command === id,
      ))
  )
}

function validPatch(patch: unknown): patch is ObjectMap {
  return (
    object(patch) &&
    Object.keys(patch).length > 0 &&
    Object.entries(patch).every(([k, v]) => {
      switch (k) {
        case "badge":
          return (
            v === null ||
            Number.isSafeInteger(v) ||
            (typeof v === "string" && v.length <= 24)
          )
        case "label":
        case "tooltip":
          return typeof v === "string" && v.length <= (k === "label" ? 64 : 200)
        case "icon":
          return typeof v === "string" && /^[\w.-]{1,64}$/.test(v)
        case "color":
          return (
            typeof v === "string" &&
            /^(?:#[a-f\d]{6}|[a-z][\w-]{0,31})$/i.test(v)
          )
        case "progress":
          return v === null || (typeof v === "number" && v >= 0 && v <= 100)
        case "active":
        case "pulse":
        case "visible":
        case "disabled":
        case "loading":
        case "reset":
          return typeof v === "boolean"
        default:
          return false
      }
    })
  )
}

const windows = new Map<string, { end: number; count: number }>()
function limited(key: string, max: number) {
  const now = Date.now()
  const window = windows.get(key)
  if (window && window.end > now) return ++window.count > max
  if (windows.size >= 4096) {
    for (const [k, w] of windows) if (w.end <= now) windows.delete(k)
    if (windows.size >= 4096) return true
  }
  windows.set(key, { end: now + 60_000, count: 1 })
  return false
}

async function read(req: Request): Promise<ObjectMap | Response> {
  if (
    !req.body ||
    !/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")
  )
    return fail(400, "expected JSON")
  let size = 0
  const chunks: Uint8Array[] = []
  try {
    for await (const chunk of req.body) {
      size += chunk.byteLength
      if (size > 16_384) return fail(413, "interaction too large")
      chunks.push(chunk)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (object(body) && JSON.stringify(body).length <= 16384) return body
  } catch {
    /* invalid or too deeply nested */
  }
  return fail(400, "invalid interaction")
}

export async function handlePluginInteractions(
  req: Request,
  db: Db,
  hub: EventHub,
  auth: "cookie" | "token",
  actor?: string,
) {
  const token = req.headers.get("x-open-bot-page-token")
  const page = token !== null ? pageServerByToken(token) : null
  if (token !== null && !page) return fail(401, "invalid page token")
  const userId = page?.userId ?? actor
  const user = userId && db.userById(userId)
  if (!userId || !user || user.disabled || user.mustChangePassword)
    return fail(401, "unauthorized")
  const list = req.method === "GET"
  if (!list && req.method !== "POST") return fail(405, "method not allowed")
  if (limited(`${userId}:${auth}`, 600))
    return fail(429, "too many interactions")
  const body = list ? {} : await read(req)
  if (body instanceof Response) return body
  const { op, id, data, deferred, timeout = deferred ? day : 300_000 } = body
  if ((list || op === "settle") && auth !== "cookie")
    return fail(403, "dashboard session required")
  if (
    page &&
    (body.pluginId !== page.pluginId ||
      pageServerByToken(token!)?.userId !== userId)
  )
    return fail(403, "page token scope mismatch")

  // One bounded account snapshot. Recheck grants and installation identity inside
  // the same write lock as settlement, including for delayed/offline requests.
  const key = `plugin_interactions:${userId}`
  let changed = false
  const response = db.atomic(() => {
    const now = Date.now()
    const raw = db.getSetting(key)
    const state: State = raw ? JSON.parse(raw) : { requests: [], widgets: [] }
    const installs = new Map<string, InstalledPlugin | null>()
    function lookup(pluginId: string) {
      if (!installs.has(pluginId))
        installs.set(pluginId, db.installedPlugin(userId!, pluginId))
      return installs.get(pluginId)
    }
    function live(target: Target, kind: "modal" | "widget") {
      const row = lookup(target.pluginId)
      return (
        row?.enabled &&
        row.id === target.install &&
        allowed(row, kind, target.id)
      )
    }
    const pending = (r: Modal) => !r.result && r.expiresAt > now
    if (list)
      return json({
        requests: state.requests
          .filter((r) => pending(r) && live(r, "modal"))
          .map(({ install, result, ...r }) => r),
        widgets: state.widgets
          .filter((w) => live(w, "widget"))
          .map(({ install, ...w }) => w),
      })
    const request = state.requests.find((r) => r.requestId === body.requestId)
    const pluginId = op === "settle" ? request?.pluginId : body.pluginId
    if (typeof pluginId !== "string" || !pluginId)
      return fail(op === "settle" ? 404 : 400, "missing request or plugin")
    const row = lookup(pluginId)
    if (!row) return fail(404, "plugin not installed")
    if (!row.enabled) return fail(409, "plugin disabled")
    const install = row.id
    function save(answer: unknown) {
      state.widgets = state.widgets.filter((w) => live(w, "widget"))
      state.requests = state.requests.filter(
        (r) => r.expiresAt + day > now && live(r, "modal"),
      )
      while (state.requests.length > 64)
        state.requests.splice(
          state.requests.findIndex((r) => !pending(r)),
          1,
        )
      db.setSetting(key, JSON.stringify(state))
      changed = true
      return json(answer)
    }
    switch (op) {
      case "presence":
        return allowed(row, "presence")
          ? json(pluginPresence(userId))
          : fail(403, "permissions.presence required")
      case "open": {
        if (typeof id !== "string" || !allowed(row, "modal", id))
          return fail(403, "declared modal and permissions.modals required")
        if (
          typeof timeout !== "number" ||
          !Number.isInteger(timeout) ||
          timeout < 1 ||
          timeout > day ||
          (deferred !== undefined && typeof deferred !== "boolean")
        )
          return fail(400, "invalid timeout or deferred flag")
        const queue = state.requests.filter(
          (r) => pending(r) && live(r, "modal"),
        )
        if (
          queue.length >= 16 ||
          queue.filter((r) => r.install === install).length >= 4 ||
          limited(`open:${install}`, 10)
        )
          return fail(429, "modal limit reached")
        const requestId = crypto.randomUUID()
        state.requests.push({
          requestId,
          install,
          pluginId,
          id,
          data,
          deferred,
          expiresAt: now + timeout,
        })
        return save({ requestId })
      }
      case "result":
      case "settle": {
        if (
          !request ||
          request.pluginId !== pluginId ||
          !live(request, "modal") ||
          request.expiresAt + day <= now
        )
          return fail(404, "unknown request")
        if (op === "result")
          return json(
            request.result ?? {
              status: pending(request) ? "pending" : "expired",
            },
          )
        const { status } = body
        if (status !== "submitted" && status !== "dismissed")
          return fail(400, "invalid status")
        if (!pending(request)) return fail(409, "request closed")
        delete request.data
        request.result = { status, data }
        return save({ ok: true })
      }
      case "update": {
        if (typeof id !== "string" || !allowed(row, "widget", id))
          return fail(403, "undeclared floating action")
        if (!validPatch(body.patch))
          return fail(400, "invalid floating action patch")
        if (limited(`update:${install}`, 120))
          return fail(429, "too many updates")
        const { reset, ...changes } = body.patch
        const previous = state.widgets.find(
          (w) => w.install === install && w.id === id,
        )
        state.widgets = state.widgets.filter(
          (w) => w !== previous && live(w, "widget"),
        )
        const patch = { ...(reset ? {} : previous?.patch), ...changes }
        if (Object.keys(patch).length) {
          if (state.widgets.length >= 128)
            return fail(429, "widget limit reached")
          state.widgets.push({ install, pluginId, id, patch })
        }
        return save({ ok: true })
      }
      default:
        return fail(400, "invalid operation")
    }
  })
  if (changed) hub.emit(userId, { type: "plugin.interactions", properties: {} })
  return response
}
