import { beginOAuth, cancelOAuth, finishOAuth, oauthProfile, refreshOAuth } from "./connector-oauth"
import { managedProviderConfig } from "./managed-ai"
import { createHash } from "node:crypto"
import type { Db, InstalledPlugin, User } from "@open-bot/db"
import { type PluginProviderModel, validPluginProviders, validProviderModelId } from "@open-bot/plugin-kit"
import { mergeInferenceProviders } from "./docker"
import { reconcileSelections } from "./inference-selection"
import { restartForInference } from "./inference-restart"
import type { EventHub } from "./events"
import { providerRequest, wires } from "./plugin-provider-network"
import { runAdapter } from "./inference-adapter"
import { clearPool, editPool, pooledRequest, poolSecrets, poolStatus, replacePrimary } from "./inference-pool"
import { runExternal } from "./cli-bridge/external"
import { teamMode, teamWriteLocked } from "./team"
import { services } from "@open-bot/plugin-kit"

type ServiceKind = keyof typeof services
const serviceKey = (uid: string, kind: ServiceKind) => `plugin-service:${uid}:${kind}`

// A missing selection allows built-ins. A broken selection must not route
// private input to another destination without an explicit reset.
export function selectedService(db: Db, uid: string, kind: ServiceKind, caller=()=>true) {
  const slot = serviceKey(uid, kind)
  const raw = db.getSetting(slot)
  if (!raw || teamMode(db) === "team") return null
  const user = db.userById(uid)
  const { id, model } = JSON.parse(raw)
  const d = user && entries(db, user).find(e => e.id === id && e.p.kind === kind)
  const spec = d?.models.get(model)
  if (!d?.active || !spec) throw Error("Plugin service unavailable")
  const current = () => caller() && db.getSetting(slot) === raw && stillCurrent(db, uid, d, spec.id)
  return {
    id: d.id, model: spec.id, dimension: spec.dimension,
    // Keep approval state off serialized service metadata. A reconnect can
    // reuse the same ID and model, even within one timestamp tick.
    approvalRevision: () => createHash("sha256")
      .update(JSON.stringify([d.frameRevision, d.revision, d.key])).digest("hex"),
    async request(body: Record<string, unknown> | FormData, signal: AbortSignal) {
      if (!current() || (body instanceof FormData ? body.get("model") : body.model) !== spec.id)
        throw Error("Plugin service changed")
      return dispatch(db, d, signal, current, (key, valid) =>
        providerRequest(d.baseUrl + services[kind].path, key, body, false, valid, signal, "adapter"))
    },
  }
}

export const pluginPrefix = "obp-"

// Commands are public operator configuration. Neither the manifest nor the
// dashboard supplies arguments, environment variables or executable paths.
function desktopRuntime(name: string, protocol: "cli" | "acp", sandbox: boolean) {
  try {
    const registry = JSON.parse(process.env.OPEN_BOT_PLUGIN_RUNTIMES || "{}")
    if (!registry || typeof registry !== "object" || Array.isArray(registry) || !Object.hasOwn(registry, name)) return null
    const item = registry[name]
    const argv = item?.argv
    if (item?.protocol !== protocol || !Array.isArray(argv) || !argv.length || argv.length > 128 ||
      argv.some(arg => typeof arg !== "string" || /[\x00-\x1f\x7f]/.test(arg) || arg.length > 16384) ||
      !argv[0].startsWith("/") || JSON.stringify(argv).length > 32768) return null
    if (sandbox !== (item.execution === "sandbox") ||
        (item.execution !== undefined && !["desktop","sandbox"].includes(item.execution))) return null
    if (sandbox && item.image !== undefined &&
        (typeof item.image !== "string" || !/^[a-z0-9][a-z0-9._:/@-]{0,254}$/.test(item.image))) return null
    return { protocol, argv: argv as string[], sandbox, image: sandbox ? item.image as string | undefined : undefined }
  } catch { return null }
}

