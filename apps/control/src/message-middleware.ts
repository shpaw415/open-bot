import { createHash, randomUUID } from "node:crypto"
import type { Db, InstalledPlugin } from "@open-bot/db"
import { isMessageEventName } from "@open-bot/plugin-kit/sdk"
import { isInternalPrompt } from "./internal-prompt"
import { postMiddleware } from "./message-transport"

type Settings = {
  enabled: boolean
  priority: number
  scope: "all" | "thread" | "folder" | "persona"
  target: string
  failure: "block" | "skip"
}
const defaults: Settings = {
  enabled: false,
  priority: 100,
  scope: "all",
  target: "",
  failure: "block",
}
type Grant = {
  pluginId: string
  installId: string
  digest: string
  settings: Settings
  revision: string
}
type Permissions = {
  read: true
  events: string[]
  modify?: boolean
  cancel?: boolean
  stream?: boolean
}
type Plugin = Grant & { permissions: Permissions }
type Diagnostic = { event: string; action: string; ms: number; at: number }
const diagnostics = new WeakMap<Db, Map<string, Diagnostic>>()

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x)
}

function settings(x: unknown): x is Settings {
  return (
    record(x) &&
    Object.keys(x).every((k) => Object.hasOwn(defaults, k)) &&
    typeof x.enabled === "boolean" &&
    Number.isSafeInteger(x.priority) &&
    Number(x.priority) >= 0 && Number(x.priority) <= 100 &&
    (x.failure === "block" || x.failure === "skip") &&
    typeof x.target === "string" &&
    x.target.length <= 256 &&
    (x.scope === "all" ||
      ((x.scope === "thread" ||
        x.scope === "folder" ||
        x.scope === "persona") &&
        !!x.target.trim()))
  )
}

