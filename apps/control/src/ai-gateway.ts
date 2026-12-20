import { createHash, randomBytes } from "node:crypto"
import type { AiConfig } from "@open-bot/ai"
import type { Db, User } from "@open-bot/db"
import type { AiPermission, PluginManifest } from "@open-bot/plugin-kit"
import { readBoundedJson } from "./body-limit"
import { pageServerByToken } from "./plugin-pages"
import { resolveQuota, teamWriteLocked } from "./team"
import { type TokenUsage, teeUsage } from "./usage"
import {
  type Connected,
  invoke,
  operation,
  prepareChat,
  publicModel,
  targets,
  type Target,
} from "./connector-models"
import { type Payload, Unsupported } from "./connector-protocol"

export const gatewayBase = "/api/ai/v1"
export const grantPath = "/api/providers/grants"
type Grant = {
  id: string
  plugin: string | null
  revision?: string
  hash?: string
  target: Target
  expires: number
  calls: number
  tokens: number
  lastUsed?: number
}
type Catalog = (user: User) => Promise<Connected[]>
type Caller = {
  userId: string
  plugin: string | null
  valid: () => boolean
  hash?: string
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex")
const key = (uid: string) => "ai_grants:" + uid
const noStore = { "cache-control": "no-store" }
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: noStore })
const fail = (status: number, message: string) =>
  json({ error: { type: "connector_error", message } }, status)
const secret = () => randomBytes(32).toString("base64url")
const identity = (target: Target) => hash(JSON.stringify(target))