function declarations(row: InstalledPlugin) {
  const list = row.manifest.providers
  if (!validPluginProviders(list) || !/^[a-z0-9-]{2,63}$/.test(row.pluginId)) return []
  return list.flatMap(p => {
    const source = p.protocol === "adapter" ? row.applied.inferenceAdapters?.[p.entry] : undefined
    if (p.protocol === "adapter" && (typeof source !== "string" || !source)) return []
    const digest = source && createHash("sha256").update(source).digest("hex")
    const runtime = p.protocol === "cli" || p.protocol === "acp" ? desktopRuntime(p.runtime, p.protocol, p.execution === "sandbox") : undefined
    const sandbox = "execution" in p && p.execution === "sandbox"
    const baseUrl = p.runtime ? `${sandbox ? "sandbox" : "desktop"}://${p.runtime}` : p.protocol === "adapter" ? p.baseUrl : p.baseUrl!.replace(/\/$/, "")
    const vault = p.auth.type === "api-key" ? p.auth.vault : null
    const header = p.auth.type === "api-key" ? p.auth.header : undefined
    const oauth = p.auth.type === "api-key" ? p.auth.oauth : undefined
    const profile=oauth?oauthProfile(oauth,baseUrl):null
    const binding = createHash("sha256").update(JSON.stringify([
      row.id, row.pluginId, p.id, baseUrl, vault, !!p.discovery,
      ...(p.kind === "chat" ? [] : [p.kind, services[p.kind].path]),
      // Preserve existing Chat Completions consent and thread IDs.
      ...(p.protocol === "openai-compatible" ? [] : [p.protocol]),
      ...(oauth ? [oauth] : []),
      ...(header ? [header] : []),
      ...(p.discovery && (p.discovery.path !== "/models" || p.discovery.list || p.discovery.id)
        ? [p.discovery.path, p.discovery.list, p.discovery.id] : []),
      ...(digest ? [p.entry, digest] : []),
    ])).digest("hex")
    // A stale thread reference cannot silently follow an endpoint change.
    // A stable slot lets owners revoke even after the operator removes a command.
    const revision = oauth ? createHash("sha256").update(JSON.stringify([binding,profile])).digest("hex") : runtime ? createHash("sha256").update(JSON.stringify([binding, runtime.argv, ...(runtime.image ? [runtime.image] : [])])).digest("hex") : binding
    const id = `${pluginPrefix}${row.pluginId}-${p.id}-${revision.slice(0, 24)}`
    // ':' cannot occur in a plugin vault permission or a built-in key slug.
    return [{ id, slot: `inference:${binding}`, baseUrl, vault, p, header, oauth, profile, source, digest, runtime, target: p.runtime || oauth ? `${baseUrl}#${revision}` : baseUrl }]
  })
}

function entries(db: Db, user: User, plugin?:string) {
  const chatLocked = teamWriteLocked(db, user.role)
  const rows=plugin?[db.installedPlugin(user.id,plugin)].filter((row):row is InstalledPlugin=>!!row):db.installedPlugins(user.id)
  return rows.flatMap(row => declarations(row).map(d => {
    const locked = d.p.kind === "chat" ? chatLocked : teamMode(db) === "team"
    const saved = db.getUserKey(user.id, d.slot)
    const authorized = (!d.oauth || !!d.profile) && d.runtime !== null && saved?.baseUrl === d.target && (!d.vault || !!saved.apiKey)
    const models = new Map<string, PluginProviderModel>()
    for (const m of d.p.models ?? []) models.set(m.id, m)
    if (authorized && d.p.discovery) {
      const ids = JSON.parse(db.getSetting(d.slot) || "[]")
      if (Array.isArray(ids)) for (const id of ids.slice(0, 128)) {
        if (validProviderModelId(id) && !models.has(id)) models.set(id, { id })
      }
    }
    return { ...d, models, authorized, locked, enabled: row.enabled, plugin: row.pluginId, userId: user.id,
      frameRevision:row.frameRevision, staleGrant: !!(d.p.runtime || d.oauth) && !!saved && !authorized,
      active: authorized && row.enabled && !locked && !user.disabled,
      key: d.vault ? saved?.apiKey ?? "" : "", revision: d.oauth ? saved?.accountId : saved?.updatedAt }
  }))
}

// Projection for the host-owned activation card. Never pass the private entry
// (which contains provider credentials) to a browser, tool or run journal.
export function activationTarget(db:Db,user:User,plugin:string,provider:string) {
  const d=entries(db,user,plugin).find(e=>e.p.id===provider)
  if(!d)return
  return {id:d.id,baseUrl:d.baseUrl,needsKey:!!d.vault,oauth:!!d.oauth,
    available:!d.locked && d.enabled && d.runtime!==null && (!d.oauth||!!d.profile),active:d.active,
    protocol:d.p.protocol, command:d.runtime?.argv, image:d.runtime?.image,
    revision:d.revision}
}