function permissions(row: InstalledPlugin): Permissions | undefined {
  const { permissions, dashboard } = row.manifest
  if (!record(dashboard) || !record(dashboard.pages) || !dashboard.pages.entry)
    return
  const p = record(permissions) && permissions.messages
  if (
    !record(p) ||
    p.read !== true ||
    !Array.isArray(p.events) ||
    !p.events.length ||
    !p.events.every(isMessageEventName) ||
    !Object.keys(p).every(
      (k) =>
        k === "read" ||
        k === "events" ||
        (["modify", "cancel", "stream"].includes(k) &&
          typeof p[k] === "boolean"),
    )
  )
    return
  return p as Permissions
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function fingerprint(row: InstalledPlugin) {
  return hash([row.version, row.source, row.localPath, row.manifest])
}

function grants(db: Db, userId: string): Grant[] {
  const raw = db.getSetting?.(`message_middleware:${userId}`)
  if (!raw) return []
  try {
    const rows: unknown = JSON.parse(raw)
    if (Array.isArray(rows))
      return rows.filter(
        (g) =>
          record(g) &&
          typeof g.pluginId === "string" &&
          typeof g.installId === "string" &&
          typeof g.digest === "string" &&
          typeof g.revision === "string" &&
          settings(g.settings),
      )
  } catch {
    /* Unreadable settings grant nothing. */
  }
  return []
}

// The session router supplies the authenticated account, never a body field.
export async function handleMessageMiddleware(
  req: Request,
  db: Db,
  userId: string,
): Promise<Response> {
  if (!userId || req.headers.has("authorization"))
    return new Response(null, { status: 401 })
  if (req.method !== "GET" && req.method !== "PUT")
    return new Response(null, { status: 405 })
  const body: unknown =
    req.method === "PUT" ? await req.json().catch(() => null) : null
  const saved = grants(db, userId)
  const rows = db.installedPlugins(userId).flatMap((row) => {
    const p = permissions(row)
    return p ? [{ row, permissions: p, digest: fingerprint(row) }] : []
  })
  if (req.method === "PUT") {
    if (!record(body) || !settings(body.settings)) {
      return Response.json(
        { error: "Invalid middleware settings" },
        { status: 400 },
      )
    }
    const item = rows.find(
      ({ row }) => row.pluginId === body.pluginId && row.id === body.installId,
    )
    if (!item || item.digest !== body.digest || (!item.row.enabled && body.settings.enabled)) {
      return Response.json(
        { error: "Plugin unavailable or installation changed" },
        { status: 409 },
      )
    }
    const { row, digest } = item
    const next = saved.filter(
      (g) =>
        g.pluginId !== row.pluginId &&
        rows.some((r) => r.row.id === g.installId && r.digest === g.digest),
    )
    next.push({
      pluginId: row.pluginId,
      installId: row.id,
      digest,
      settings: body.settings,
      revision: randomUUID(),
    })
    db.setSetting(`message_middleware:${userId}`, JSON.stringify(next))
  }
  const current = req.method === "PUT" ? grants(db, userId) : saved
  const plugins = rows.map(({ row, permissions, digest }) => {
    const grant = current.find(
      (g) =>
        g.pluginId === row.pluginId &&
        g.installId === row.id &&
        g.digest === digest,
    )
    return {
      pluginId: row.pluginId,
      installId: row.id,
      enabled: row.enabled,
      digest,
      name:
        typeof row.manifest.name === "string"
          ? row.manifest.name
          : row.pluginId,
      permissions,
      settings: grant?.settings ?? defaults,
      last: grant && diagnostics.get(db)?.get(grant.revision),
    }
  })
  return Response.json(
    { plugins },
    { headers: { "Cache-Control": "no-store" } },
  )
}

function active(
  db: Db,
  userId: string,
  events: string[],
  threadId?: string,
): Plugin[] {
  const result: Plugin[] = []
  for (const grant of grants(db, userId)) {
    const { enabled, scope, target } = grant.settings
    if (!enabled) continue
    const row = db.installedPlugin(userId, grant.pluginId)
    if (!row?.enabled || row.id !== grant.installId) continue
    const p = permissions(row)
    if (
      !p ||
      !events.some((e) => listens(p, e)) ||
      fingerprint(row) !== grant.digest
    )
      continue
    if (threadId !== undefined) {
      if (scope === "thread" && threadId !== target) continue
      if (
        scope === "persona" &&
        db.threadPersona(userId, threadId)?.personaId !== target
      )
        continue
      if (
        scope === "folder" &&
        !db
          .threadDirAssignments(userId)
          .some((a) => a.sessionId === threadId && a.dirId === target)
      )
        continue
    }
    result.push({ ...grant, permissions: p })
  }
  return result.sort(
    (a, b) =>
      a.settings.priority - b.settings.priority ||
      a.pluginId.localeCompare(b.pluginId, "en"),
  )
}

function listens(p: Permissions, event: string) {
  return (
    p.events.includes(event) &&
    (event !== "message.stream" || p.stream === true)
  )
}

export function hasMessageEvent(
  db: Db,
  userId: string,
  event: string,
): boolean {
  return active(db, userId, [event]).length > 0
}

type Action =
  | { action: "allow" }
  | { action: "cancel" | "confirm"; reason?: string }
  | { action: "modify"; text: string; reason?: string }

function validate(
  value: unknown,
  p: Permissions,
  observing: boolean,
): Action | undefined {
  if (!record(value)) return
  const { action, reason, text } = value
  if (action === "allow" && Object.keys(value).length === 1) return { action }
  if (
    observing ||
    (reason !== undefined &&
      (typeof reason !== "string" || reason.length > 1000))
  )
    return
  if (
    Object.keys(value).some(
      (k) =>
        k !== "action" &&
        k !== "reason" &&
        !(action === "modify" && k === "text"),
    )
  )
    return
  if (
    action === "modify" &&
    p.modify &&
    typeof text === "string" &&
    text.trim() &&
    text.length <= 256_000
  )
    return { action, text, reason }
  if (action === "confirm" || (action === "cancel" && p.cancel))
    return { action, reason }
}

type Payload = {
  event: string
  threadId: string
  text: string
  messageId?: string
}

async function invoke(
  db: Db,
  userId: string,
  plugin: Plugin,
  payload: Payload,
  deadline: number,
  observing: boolean,
) {
  const start = performance.now()
  const budget = Math.min(1500, deadline - start)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let result: Action | undefined
  let action = "error"
  try {
    if (budget <= 0) {
      action = "timeout"
      return
    }
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error("timeout"))
      }, budget)
    })
    const reqPromise = postMiddleware(
      db,
      userId,
      plugin.pluginId,
      plugin.installId,
      payload,
      controller.signal,
      () => active(db, userId, [payload.event], payload.threadId).some(g => g.revision === plugin.revision),
    )
    // Prevent UnhandledPromiseRejection if timeout wins Promise.race first.
    reqPromise.catch(() => {})
    const reply = await Promise.race([reqPromise, timeout])
    result = validate(reply, plugin.permissions, observing)
    action = result?.action ?? "invalid"
    return result
  } catch {
    if (controller.signal.aborted) action = "timeout"
  } finally {
    clearTimeout(timer)
    let last = diagnostics.get(db)
    if (!last) diagnostics.set(db, (last = new Map()))
    if (last.size >= 1024) last.delete(last.keys().next().value!)
    last.set(plugin.revision, {
      event: payload.event,
      action,
      ms: Math.round(performance.now() - start),
      at: Date.now(),
    })
  }
}