async function requestBody(req: Request, maxBytes: number) {
  try {
    return await readBoundedJson<Payload>(req, maxBytes)
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}
function grants(db: Db, uid: string): Grant[] {
  return JSON.parse(db.getSetting(key(uid)) || "[]")
}
function save(db: Db, uid: string, list: Grant[]) {
  db.setSetting(key(uid), JSON.stringify(list))
}
function consumers(db: Db, user: User) {
  return db.installedPlugins(user.id).flatMap((row) => {
    const scopes = (row.manifest as unknown as PluginManifest).permissions?.ai
    return row.enabled && row.frameRevision && Array.isArray(scopes)
      ? [
          {
            plugin: row.pluginId,
            revision: row.id + ":" + row.frameRevision,
            scopes,
          },
        ]
      : []
  })
}
function eligible(db: Db, user: User, g: Grant, scope?: AiPermission) {
  if (!g.plugin) return !!g.hash
  const row = db.installedPlugin(user.id, g.plugin)
  const scopes = (row?.manifest as unknown as PluginManifest | undefined)
    ?.permissions?.ai
  return (
    !!row?.enabled &&
    !!row.frameRevision &&
    row.id + ":" + row.frameRevision === g.revision &&
    Array.isArray(scopes) &&
    g.plugin !== g.target.plugin &&
    (!scope || scopes.includes(scope)) &&
    scopes.includes(operation(g.target)) &&
    (g.target.mode === "inference" ||
      scopes.includes(g.target.mode as AiPermission))
  )
}
function allowed(db: Db, user?: User | null): user is User {
  return (
    !!user &&
    !user.disabled &&
    !user.mustChangePassword &&
    !teamWriteLocked(db, user.role)
  )
}

export async function grantSettings(
  req: Request,
  db: Db,
  user: User,
  ai: AiConfig,
  catalog: Catalog,
  valid: () => boolean,
) {
  const uid = user.id
  const body = req.method === "POST" ? await requestBody(req, 8192) : null
  if (req.method === "POST" && !body) return fail(400, "Invalid JSON body")
  if (!valid()) return fail(401, "Sign in again")
  const live = () => grants(db, uid).filter((g) => g.expires > Date.now())
  if (body?.action === "revoke") {
    save(
      db,
      uid,
      live().filter((g) => g.id !== body.id),
    )
    return json({ ok: true })
  }
  const rows = live().map(
    ({ id, plugin, target, expires, calls, tokens, lastUsed }) => ({
      id,
      plugin,
      model: publicModel(target).id,
      mode: target.mode,
      expires,
      calls,
      tokens,
      lastUsed,
    }),
  )
  if (!allowed(db, user))
    return json({ grants: rows, consumers: [], models: [] })
  const connected = await catalog(user).catch(() => null)
  const current = db.userById(uid)
  if (!valid() || !allowed(db, current)) return fail(403, "Access changed")
  const all = targets(db, current, ai, connected ?? [])
  if (req.method === "GET")
    return json({
      grants: rows,
      consumers: consumers(db, current),
      desktopAvailable: !!connected,
      models: all.map((t) => ({
        ...publicModel(t),
        destination: t.destination,
        binding: identity(t),
        plugin: t.plugin,
      })),
    })
  if (
    body?.action !== "grant" ||
    ![5, 15, 60, 1440].includes(body.minutes) ||
    (body.plugin !== null && (typeof body.plugin !== "string" || !body.plugin))
  )
    return fail(400, "Invalid grant")
  const target = all.find((t) => identity(t) === body.binding)
  if (
    !target ||
    (target.mode === "desktop" &&
      (body.confirmDesktop !== true || body.minutes > 15))
  )
    return fail(409, "Review the model and execution permissions again")
  const token =
    body.plugin === null
      ? "oba_" + Buffer.from(uid).toString("base64url") + "." + secret()
      : undefined
  const grant: Grant = {
    id: crypto.randomUUID(),
    plugin: body.plugin,
    revision: body.plugin ? body.revision : undefined,
    hash: token ? hash(token) : undefined,
    target,
    expires: Date.now() + body.minutes * 60000,
    calls: 0,
    tokens: 0,
  }
  if (!eligible(db, current, grant))
    return fail(403, "Plugin permissions do not allow this model")
  const list = live()
  if (list.length >= 64) return fail(409, "Revoke an existing grant first")
  save(db, uid, [
    ...list.filter(
      (g) =>
        !grant.plugin ||
        g.plugin !== grant.plugin ||
        publicModel(g.target).id !== publicModel(target).id,
    ),
    grant,
  ])
  return json({
    id: grant.id,
    model: publicModel(target).id,
    expires: grant.expires,
    token,
  })
}

export function connectorCaller(req: Request): Caller | null {
  const page = req.headers.get("x-open-bot-page-token")
  if (page) {
    const owner = pageServerByToken(page)
    return (
      owner && {
        ...owner,
        plugin: owner.pluginId,
        valid: () => {
          const current = pageServerByToken(page)
          return (
            current?.userId === owner.userId &&
            current.pluginId === owner.pluginId
          )
        },
      }
    )
  }
  const match =
    /^Bearer (oba_([a-zA-Z0-9_-]{1,256})\.[a-zA-Z0-9_-]{43})$/i.exec(
      req.headers.get("authorization") ?? "",
    )
  if (!match) return null
  return {
    userId: Buffer.from(match[2], "base64url").toString(),
    plugin: null,
    hash: hash(match[1]),
    valid: () => true,
  }
}

const active = new Map<string, number>()
export async function handleGateway(
  req: Request,
  db: Db,
  ai: AiConfig,
  catalog: Catalog,
  caller = connectorCaller(req),
  rate = (_uid: string) => true,
  holdOpen?: () => void,
) {
  if (!caller) return fail(401, "AI grant required")
  const uid = caller.userId
  const path = new URL(req.url).pathname.slice(gatewayBase.length)
  const user = db.userById(uid)
  if (!allowed(db, user) || !caller.valid()) return fail(403, "Access denied")
  const matching = () =>
    grants(db, uid).filter(
      (g) =>
        g.expires > Date.now() &&
        g.plugin === caller.plugin &&
        (g.plugin || (caller.hash && g.hash === caller.hash)),
    )
  const matches = matching()
  if (!matches.length)
    return fail(403, "No active grant. Check Config → Providers.")
  if (!rate(uid) || (active.get(uid) ?? 0) >= 4)
    return fail(429, "Too many requests")
  const data = req.method === "POST" ? await requestBody(req, 1048576) : null
  if (req.method === "POST" && !data) return fail(400, "Invalid JSON body")
  holdOpen?.()
  const needDesktop = matches.some(
    (g) =>
      !g.target.plugin &&
      g.target.provider !== "instance" &&
      !g.target.provider.startsWith("local-"),
  )
  const connected = needDesktop ? await catalog(user).catch(() => []) : []
  const available = () => targets(db, user, ai, connected)
  const lookup = new Set(available().map(identity))
  const valid = matching().filter(
    (g) =>
      eligible(db, user, g) &&
      lookup.has(identity(g.target)) &&
      (g.target.mode !== "desktop" || !g.calls),
  )
  if (!caller.valid() || !allowed(db, db.userById(uid)))
    return fail(403, "Access changed")
  if (req.method === "GET" && path === "/models")
    return json({
      object: "list",
      data: valid
        .filter((g) => eligible(db, user, g, "models"))
        .map((g) => publicModel(g.target)),
    })
  if (req.method === "GET" && path === "/usage")
    return json({
      data: matching()
        .filter((g) => eligible(db, user, g, "usage"))
        .map((g) => ({
          model: publicModel(g.target).id,
          calls: g.calls,
          tokens: g.tokens,
          lastUsed: g.lastUsed,
        })),
    })
  if (req.method !== "POST" || !data || typeof data.model !== "string")
    return fail(400, "A model is required")
  const selected = db.desktop(uid)
  const id =
    data.model === "desktop/default"
      ? selected?.selectedProvider + "/" + selected?.selectedModel
      : data.model
  const grant = valid.find((g) => publicModel(g.target).id === id)
  if (!grant) return fail(403, "Model unavailable or not granted")
  const quota = user.role !== "admin" && resolveQuota(db, uid, Date.now())
  if (quota && quota.over && quota.behavior === "block")
    return fail(429, "Weekly quota reached")
  if ((active.get(uid) ?? 0) >= 4)
    return fail(429, "Too many concurrent requests")
  if (grant.target.kind === "chat") {
    try {
      prepareChat(grant.target, path, data)
    } catch {
      return fail(400, "Unsupported operation, parameter or model capability")
    }
  }
  const grantId = grant.id
  const target = grant.target
  const abort = new AbortController()
  const signal = AbortSignal.any([
    req.signal,
    abort.signal,
    AbortSignal.timeout(300000),
  ])
  const current = () => {
    try {
      const account = db.userById(uid)
      return (
        !signal.aborted &&
        caller.valid() &&
        allowed(db, account) &&
        matching().some((g) => g.id === grantId && eligible(db, account, g)) &&
        targets(db, account, ai, connected, target).some(
          (t) => identity(t) === identity(target),
        )
      )
    } catch {
      return false
    }
  }
  if (!current()) return fail(403, "Access changed")
  // Reserve the single desktop turn synchronously before any provider I/O.
  const list = grants(db, uid)
  const row = list.find((g) => g.id === grantId)!
  row.calls++
  row.lastUsed = Date.now()
  save(db, uid, list)
  active.set(uid, (active.get(uid) ?? 0) + 1)
  const watcher = setInterval(() => {
    if (!current()) abort.abort()
  }, 500)
  let ended = false
  function finish(usage: TokenUsage | null) {
    if (ended) return
    ended = true
    clearInterval(watcher)
    signal.removeEventListener("abort", cancel)
    const left = (active.get(uid) ?? 1) - 1
    if (left) active.set(uid, left)
    else active.delete(uid)
    try {
      const list = grants(db, uid)
      const saved = list.find((g) => g.id === grantId)
      if (saved && usage) {
        saved.tokens += usage.totalTokens
        save(db, uid, list)
      }
      db.recordUsage({
        userId: uid,
        createdAt: Date.now(),
        kind: target.kind === "embedding" ? "embed" : "chat",
        promptTokens: usage?.promptTokens ?? 0,
        completionTokens: usage?.completionTokens ?? 0,
        totalTokens: usage?.totalTokens ?? 0,
      })
    } catch {
      /* accounting must not mask a provider error */
    }
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  function cancel() {
    void reader?.cancel().catch(() => {})
    finish(null)
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const result = await invoke(
      target,
      path,
      data,
      db,
      user,
      ai,
      signal,
      current,
    )
    if (!current() || !result.ok || !result.body) throw Error()
    const metered = teeUsage(result.body)
    reader = metered.stream.getReader()
    void metered.usage.then(finish)
    const stream = new ReadableStream<Uint8Array>({
      async pull(c) {
        try {
          const item = await reader!.read()
          if (!current()) throw Error()
          if (item.done) c.close()
          else c.enqueue(item.value)
        } catch {
          abort.abort()
          c.error(Error("AI request interrupted"))
        }
      },
      cancel() {
        abort.abort()
      },
    })
    return new Response(stream, {
      headers: {
        ...noStore,
        "content-type": data.stream ? "text/event-stream" : "application/json",
        ...(quota && quota.over ? { "x-open-bot-quota": "warn" } : {}),
      },
    })
  } catch (e) {
    abort.abort()
    return e instanceof Unsupported
      ? fail(400, "Unsupported operation, parameter or model capability")
      : fail(502, "Connector unavailable")
  }
}