// Public catalog deliberately projects only non-secret metadata. Provider
// credentials and the adapter source stay in this module.
export function connectorEntries(db:Db,user:User,only?:{plugin?:string;provider:string;model:string}) {
  return entries(db,user,only?.plugin).filter(d=>d.active && (!only || only.provider===d.id)).flatMap(d => {
    const mode = d.runtime ? (d.runtime.sandbox ? "sandbox" : "desktop") : "inference"
    const wire = wires[d.p.protocol].path
    const selected = d.p.kind === "chat" ? null : db.getSetting(serviceKey(user.id,d.p.kind))
    return [...d.models.values()].filter(m=>!only || m.id===only.model).filter(m => d.p.kind === "chat" ||
      selected === JSON.stringify({id:d.id,model:m.id})).map(m => ({
        provider:d.id, model:m.id, kind:d.p.kind, destination:d.baseUrl, mode, wire,
        revision:String(d.revision)+":"+d.frameRevision, plugin:d.plugin, name:d.p.name,
        context:m.context, output:m.output, dimension:m.dimension,
        capabilities:wire === "chat/completions" && !d.runtime ? m.capabilities : undefined,
      }))
  })
}

export function inferenceConfig(db: Db, user: User) {
  return Object.fromEntries(entries(db, user).filter(d => d.p.kind === "chat" && d.active && d.models.size).map(d => [d.id, {
    name: `${d.p.name} (${d.plugin})`, npm: wires[d.p.protocol].npm,
    options: {
      baseURL: `{env:OPEN_BOT_LLM_URL}/plugins/${d.id}`,
      apiKey: "{env:OPEN_BOT_LLM_TOKEN}",
      ...(d.p.protocol === "openai-compatible" || d.p.protocol === "adapter" ? { includeReasoning: true } : {}),
    },
    models: Object.fromEntries([...d.models.values()].map(m => {
      const context = m.context ?? 128000
      return [m.id, {
        name: m.name ?? m.id, tool_call: d.runtime ? false : m.capabilities?.tools ?? true,
        reasoning: m.capabilities?.reasoning ?? false, attachment: !!m.capabilities?.vision,
        modalities: { input: m.capabilities?.vision ? ["text", "image"] : ["text"], output: ["text"] },
        limit: { context, output: m.output ?? Math.min(context, 8192) },
      }]
    })),
  }]))
}

const syncing = new Map<string, Promise<void>>()
export function syncInference(db: Db, uid: string, previous?: InstalledPlugin, hub?: EventHub) {
  if (previous) {
    const next = db.installedPlugin(uid, previous.pluginId)
    const retained = new Set(next ? declarations(next).map(d => d.slot) : [])
    for (const {slot} of declarations(previous)) if (!retained.has(slot)) {
      clearPool(db, uid, slot)
      db.clearUserKey(uid, slot)
      db.setSetting(slot, "")
    }
  }
  const run = (syncing.get(uid) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const user = db.userById(uid)
    if (!user) return
    const config = inferenceConfig(db, user)
    Object.assign(config, await managedProviderConfig(db, uid))
    reconcileSelections(db, uid, config)
    if (await mergeInferenceProviders(uid, config))
      await restartForInference(db, uid, config, hub)
  }).finally(() => { if (syncing.get(uid) === run) syncing.delete(uid) })
  syncing.set(uid, run)
  return run
}

function stillCurrent(db: Db, uid: string, d: ReturnType<typeof entries>[number], model?: string) {
  const user = db.userById(uid)
  const fresh = user && entries(db, user).find(e => e.id === d.id)
  return !!fresh?.active && fresh.key === d.key && fresh.revision === d.revision && (!model || fresh.models.has(model))
}

const failure = (status: number) => Response.json({ error: "Plugin provider unavailable" }, { status })

function validReply(protocol: keyof typeof wires, data: Record<string, unknown>) {
  if (!data || data.error) return false
  switch (protocol) {
    case "anthropic-messages": return data.type === "message" && Array.isArray(data.content)
    case "openai-responses": return data.object === "response" && Array.isArray(data.output) &&
      (data.status === "completed" || data.status === "incomplete")
    case "acp":
    case "cli":
    case "adapter":
    case "openai-compatible": return Array.isArray(data.choices) && !!data.choices[0]?.message
  }
}

