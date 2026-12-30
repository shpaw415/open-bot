import { createHash, randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
import { readBoundedJson } from "./body-limit"
import { getTeamConfig, teamMode } from "./team"

const origin = "https://ai.m2-tech.cloud"
const pairs = new Map<
  string,
  { proof: string; code: string; expires: number }
>()
const setting = (db: Db, id: string) =>
  teamMode(db) === "team" ? "managed_ai_team" : `managed_ai:${id}`

export type ManagedVoiceOffer = {
  key: string
  billing: "subscription" | "payg"
  creditsPerMinute: number
  maxDurationSeconds: number
  gatewayUrl: string
}

export type ManagedVoiceReason =
  | "not_connected"
  | "voice_unavailable"
  | "insufficient_credits"
  | "gateway_unreachable"

export type ManagedVoiceResult =
  | { ok: true; offer: ManagedVoiceOffer }
  | { ok: false; reason: ManagedVoiceReason }

type CapabilitiesPayload = {
  plan: string
  credits: number
  chat: { id: string; model: string }[]
  [feature: string]: unknown
}

export function managedKey(db: Db, id: string) {
  return db.getSetting(setting(db, id)) || null
}

export function managedOrigin() {
  const raw = process.env.OPEN_BOT_AI_ORIGIN?.trim()
  if (!raw) return origin
  try {
    const parsed = new URL(raw)
    if (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" &&
        ["127.0.0.1", "localhost"].includes(parsed.hostname))
    ) {
      return parsed.origin
    }
  } catch {
    /* fall back to canonical origin */
  }
  return origin
}

