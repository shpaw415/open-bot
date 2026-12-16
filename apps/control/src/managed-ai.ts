import { createHash, randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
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
  voice?:
    | boolean
    | {
        available?: boolean
        billing?: unknown
        creditsPerMinute?: unknown
        maxDurationSeconds?: unknown
        url?: unknown
      }
}

export function managedKey(db: Db, id: string) {
  return db.getSetting(setting(db, id)) || null
}

function managedOrigin() {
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

async function fetchCapabilities(key: string): Promise<CapabilitiesPayload> {
  const base = managedOrigin()
  const response = await fetch(`${base}/v1/capabilities`, {
    headers: { authorization: `Bearer ${key}` },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error("connection failed")
  const data = (await response.json()) as CapabilitiesPayload
  if (!Array.isArray(data.chat) || !Number.isFinite(data.credits))
    throw new Error("invalid catalog")
  return data
}

async function capabilities(key: string) {
  const data = await fetchCapabilities(key)
  return {
    plan: data.plan,
    credits: data.credits,
    chat: data.chat.map((m) => ({ id: m.id, model: m.model })),
  }
}

function allowedRealtimeUrl(
  candidate: unknown,
  baseOrigin: string,
): string | null {
  const base = new URL(baseOrigin)
  const local = ["127.0.0.1", "localhost"].includes(base.hostname)
  const defaultUrl = `${base.protocol === "http:" ? "ws:" : "wss:"}//${base.host}/v1/realtime`
  if (candidate === undefined || candidate === null || candidate === "")
    return defaultUrl
  if (typeof candidate !== "string") return null
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== "wss:" && !(local && parsed.protocol === "ws:"))
      return null
    if (parsed.host !== base.host) return null
    return parsed.toString()
  } catch {
    return null
  }
}

export async function managedVoiceOffer(
  db: Db,
  id: string,
): Promise<ManagedVoiceResult> {
  const key = managedKey(db, id)
  if (!key) return { ok: false, reason: "not_connected" }
  const base = managedOrigin()
  const data = await fetchCapabilities(key).catch(() => null)
  if (!data) return { ok: false, reason: "gateway_unreachable" }
  const overrideUrl = process.env.OPEN_BOT_COMPANION_REALTIME_URL?.trim()
  const voice = data.voice
  if (voice === false) return { ok: false, reason: "voice_unavailable" }
  if (!voice && !overrideUrl) return { ok: false, reason: "voice_unavailable" }
  if (voice && typeof voice === "object" && voice.available !== true)
    return { ok: false, reason: "voice_unavailable" }
  const voiceObj = voice && typeof voice === "object" ? voice : null
  const plan = typeof data.plan === "string" ? data.plan.trim() : ""
  const billing: "subscription" | "payg" =
    voiceObj?.billing === "subscription" || voiceObj?.billing === "payg"
      ? voiceObj.billing
      : /^(?:payg|pay[_-]?as[_-]?you[_-]?go|credits?|free)$/i.test(plan) ||
          !plan
        ? "payg"
        : "subscription"
  const rawRate = voiceObj?.creditsPerMinute
  const creditsPerMinute =
    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate >= 0
      ? rawRate
      : billing === "subscription"
        ? 0
        : 5
  const rawCap = voiceObj?.maxDurationSeconds
  const cap =
    typeof rawCap === "number" && Number.isSafeInteger(rawCap) && rawCap > 0
      ? Math.min(900, rawCap)
      : 600
  let maxDurationSeconds = cap
  if (billing === "payg" && creditsPerMinute > 0) {
    const affordable = Math.floor(data.credits / creditsPerMinute) * 60
    maxDurationSeconds = Math.min(cap, affordable)
  } else if (billing === "payg" && data.credits <= 0) {
    return { ok: false, reason: "insufficient_credits" }
  }
  if (!Number.isSafeInteger(maxDurationSeconds) || maxDurationSeconds < 60)
    return { ok: false, reason: "insufficient_credits" }
  const gatewayUrl = overrideUrl
    ? (() => {
        try {
          const parsed = new URL(overrideUrl)
          return parsed.protocol === "wss:" ||
            (parsed.protocol === "ws:" &&
              ["127.0.0.1", "localhost"].includes(parsed.hostname))
            ? parsed.toString()
            : null
        } catch {
          return null
        }
      })()
    : allowedRealtimeUrl(voiceObj?.url, base)
  if (!gatewayUrl) return { ok: false, reason: "voice_unavailable" }
  return { ok: true, offer: { key, billing, creditsPerMinute, maxDurationSeconds, gatewayUrl } }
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
  const state = { team, editable, origin, connected: !!key }
  if (req.method === "GET") {
    if (!key || !editable) return Response.json(state)
    return Response.json({
      ...state,
      ...(await capabilities(key).catch(() => ({ unavailable: true }))),
    })
  }
  if (!editable) return Response.json({ error: "team_locked" }, { status: 403 })
  const body = (await req.json().catch(() => null)) as {
    key?: unknown
    team?: unknown
    action?: unknown
    code?: unknown
  } | null
  if (body?.team !== team)
    return Response.json({ error: "mode_changed" }, { status: 409 })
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
    pairs.delete(pairId)
    const data = await capabilities(issued).catch(() => ({ unavailable: true }))
    if (setting(db, user.id) !== slot || db.getSetting(slot) !== issued)
      return Response.json({ error: "settings_changed" }, { status: 409 })
    return Response.json({ ...state, ...data, connected: true })
  }
  if (body.action === "claim")
    return Response.json({ error: "settings_changed" }, { status: 409 })
  if (req.method === "DELETE") {
    pairs.delete(pairId)
    db.setSetting(slot, "")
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
  pairs.delete(pairId)
  return Response.json({ ...state, ...data, connected: true })
}

export async function managedModels(db: Db, id: string) {
  const key = managedKey(db, id)
  if (!key) return []
  const data = await capabilities(key)
  return data.chat.length
    ? ["obai-auto", ...data.chat.map((m) => `obai-${m.id}`)]
    : []
}

export async function managedChat(
  db: Db,
  user: { id: string; role: string },
  body: Record<string, unknown>,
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
  return fetch(`${origin}/v1/chat/completions`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(300000),
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "x-open-bot-member": user.id,
      "idempotency-key": crypto.randomUUID(),
    },
    body: JSON.stringify({ ...body, model: String(body.model).slice(5) }),
  })
}
