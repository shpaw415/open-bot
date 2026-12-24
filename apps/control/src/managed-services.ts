import { createHmac, timingSafeEqual } from "node:crypto"
import type { Db } from "@open-bot/db"
import { managedRequest, suiteKey } from "./managed-ai"
import { SERVICE_GENERATION_SETTING } from "./runtime-keys"
import { resolveQuota, teamMode } from "./team"
import { readUsage } from "./usage"

type Scope = "memory" | "navigation" | "watchdog"

// A container credential is bound to one member, service and pairing. It
// cannot be used on the public API or after disconnecting or rotating keys.
export function serviceAccess(db: Db, uid: string, scope: Scope) {
  const key = suiteKey(db, uid)
  if (!key) return null
  const path = `/llm/managed/${encodeURIComponent(uid)}/${scope}/v1`
  // Keep existing deployments compatible. A recovered controller must
  // reject the old containers even when it retains the same upstream key.
  const generation = db.getSetting(SERVICE_GENERATION_SETTING)
  if (generation !== null && !/^[a-f0-9]{64}$/.test(generation)) return null
  const mac = createHmac("sha256", key)
  if (generation !== null) mac.update(`recovered:${generation}:`)
  const token = mac.update(teamMode(db) + path).digest("hex")
  return { path, token }
}

export async function serviceBroker(req: Request, db: Db, url: URL) {
  const match =
    /^\/llm\/managed\/([\w-]+)\/(memory|navigation|watchdog)\/v1\/(embeddings|chat\/completions|systemone)$/.exec(
      url.pathname,
    )
  if (!match || req.method !== "POST")
    return new Response(null, { status: 404 })
  const [, uid, kind, path] = match
  const scope = kind as Scope
  const auth = serviceAccess(db, uid, scope)
  const key = suiteKey(db, uid)
  const token = req.headers.get("authorization") ?? ""
  const expected = Buffer.from(`Bearer ${auth?.token}`)
  if (
    !auth ||
    !key ||
    Buffer.byteLength(token) !== expected.length ||
    !timingSafeEqual(Buffer.from(token), expected)
  )
    return new Response(null, { status: 401 })
  const shared =
    uid === "__team__" && teamMode(db) === "team" && scope === "memory"
  if (!shared) {
    const user = db.userById(uid)
    if (!user || user.disabled) return new Response(null, { status: 403 })
    const quota =
      user.role === "admin" ? null : resolveQuota(db, uid, Date.now())
    if (quota?.over && quota.behavior === "block")
      return new Response(null, { status: 429 })
  }
  const allowed =
    scope === "navigation"
      ? path === "systemone"
      : path === "chat/completions" ||
        (scope === "memory" && path === "embeddings")
  if (!allowed) return new Response(null, { status: 403 })
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== "object" || Array.isArray(body))
    return new Response(null, { status: 400 })
  if (path === "chat/completions") {
    body.model = scope === "watchdog" ? "inkling" : "mistral"
    if (scope === "watchdog") body.max_tokens = 300
  }
  if (
    suiteKey(db, uid) !== key ||
    serviceAccess(db, uid, scope)?.token !== auth.token
  )
    return new Response(null, { status: 401 })
  // These three services consume complete JSON responses.
  body.stream = false
  const response = await managedRequest(key, uid, path, body, req.signal)
  if (!shared && response.ok) {
    const payload = await response.clone().json()
    const usage = readUsage(payload?.result ?? payload)
    if (usage) {
      const kind =
        path === "embeddings" ? "embed" : scope === "watchdog" ? "small" : "vlm"
      try {
        db.recordUsage({ userId: uid, createdAt: Date.now(), kind, ...usage })
      } catch {
        /* A local report failure must not trigger another paid request. */
      }
    }
  }
  return response
}

const endpoints = {
  stt: "audio/transcriptions",
  tts: "audio/speech",
  image: "images/generations",
  video: "videos/generations",
  model3d: "models3d/generations",
  edit: "images/edits",
}

export function managedService(
  db: Db,
  uid: string,
  kind: keyof typeof endpoints,
  language = "",
  voice = "eve",
) {
  const key = suiteKey(db, uid)
  if (!key) return null
  const id = "open-bot-ai"
  return {
    id,
    model: `${id}/${kind}`,
    dimension: undefined,
    async request(
      body: Record<string, unknown> | FormData,
      signal: AbortSignal,
    ) {
      if (body instanceof FormData) {
        const file = body.get("file")
        if (!(file instanceof File) || file.size > 9 * 1024 * 1024)
          throw Error("Invalid recording")
        body = {
          audio: Buffer.from(await file.arrayBuffer()).toString("base64"),
          language: body.get("language") || undefined,
        }
      } else if (kind === "tts") {
        body = { input: body.input, voice, language: language || "en" }
      }
      if (suiteKey(db, uid) !== key) throw Error("Pairing changed")
      const res = await managedRequest(key, uid, endpoints[kind], body, signal)
      if (!res.ok || !res.body) throw Error("Managed service unavailable")
      return res.body
    },
  }
}