async function fetchCapabilities(key: string, signal?: AbortSignal): Promise<CapabilitiesPayload> {
  const base = managedOrigin()
  const response = await fetch(`${base}/v1/capabilities`, {
    headers: { authorization: `Bearer ${key}`, "x-open-bot-chat-profiles": "1" },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error("connection failed")
  const data = await readBoundedJson<CapabilitiesPayload>(response, 1024 * 1024)
  if (!Array.isArray(data.chat) || !Number.isFinite(data.credits))
    throw new Error("invalid catalog")
  return data
}

export async function managedSearchAvailable(key: string, signal: AbortSignal) {
  return (await fetchCapabilities(key, signal)).webSearch === true
}

type ChatProfile = {
  id: string
  model: string
  tools: boolean
  vision: boolean
  context: number
  output: number
}

function chatProfiles(data: CapabilitiesPayload): ChatProfile[] {
  if (!Array.isArray(data.chatProfiles) || typeof data.autoAvailable !== "boolean") throw Error("invalid profiles")
  const seen = new Set(["auto"])
  return data.chatProfiles.slice(0, 1024).flatMap((m): ChatProfile[] => {
    // The desktop transport streams. Leave non-streaming models to API clients.
    if (!m || !modelId(m.id) || seen.has(m.id) || m.streaming !== true ||
        typeof m.model !== "string" || m.model.length > 256 ||
        typeof m.vision !== "boolean" || typeof m.tools !== "boolean" ||
        !Number.isSafeInteger(m.context) || m.context < 1 || m.context > 4_194_304 ||
        !Number.isSafeInteger(m.output) || m.output < 1 || m.output > Math.min(m.context, 16_384)) return []
    seen.add(m.id)
    return [{ id: m.id, model: m.model, vision: m.vision, tools: m.tools, context: m.context, output: m.output }]
  })
}

async function capabilities(key: string) {
  const data = await fetchCapabilities(key)
  const chat = data.chatProfiles === undefined
    ? data.chat.filter(m => modelId(m?.id) && !m.id.startsWith("custom-") && m.id !== "auto")
        .map(m => ({ id: m.id, model: m.model }))
    : chatProfiles(data)
  return {
    plan: data.plan,
    credits: data.credits,
    meshy: Array.isArray(data.meshy) ? data.meshy.filter(v => typeof v === "string") : [],
    features: Object.keys(data).filter(k => k !== "autoAvailable" && data[k] === true),
    autoAvailable: data.autoAvailable === true || (data.autoAvailable === undefined && data.chatProfiles === undefined && !!chat.length),
    chat,
  }
}

// Chat provider choice stored on the Open-bot AI account (portal → Providers).
export const managedProviders = ["all", "workers-ai", "openai", "openrouter", "anthropic", "google"] as const
export type ManagedProvider = (typeof managedProviders)[number] | `custom-${string}`
export type ManagedProviderInfo = { id: Exclude<ManagedProvider, "all">; plus: boolean; available: boolean; models: string[] }
const validProvider = (v: unknown): v is ManagedProvider => managedProviders.some(p => p === v) ||
  typeof v === "string" && /^custom-[a-z0-9][a-z0-9-]{0,30}$/.test(v)
const modelId = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9.-]{0,99}$/.test(v)

function providerPayload(data: unknown): { provider?: ManagedProvider; providers?: ManagedProviderInfo[] } {
  if (!data || typeof data !== "object") return {}
  const { provider, providers } = data as Record<string, unknown>
  if (!validProvider(provider) || !Array.isArray(providers)) return {}
  return {
    provider,
    providers: providers.slice(0, 48).flatMap((p): ManagedProviderInfo[] => {
      const { id, plus, available, models } = (p ?? {}) as Record<string, unknown>
      if (!validProvider(id) || id === "all" || typeof plus !== "boolean" || typeof available !== "boolean" || !Array.isArray(models)) return []
      return [{ id, plus, available, models: models.filter(modelId).slice(0, 1024) }]
    }),
  }
}

// Older portals have no /v1/provider: the picker just stays hidden.
async function providerState(key: string) {
  try {
    const response = await fetch(`${managedOrigin()}/v1/provider`, {
      headers: { authorization: `Bearer ${key}`, "x-open-bot-chat-profiles": "1" }, redirect: "error", signal: AbortSignal.timeout(5000),
    })
    return response.ok ? providerPayload(await readBoundedJson(response, 1024 * 1024)) : {}
  } catch {
    return {}
  }
}

// Dashboard view: catalog first; provider details only when the account answered.
async function accountStatus(key: string) {
  const data = await capabilities(key).catch(() => null)
  if (!data) return { unavailable: true }
  return { ...data, ...(await providerState(key)) }
}

async function chooseProvider(key: string, provider: ManagedProvider) {
  const response = await fetch(`${managedOrigin()}/v1/provider`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ provider }),
  }).catch(() => null)
  if (response?.ok) return null
  if (response?.status === 403) return Response.json({ error: "plus_required" }, { status: 403 })
  if (response?.status === 400) return Response.json({ error: "invalid_provider" }, { status: 400 })
  return Response.json({ error: "connection_failed" }, { status: 502 })
}

