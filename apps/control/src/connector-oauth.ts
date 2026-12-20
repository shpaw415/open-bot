import { createHash, randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
import { readBoundedJson } from "./body-limit"

// Only operator profiles choose OAuth endpoints, client and exact API destination.
// Plugin code never receives a verifier, refresh token or authenticated fetch.
type Profile = {
  baseUrl: string
  clientId: string
  token: string
  scope: string
  authorize?: string
  device?: string
  redirect?: string
}
const nonce = () => randomBytes(32).toString("base64url")
function https(value: string) {
  const url = new URL(value)
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw Error()
  return url.href
}
export function oauthProfile(name: string, base: string): Profile | null {
  try {
    const profiles = JSON.parse(process.env.OPEN_BOT_CONNECTOR_OAUTH ?? "{}")
    const p = Object.hasOwn(profiles, name) && profiles[name]
    if (
      p.baseUrl !== base ||
      !p.clientId ||
      typeof p.clientId !== "string" ||
      !!p.device === !!p.authorize
    )
      return null
    const common = {
      baseUrl: base,
      clientId: p.clientId,
      token: https(p.token),
      scope: String(p.scope ?? ""),
    }
    if (p.device) return { ...common, device: https(p.device) }
    const redirect = https(p.redirect)
    if (new URL(redirect).pathname !== "/api/providers/connector-callback")
      return null
    return { ...common, authorize: https(p.authorize), redirect }
  } catch {
    return null
  }
}
type Pending = {
  uid: string
  id: string
  session: string
  expiry: number
  verifier: string
  code?: string
  device?: string
  wait: number
  next: number
}
const pending = new Map<string, Pending>()
const token = (v: unknown): v is string =>
  typeof v === "string" && /^[\x21-\x7e]{1,4096}$/.test(v)
async function post(url: string, fields: Record<string, string>) {
  const res = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams(fields),
    headers: { accept: "application/json" },
  })
  const data = await readBoundedJson<Record<string, any>>(res, 65536)
  if (!res.ok && !data.error) throw Error()
  return data
}
export async function beginOAuth(
  p: Profile,
  uid: string,
  id: string,
  session: string,
) {
  const now = Date.now()
  for (const [key, item] of pending)
    if (item.expiry < now || (item.uid === uid && item.id === id))
      pending.delete(key)
  if (pending.size >= 128 || !session) throw Error()
  const state = nonce()
  const item: Pending = {
    uid,
    id,
    session,
    expiry: now + 600000,
    verifier: nonce(),
    wait: 5000,
    next: 0,
  }
  const common = { client_id: p.clientId, scope: p.scope }
  if (p.device) {
    pending.set(state, item)
    try {
      const r = await post(p.device, common)
      if (pending.get(state) !== item || item.expiry <= Date.now())
        throw Error()
      if (
        !token(r.device_code) ||
        !token(r.user_code) ||
        !Number.isFinite(r.expires_in)
      )
        throw Error()
      const url = https(r.verification_uri)
      item.device = r.device_code
      item.expiry = Math.min(item.expiry, now + r.expires_in * 1000)
      item.wait = Math.max(5000, Number(r.interval || 5) * 1000)
      item.next = Date.now() + item.wait
      return { url, code: r.user_code, state }
    } catch {
      pending.delete(state)
      throw Error()
    }
  }
  const url = new URL(p.authorize!)
  url.search = new URLSearchParams({
    ...common,
    response_type: "code",
    redirect_uri: p.redirect!,
    state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256")
      .update(item.verifier)
      .digest("base64url"),
  }).toString()
  pending.set(state, item)
  return { url: url.href, state }
}
export function oauthCallback(url: URL) {
  const item = pending.get(url.searchParams.get("state") ?? "")
  const code = url.searchParams.get("code")
  const ok =
    item &&
    !item.device &&
    !item.code &&
    item.expiry > Date.now() &&
    token(code)
  if (ok) item.code = code
  return new Response(
    ok
      ? "Return to Open Bot and finish connecting."
      : "Invalid or expired authorization.",
    {
      status: ok ? 200 : 400,
      headers: {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-type": "text/plain",
      },
    },
  )
}
function credentials(data: Record<string, any>, old = "") {
  if (
    !token(data.access_token) ||
    data.error ||
    String(data.token_type).toLowerCase() !== "bearer"
  )
    throw Error()
  const expires = Number(data.expires_in ?? 3600)
  if (!Number.isFinite(expires) || expires <= 0) throw Error()
  return {
    apiKey: data.access_token,
    gatewayToken: token(data.refresh_token) ? data.refresh_token : old,
    gatewayId: String(Date.now() + expires * 1000),
  }
}
export function cancelOAuth(uid: string, id: string) {
  for (const [k, v] of pending)
    if (v.uid === uid && v.id === id) pending.delete(k)
}
export async function finishOAuth(
  p: Profile,
  uid: string,
  id: string,
  session: string,
  state: string,
) {
  const v = pending.get(state)
  if (
    !v ||
    v.uid !== uid ||
    v.id !== id ||
    !session ||
    v.session !== session ||
    v.expiry <= Date.now()
  )
    throw Error()
  if (v.next > Date.now() || (!v.device && !v.code)) return null
  v.next = Infinity
  const r = await post(
    p.token,
    v.device
      ? {
          client_id: p.clientId,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: v.device,
        }
      : {
          client_id: p.clientId,
          grant_type: "authorization_code",
          redirect_uri: p.redirect!,
          code_verifier: v.verifier,
          code: v.code!,
        },
  ).catch(() => {
    pending.delete(state)
    throw Error()
  })
  if (pending.get(state) !== v || v.expiry <= Date.now()) throw Error()
  if (v.device && ["authorization_pending", "slow_down"].includes(r.error)) {
    if (r.error === "slow_down") v.wait += 5000
    v.next = Date.now() + v.wait
    return null
  }
  pending.delete(state)
  return { ...credentials(r), accountId: nonce() }
}
const refreshing = new Map<string, Promise<void>>()
export async function refreshOAuth(
  db: Db,
  p: Profile,
  uid: string,
  slot: string,
  current: () => boolean,
) {
  const saved = db.getUserKey(uid, slot)
  if (!saved || !current()) throw Error()
  if (Number(saved.gatewayId) > Date.now() + 30000) return
  if (!saved.gatewayToken) throw Error()
  const existing = refreshing.get(slot)
  if (existing) return existing
  const run = (async () => {
    const fresh = credentials(
      await post(p.token, {
        client_id: p.clientId,
        grant_type: "refresh_token",
        refresh_token: saved.gatewayToken,
      }),
      saved.gatewayToken,
    )
    if (!current() || db.getUserKey(uid, slot)?.accountId !== saved.accountId)
      throw Error()
    db.setUserKey(uid, slot, {
      ...fresh,
      accountId: saved.accountId,
      baseUrl: saved.baseUrl,
      gatewaySlug: "",
    })
  })().finally(() => refreshing.delete(slot))
  refreshing.set(slot, run)
  return run
}