type Entry = ReturnType<typeof entries>[number]
function dispatch(db: Db, d: Entry, signal: AbortSignal, current: () => boolean,
  attempt: Parameters<typeof pooledRequest>[4]) {
  return d.vault ? pooledRequest(db, d, signal, current, attempt) : attempt("", current)
}

function exchange(db: Db, d: Entry, body: Record<string, unknown> | null,
  probe: boolean, current: () => boolean, signal: AbortSignal, request: typeof providerRequest) {
  if (d.p.runtime) {
    if (!d.runtime || !body) throw Error("Unavailable runtime")
    return runExternal(d.userId, d.runtime, body, signal, probe, current)
  }
  const send = (payload: Record<string, unknown> | null, abort: AbortSignal) =>
    dispatch(db, d, abort, current, (key, valid) => request(d.baseUrl, key, payload, probe, valid, abort, d.p.protocol, { header: d.header, discovery: d.p.discovery?.path }))
  if (d.p.protocol !== "adapter") return send(body, signal)
  if (!d.source || !body || !current()) throw Error("Unavailable adapter")
  return runAdapter(d.source, body, send, signal, probe)
}

export async function inferenceChat(db: Db, user: User, id: string, body: Record<string, unknown>, signal: AbortSignal, request = providerRequest, path = "chat/completions", caller=()=>true) {
  let d = entries(db, user).find(e => e.id === id)
  if (d?.active && d.profile) {
    const before=d
    try {
      await refreshOAuth(db,d.profile,user.id,d.slot,()=>caller() && stillCurrent(db,user.id,before))
      d=entries(db,user).find(e=>e.id===id && e.revision===before.revision)
    } catch {return failure(403)}
  }
  const model = body?.model
  if (!d?.active || d.p.kind !== "chat" || wires[d.p.protocol].path !== path || typeof model !== "string" || !d.models.has(model)) return failure(403)
  try {
    const payload = d.p.protocol === "openai-responses" ? { ...body, store: false } : body
    const secrets = d.vault ? poolSecrets(db,d) : []
    const stream = await exchange(db, d, payload, false, () => caller() && stillCurrent(db, user.id, d!, model), signal, request)
    if (body.stream) return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    const data = await new Response(stream).json()
    if (!validReply(d.p.protocol, data) || secrets.some(key => JSON.stringify(data).includes(key))) return failure(502)
    return Response.json(data)
  } catch { return failure(502) }
}