export async function managedVoiceOffer(db: Db, id: string): Promise<ManagedVoiceResult> {
  const key = managedKey(db, id)
  if (!key) return { ok: false, reason: "not_connected" }
  const base = managedOrigin()
  try {
    const response = await fetch(base + "/v1/realtime/availability", {
      headers: { authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw Error()
    const { available, billing, creditsPerMinute, maxDurationSeconds } = await response.json()
    if (available !== true || !["payg","subscription"].includes(billing) ||
        !Number.isFinite(creditsPerMinute) || creditsPerMinute <= 0 ||
        !Number.isSafeInteger(maxDurationSeconds) || maxDurationSeconds < 1 || maxDurationSeconds > 120)
      return { ok: false, reason: "voice_unavailable" }
    const url = new URL(process.env.OPEN_BOT_COMPANION_REALTIME_URL || base.replace(/^http/, "ws") + "/v1/realtime")
    if (url.protocol !== "wss:" && !(url.protocol === "ws:" && ["localhost","127.0.0.1"].includes(url.hostname)))
      return { ok: false, reason: "voice_unavailable" }
    return { ok: true, offer: { key, billing, creditsPerMinute, maxDurationSeconds, gatewayUrl: url.href } }
  } catch {
    return { ok: false, reason: "gateway_unreachable" }
  }
}

export function suiteKey(db: Db, id: string) {
  return db.getSetting(setting(db,id) + ":suite") === "1" ? managedKey(db,id) : null
}

export function managedCatalog(ids: string[], profiles: ChatProfile[] = []) {
  const index = new Map(profiles.map(p => [p.id, p]))
  return {
    name: "Open-bot AI", npm: "@ai-sdk/openai-compatible",
    options: { baseURL: "{env:OPEN_BOT_LLM_URL}", apiKey: "{env:OPEN_BOT_LLM_TOKEN}" },
    models: Object.fromEntries(ids.filter(m => !m.startsWith("obai-custom-") || index.has(m.slice(5))).map(model => {
      const id = model.slice(5)
      const profile = index.get(id)
      const vision = profile?.vision ?? (id === "auto" || id === "mistral" || /^(gpt|gemini|claude)-/.test(id))
      return [model, {
        name: id === "auto" ? "Auto" : id, tool_call: profile?.tools ?? true, attachment: vision,
        modalities: { input: vision ? ["text","image"] : ["text"], output: ["text"] },
        limit: { context: profile?.context ?? 128000, output: profile?.output ?? 16384 },
      }]
    })),
  }
}

export function managedRequest(key: string, uid: string, path: string, body: unknown, signal: AbortSignal, requestId: string = crypto.randomUUID()) {
  return fetch(managedOrigin() + "/v1/" + path, {
    method: "POST", redirect: "error", signal,
    headers: { authorization: "Bearer " + key, "content-type": "application/json",
      "x-open-bot-member": uid, "idempotency-key": requestId },
    body: JSON.stringify(body),
  })
}

export async function managedSettings(
  req: Request,
  db: Db,
  user: { id: string; role: string },
) {
  const slot = setting(db, user.id)
  const team = slot === "managed_ai_team"
  const editable = !team || user.role === "admin"
  const key = db.getSetting(slot)
  const state = { suite: !!suiteKey(db,user.id), team, editable, origin, connected: !!key }
  if (req.method === "GET") {
    if (!key || !editable) return Response.json(state)
    return Response.json({ ...state, ...(await accountStatus(key)) })
  }
  if (!editable) return Response.json({ error: "team_locked" }, { status: 403 })
  const body = (await req.json().catch(() => null)) as {
    key?: unknown
    team?: unknown
    suite?: unknown
    action?: unknown
    code?: unknown
    provider?: unknown
  } | null
  if (body?.team !== team)
    return Response.json({ error: "mode_changed" }, { status: 409 })
  if (req.method === "PUT" && key && body.action === "refresh") {
    return Response.json({ ...state, ...(await accountStatus(key)) })
  }
  if (req.method === "PUT" && key && body.action === "provider") {
    if (!validProvider(body.provider)) return Response.json({ error: "invalid_provider" }, { status: 400 })
    const refused = await chooseProvider(key, body.provider)
    if (refused) return refused
    // A successful PUT makes server.ts re-sync the OpenCode catalog with the new model list.
    return Response.json({ ...state, ...(await accountStatus(key)) })
  }
  if (req.method === "PUT" && key && body.action === "services" && typeof body.suite === "boolean") {
    db.setSetting(slot + ":suite", body.suite ? "1" : "")
    return Response.json({ ...state, suite: body.suite, ...(await accountStatus(key)) })
  }
  const pairId = `${slot}:${user.id}`
  if (req.method === "POST" && body.action === "pair" && !key) {
    const proof = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(proof).digest("base64url")
    const code = randomBytes(6).toString("hex").toUpperCase()
    pairs.set(pairId, { proof, code, expires: Date.now() + 600000 })
    return Response.json({ url: `${origin}/#pair=${code}.${challenge}`, code })
  }
  if (req.method === "PUT" && body.action === "claim" && !key) {
    const pending = pairs.get(pairId)
    if (
      !pending ||
      pending.expires <= Date.now() ||
      (body.code !== undefined && body.code !== pending.code)
    )
      return Response.json({ error: "expired" }, { status: 409 })
    const r = await fetch(`${origin}/pair/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ proof: pending.proof }),
      signal: AbortSignal.timeout(5000),
    })
    if (r.status === 409)
      return Response.json({ error: "not_approved" }, { status: 409 })
    if (!r.ok)
      return Response.json({ error: "portal_unavailable" }, { status: 503 })
    body.key = ((await r.json()) as { key: string }).key
    if (pairs.get(pairId) !== pending)
      return Response.json({ error: "expired" }, { status: 409 })
    const issued = body.key
    if (typeof issued !== "string" || !/^obai_[\w-]{43}$/.test(issued))
      return Response.json({ error: "invalid_key" }, { status: 502 })
    if (setting(db, user.id) !== slot || db.getSetting(slot) !== key)
      return Response.json({ error: "settings_changed" }, { status: 409 })
    // Commit the single-use claim before waiting for the catalog.
    db.setSetting(slot, issued)
    state.suite = body.suite === true
    db.setSetting(slot + ":suite", state.suite ? "1" : "")
    pairs.delete(pairId)
    const data = await accountStatus(issued)
    if (setting(db, user.id) !== slot || db.getSetting(slot) !== issued)
      return Response.json({ error: "settings_changed" }, { status: 409 })
    return Response.json({ ...state, ...data, connected: true })
  }
  if (body.action === "claim")
    return Response.json({ error: "settings_changed" }, { status: 409 })
  if (req.method === "DELETE") {
    pairs.delete(pairId)
    db.setSetting(slot, "")
    db.setSetting(slot + ":suite", "")
    state.suite = false
    return Response.json({ ...state, connected: false })
  }
  if (
    req.method !== "PUT" ||
    typeof body.key !== "string" ||
    !/^obai_[\w-]{43}$/.test(body.key)
  )
    return Response.json({ error: "invalid_key" }, { status: 400 })
  const data = await capabilities(body.key).catch(() => null)
  if (!data)
    return Response.json({ error: "connection_failed" }, { status: 502 })
  if (setting(db, user.id) !== slot || db.getSetting(slot) !== key)
    return Response.json({ error: "settings_changed" }, { status: 409 })
  db.setSetting(slot, body.key)
  state.suite = body.suite === true
  db.setSetting(slot + ":suite", state.suite ? "1" : "")
  pairs.delete(pairId)
  return Response.json({ ...state, ...data, ...(await providerState(body.key)), connected: true })
}

export async function managedProfiles(db: Db, id: string) {
  const key = managedKey(db, id)
  if (!key) return { ids: [], profiles: [] }
  const data = await capabilities(key)
  const ids = data.chat.map(m => "obai-" + m.id)
  if (data.autoAvailable) ids.unshift("obai-auto")
  const profiles = data.chat.filter((m): m is ChatProfile => "tools" in m)
  return { ids, profiles }
}

// An absent managed entry tells the desktop merger to preserve the last
// synchronized catalog. Only a successful lookup can clear its defaults.
export async function managedProviderConfig(db: Db, id: string) {
  const key = managedKey(db, id)
  if (!key) return {}
  const snapshot = await managedProfiles(db, id).catch(() => null)
  if (!snapshot || managedKey(db, id) !== key) return {}
  return { "open-bot-ai": managedCatalog(snapshot.ids, snapshot.profiles) }
}

export async function managedModels(db: Db, id: string) {
  return (await managedProfiles(db, id)).ids
}

export async function managedChat(
  db: Db,
  user: { id: string; role: string },
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const key = managedKey(db, user.id)
  const team = getTeamConfig(db)
  const locked =
    team.mode === "team" && team.lockModelPicker && user.role !== "admin"
  if (
    !key ||
    (locked &&
      (team.providers.chat?.provider !== "open-bot-ai" ||
        team.providers.chat.model !== body.model))
  )
    return Response.json({ error: "Open-bot AI unavailable" }, { status: 403 })
  return managedRequest(key, user.id, "chat/completions",
    { ...body, model: String(body.model).slice(5) }, signal ?? AbortSignal.timeout(300000))
}