// Only the reviewed output is retained. A restart invalidates pending reviews.
const reviews = new Map<
  string,
  { db: Db; binding: string; text: string; expires: number }
>()
type Result = { text: string; response?: Response }

function conflict(text: string): Result {
  return {
    text,
    response: Response.json(
      {
        code: "middleware_stale",
        error: "Review expired or configuration changed. Submit again.",
      },
      { status: 409 },
    ),
  }
}

export async function interceptMessage(
  db: Db,
  userId: string,
  threadId: string,
  text: string,
  events: string[],
  approval?: string,
  opts?: { trustedInternal?: boolean },
): Promise<Result> {
  return run(db, userId, threadId, text, events, false, approval, undefined, opts?.trustedInternal ?? true)
}

export async function observeMessage(
  db: Db,
  userId: string,
  threadId: string,
  event: string,
  text: string,
  messageId?: string,
): Promise<void> {
  await run(db, userId, threadId, text, [event], true, undefined, messageId).catch(() => {})
}

export function middlewareEnabled(db: Db, userId: string) {
  return grants(db, userId).some(g => g.settings.enabled)
}

// Display-only replacements never become prompt history or interactive markup.
export async function displayMessage(db: Db, userId: string, threadId: string, messageId: string, original: string) {
  const event = "message.beforeRender"
  const plugins = active(db, userId, [event], threadId)
  const deadline = performance.now() + 4000
  const sources: string[] = []
  let text = original
  for (const plugin of plugins) {
    const result = await invoke(db, userId, plugin, {event, threadId, messageId, text}, deadline, false)
    if (hash(active(db, userId, [event], threadId)) !== hash(plugins)) return
    if (result?.action === "cancel") return { text: null, sources: [...sources, plugin.pluginId] }
    if (result?.action === "modify") {
      sources.push(plugin.pluginId)
      text = result.text
    }
  }
  if (sources.length) return {text, sources}
}

async function run(
  db: Db,
  userId: string,
  threadId: string,
  original: string,
  events: string[],
  observing: boolean,
  approval?: string,
  messageId?: string,
  trustedInternal = true,
): Promise<Result> {
  const pending = approval !== undefined ? reviews.get(approval) : undefined
  if (approval !== undefined) reviews.delete(approval)
  if (
    !threadId ||
    (trustedInternal && isInternalPrompt(original)) ||
    db.sandboxBySession(threadId)
  ) {
    return approval !== undefined ? conflict(original) : { text: original }
  }
  const plugins = active(db, userId, events, threadId)
  if (!plugins.length)
    return approval !== undefined ? conflict(original) : { text: original }
  const config = hash(plugins)
  const binding = observing
    ? ""
    : hash([userId, threadId, original, events, config])
  if (approval !== undefined) {
    return pending?.db === db &&
      pending.expires > Date.now() &&
      pending.binding === binding
      ? { text: pending.text }
      : conflict(original)
  }

  const deadline = performance.now() + 4000
  const reasons: string[] = []
  let text = original
  for (const event of events) {
    for (const plugin of plugins) {
      if (!listens(plugin.permissions, event)) continue
      const payload = {
        event,
        threadId,
        text,
        ...(messageId !== undefined && { messageId }),
      }
      const result = await invoke(
        db,
        userId,
        plugin,
        payload,
        deadline,
        observing,
      )
      // A grant can be revoked while the preceding page is responding.
      if (hash(active(db, userId, events, threadId)) !== config)
        return conflict(original)
      if (observing || result?.action === "allow") continue
      if (!result) {
        if (plugin.settings.failure === "skip") continue
        return {
          text: original,
          response: Response.json(
            {
              code: "middleware_failed",
              error: `${plugin.pluginId} failed to check the message.`,
            },
            { status: 502 },
          ),
        }
      }
      if (result.action === "cancel") {
        return {
          text: original,
          response: Response.json(
            {
              code: "middleware_cancelled",
              error:
                result.reason || `${plugin.pluginId} cancelled the message.`,
            },
            { status: 422 },
          ),
        }
      }
      if (result.action === "modify") text = result.text
      reasons.push(
        `${plugin.pluginId}: ${result.reason || (result.action === "modify" ? "Modified message" : "Confirmation requested")}`,
      )
    }
  }
  if (!reasons.length) return { text }
  const token = randomUUID()
  if (reviews.size >= 256) reviews.delete(reviews.keys().next().value!)
  reviews.set(token, { db, binding, text, expires: Date.now() + 120_000 })
  setTimeout(() => reviews.delete(token), 120_000).unref()
  return {
    text: original,
    response: Response.json(
      {
        code: "middleware_review",
        error: "Review this message before sending.",
        token,
        text,
        original,
        reasons,
      },
      { status: 409 },
    ),
  }
}