export async function inferenceSettings(req: Request, db: Db, user: User, hub?: EventHub, request = providerRequest, sync = syncInference, session="", valid=()=>true) {
  const status = (syncPending = false) => Response.json({ syncPending,
    selections: Object.keys(services).flatMap(kind => {
      const raw = db.getSetting(serviceKey(user.id, kind as ServiceKind))
      return raw ? [{kind, ...JSON.parse(raw)}] : []
    }), providers: entries(db, user).map(d => ({
    kind: d.p.kind, path: d.p.kind === "chat" ? undefined : services[d.p.kind].path,
    id: d.id, plugin: d.plugin, name: d.p.name, baseUrl: d.baseUrl, vault: d.vault,
    protocol: d.p.protocol, entry: d.p.entry, digest: d.digest,
    header:d.header, oauth:d.oauth, issuer:d.profile?.token, scope:d.profile?.scope, discoveryPath:d.p.discovery?.path, sandbox:d.runtime?.sandbox, image:d.runtime?.image, runtime: d.p.runtime, argv: d.runtime?.argv, staleGrant: d.staleGrant,
    discovery: !!d.p.discovery, models: [...d.models.keys()], enabled: d.enabled,
    locked: d.locked, authorized: d.authorized,
    pool: d.active && d.vault && !d.oauth ? poolStatus(db,d) : undefined,
  })) }, { headers: { "cache-control": "no-store" } })
  if (req.method === "GET") return status()
  if (req.method !== "POST" || req.headers.get("x-open-bot-provider") !== "1") return failure(403)
  const body = await req.json().catch(() => null)
  if(!valid()) return failure(403)
  if (body?.action === "reset" && !user.disabled && typeof body.kind === "string" && Object.hasOwn(services, body.kind)) {
    const slot = serviceKey(user.id, body.kind)
    const raw = db.getSetting(slot)
    if (!raw || JSON.parse(raw).id !== body.id) return failure(409)
    db.setSetting(slot, "")
    return status()
  }
  let d = entries(db, user).find(e => e.id === body?.id)
  if (d?.active && d.profile && ["discover","test"].includes(body.action)) {
    const before=d
    try {
      await refreshOAuth(db,d.profile,user.id,d.slot,()=>valid() && stillCurrent(db,user.id,before))
      d=entries(db,user).find(e=>e.id===before.id && e.revision===before.revision)
    } catch {return failure(403)}
  }
  if (!d || body.baseUrl !== d.baseUrl) return failure(409)
  if (user.disabled || ((d.locked || !d.enabled) && body.action !== "revoke")) return failure(403)
  if (body.action === "select" && d.p.kind !== "chat") {
    if (!d.active || !d.models.has(body.model)) return failure(409)
    db.setSetting(serviceKey(user.id, d.p.kind), JSON.stringify({id:d.id, model:body.model}))
    return status()
  }
  if (["addKey", "removeKey", "poolMode"].includes(body.action)) {
    if (d.oauth || !d.active || !d.vault) return failure(403)
    return editPool(db,d,body) ? status() : failure(400)
  }
  if (body.action==="oauth-start" || body.action==="oauth-finish") {
    if (!d.profile || !session) return failure(403)
    try {
      if(body.action==="oauth-start") return Response.json(await beginOAuth(d.profile,user.id,d.id,session),
        {headers:{"cache-control":"no-store"}})
      const value=await finishOAuth(d.profile,user.id,d.id,session,body.state)
      if(!value) return failure(409)
      const account=db.userById(user.id)
      if(!valid() || !account || account.disabled || !entries(db,account).some(e=>e.id===body.id && e.enabled && !e.locked)) return failure(403)
      db.setUserKey(user.id,d.slot,{...value,baseUrl:d.target,gatewaySlug:""})
      db.setSetting(d.slot,"")
    } catch {return failure(403)}
  } else if (body.action === "authorize") {
    if (d.oauth) return failure(403)
    if (d.runtime === null) return failure(409)
    const key = d.vault ? body.key : ""
    if (d.vault && (typeof key !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(key))) return failure(400)
    const saved = db.atomic(() => {
      if (d.vault && !replacePrimary(db,d,key)) return false
      db.setSetting(d.slot, "")
      db.setUserKey(user.id, d.slot, { apiKey: key, baseUrl: d.target,
        gatewayId: "", gatewaySlug: "", gatewayToken: "", accountId: "" })
      return true
    })
    if (!saved) return failure(400)
  } else if (body.action === "revoke") {
    cancelOAuth(user.id,d.id)
    clearPool(db, user.id, d.slot)
    db.clearUserKey(user.id, d.slot)
    db.setSetting(d.slot, "")
  } else {
    if (!d.active || d.p.kind !== "chat") return failure(403)
    const discover = body.action === "discover"
    const model = d.models.keys().next().value
    if (discover ? !d.p.discovery : body.action !== "test" || !model) return failure(400)
    const current = () => stillCurrent(db, user.id, d!, discover ? undefined : model)
    try {
      const probe = d.p.protocol === "openai-responses"
        ? { model, input: "Hi", max_output_tokens: 16, stream: false, store: false }
        : { model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1, stream: false }
      const secrets = d.vault ? poolSecrets(db,d) : []
      const stream = await exchange(db, d, discover ? null : probe, true, current, req.signal, request)
      const data = await new Response(stream).json()
      if (!current() || data?.error) return failure(502)
      if (!discover) return validReply(d.p.protocol, data) ? status() : failure(502)
      const rows = data?.[d.p.discovery?.list ?? "data"]
      if (!Array.isArray(rows)) return failure(502)
      const ids = new Set<string>()
      for (const row of rows) {
        const id = row?.[d.p.discovery?.id ?? "id"]
        if (validProviderModelId(id) && !secrets.some(key => id.includes(key))) ids.add(id)
        if (ids.size === 128) break
      }
      if (!ids.size) return failure(502)
      db.setSetting(d.slot, JSON.stringify([...ids]))
    } catch { return failure(502) }
  }
  // The grant has changed at the broker, even for non-chat providers
  // that do not republish inference settings to the desktop.
  if (["authorize", "revoke", "oauth-finish"].includes(body.action))
    hub?.emit(user.id, { type: "plugin.grants.changed" })
  if (d.p.kind !== "chat") return status()
  // Authorization and revocation are already effective at the broker.
  try { await sync(db, user.id, undefined, hub) } catch { return status(true) }
  return status()
}
