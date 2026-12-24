import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import type { Db } from "@open-bot/db"

const VAPID_SETTING_KEY = "web_push_vapid"
const SUBS_PREFIX = "web_push_subs:"
const ENDPOINT_OWNERS_KEY = "web_push_endpoint_owners"
const MAX_SUBSCRIPTIONS_PER_USER = 20
const MAX_ENDPOINT_LENGTH = 2048
const MAX_PAYLOAD_BYTES = 3400
const RECORD_SIZE = 4096
const VAPID_TTL_SECONDS = 12 * 3600
const DEFAULT_VAPID_SUBJECT = "mailto:notifications@open-bot.app"
const PUSH_TIMEOUT_MS = 10_000

const encoder = new TextEncoder()
const inflightVapid = new WeakMap<Db, Promise<StoredVapidConfig>>()

export type StoredVapidConfig = {
  publicKey: string
  privateKey: JsonWebKey
  subject: string
}

export type PushSubscriptionKeys = {
  p256dh: string
  auth: string
}

export type PushSubscriptionRecord = {
  endpoint: string
  keys: PushSubscriptionKeys
  createdAt: number
  updatedAt: number
  revision?: string
  userAgent?: string
}

export type WebPushPayload = {
  id: string
  tag: string
  kind:
    | "reply"
    | "plugin"
    | "security"
    | "hardware"
    | "permission"
    | "question"
    | "subscription"
    | "cron"
    | "reset"
    | "trust"
    | "test"
  title: string
  body: string
  url?: string
  sessionId?: string
  href?: string
  command?: string
  installId?: string
  at?: number
}

export type PushSendOutcome = {
  ok: boolean
  status?: number
}

export type PushDispatchSummary = {
  sent: number
  failed: number
  pruned: number
}

export type DnsResolver = (hostname: string) => Promise<string[]>

export function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")
}

export function fromBase64Url(input: string): Uint8Array {
  const normalized = input.trim().replace(/-/g, "+").replace(/_/g, "/")
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new Error("Invalid base64url encoding")
  }
  const pad = (4 - (normalized.length % 4)) % 4
  const binary = atob(normalized + "=".repeat(pad))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function isNonGlobalIpv4(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return true
  const a = Number(m[1])
  const b = Number(m[2])
  const c = Number(m[3])
  const d = Number(m[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return true
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false
}

function expandIpv6(raw: string): number[] | null {
  const lower =
    raw
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? ""
  if (!lower) return null
  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit groups
  let addr = lower
  const lastColon = addr.lastIndexOf(":")
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = addr
      .slice(lastColon + 1)
      .match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (!v4) return null
    const octets = v4.slice(1).map(Number)
    if (octets.some((n) => n > 255)) return null
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split("::")
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  if (halves.length === 1 && left.length !== 8) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 0) return null
  const parts =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left
  if (parts.length !== 8) return null
  const groups: number[] = []
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    groups.push(Number.parseInt(part, 16))
  }
  return groups
}

export function isNonGlobalIp(raw: string): boolean {
  const cleaned = raw.trim().replace(/^\[|\]$/g, "")
  const kind = isIP(cleaned)
  if (kind === 4) return isNonGlobalIpv4(cleaned)
  if (kind === 6) {
    const g = expandIpv6(cleaned)
    if (!g) return true
    const [g0, g1, g2, g3, g4, g5] = g as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    // Reserved ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::127.0.0.1)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return true
    }
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0xffff
    ) {
      return true
    }
    // ::ffff:0:0:0/96 IPv4-translated IPv6 (SIIT)
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0xffff &&
      g5 === 0
    ) {
      return true
    }
    if (g0 === 0x0064 && g1 === 0xff9b) return true // 64:ff9b::/96 NAT64
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true // 100::/64 discard
    if (g0 === 0x2001 && g1 === 0x0db8) return true // 2001:db8::/32 documentation
    if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((g0 & 0xffc0) === 0xfec0) return true // fec0::/10 deprecated site-local
    if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
    return false
  }
  return true
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true
  }
  const ipKind = isIP(host)
  if (ipKind === 4 || ipKind === 6) {
    return isNonGlobalIp(host)
  }
  // Reject single-label hostnames (e.g. Docker container names like `opencode` or `viking`).
  if (!host.includes(".") || host.endsWith(".")) return true
  return false
}

export function validatePushEndpoint(
  raw: unknown,
  opts?: { allowLocal?: boolean },
): string {
  if (typeof raw !== "string") throw new Error("endpoint must be a string")
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ENDPOINT_LENGTH) {
    throw new Error("Invalid push endpoint length")
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error("Invalid push endpoint URL")
  }
  if (parsed.protocol !== "https:") {
    if (!(opts?.allowLocal && parsed.protocol === "http:")) {
      throw new Error("Push endpoint must use HTTPS")
    }
  }
  if (!opts?.allowLocal && parsed.port && parsed.port !== "443") {
    throw new Error("Push endpoint must use default HTTPS port")
  }
  if (parsed.username || parsed.password) {
    throw new Error("Push endpoint must not include credentials")
  }
  if (!opts?.allowLocal && isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("Push endpoint host is not allowed")
  }
  return parsed.toString()
}

export function validatePushSubscriptionInput(
  raw: unknown,
  opts?: { allowLocal?: boolean },
): { endpoint: string; keys: PushSubscriptionKeys } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Subscription must be an object")
  }
  const row = raw as { endpoint?: unknown; keys?: unknown }
  const endpoint = validatePushEndpoint(row.endpoint, opts)
  const keys = row.keys as { p256dh?: unknown; auth?: unknown } | undefined
  if (!keys || typeof keys !== "object") {
    throw new Error("Missing push subscription keys")
  }
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
    throw new Error("Invalid push subscription keys")
  }
  const p256dhBytes = fromBase64Url(keys.p256dh)
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    throw new Error("Invalid p256dh public key")
  }
  const authBytes = fromBase64Url(keys.auth)
  if (authBytes.length !== 16) {
    throw new Error("Invalid auth secret")
  }
  return {
    endpoint,
    keys: {
      p256dh: toBase64Url(p256dhBytes),
      auth: toBase64Url(authBytes),
    },
  }
}

/** Validates input + verifies `p256dh` is a real point on P-256. */
export async function validatePushSubscriptionAsync(
  raw: unknown,
  opts?: { allowLocal?: boolean },
): Promise<{ endpoint: string; keys: PushSubscriptionKeys }> {
  const valid = validatePushSubscriptionInput(raw, opts)
  const p256dhBytes = fromBase64Url(valid.keys.p256dh)
  try {
    await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(p256dhBytes),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    )
  } catch {
    throw new Error("Invalid p256dh elliptic-curve point")
  }
  return valid
}

const defaultDnsResolver: DnsResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map((r) => r.address)
}

async function assertGlobalEndpointDns(
  endpoint: string,
  signal: AbortSignal,
  resolveDns: DnsResolver = defaultDnsResolver,
): Promise<void> {
  const parsed = new URL(endpoint)
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  if (isIP(host)) {
    if (isNonGlobalIp(host)) throw new Error("Push endpoint IP is not allowed")
    return
  }
  // DNS lookup has no abort parameter. Stop waiting when the same deadline
  // used for the HTTP request expires, even if the resolver never answers.
  const expired = Promise.withResolvers<never>()
  const abort = () => expired.reject(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  let addresses: string[]
  try {
    addresses = await Promise.race([resolveDns(host), expired.promise])
  } finally {
    signal.removeEventListener("abort", abort)
  }
  if (!addresses.length)
    throw new Error("Push endpoint DNS lookup returned no addresses")
  for (const ip of addresses) {
    if (isNonGlobalIp(ip)) {
      throw new Error("Push endpoint resolved to non-global IP")
    }
  }
}

export async function generateVapidKeys(
  subject = DEFAULT_VAPID_SUBJECT,
): Promise<StoredVapidConfig> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )
  const rawPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", keyPair.publicKey),
  )
  if (rawPub.length !== 65 || rawPub[0] !== 0x04) {
    throw new Error("Unexpected P-256 public key format")
  }
  const privateKey = await crypto.subtle.exportKey("jwk", keyPair.privateKey)
  return {
    publicKey: toBase64Url(rawPub),
    privateKey,
    subject,
  }
}

function readStoredVapid(
  db: Db,
  fallbackSubject: string,
): StoredVapidConfig | null {
  const raw = db.getSetting(VAPID_SETTING_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StoredVapidConfig>
    if (
      typeof parsed.publicKey === "string" &&
      parsed.publicKey.length > 0 &&
      parsed.privateKey &&
      typeof parsed.privateKey === "object"
    ) {
      return {
        publicKey: parsed.publicKey,
        privateKey: parsed.privateKey,
        subject:
          typeof parsed.subject === "string" && parsed.subject.trim()
            ? parsed.subject.trim()
            : fallbackSubject,
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Concurrency-safe VAPID key loader: deduplicates concurrent cold-start calls
 * and verifies atomically before persisting so no subscriber ever gets an
 * orphaned public key.
 */
export async function getOrCreateVapidKeys(
  db: Db,
  subject = DEFAULT_VAPID_SUBJECT,
): Promise<StoredVapidConfig> {
  const existing = readStoredVapid(db, subject)
  if (existing) return existing

  const pending = inflightVapid.get(db)
  if (pending) return pending

  const promise = (async () => {
    const generated = await generateVapidKeys(subject)
    return db.atomic(() => {
      const winner = readStoredVapid(db, subject)
      if (winner) return winner
      db.setSetting(VAPID_SETTING_KEY, JSON.stringify(generated))
      return generated
    })
  })().finally(() => {
    if (inflightVapid.get(db) === promise) inflightVapid.delete(db)
  })
  inflightVapid.set(db, promise)
  return promise
}

async function hmacSha256(
  keyBytes: Uint8Array,
  data: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, toArrayBuffer(data))
  return new Uint8Array(sig)
}

async function hkdfExtract(
  salt: Uint8Array,
  ikm: Uint8Array,
): Promise<Uint8Array> {
  return hmacSha256(salt, ikm)
}

async function hkdfExpand(
  prk: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  if (length > 32) throw new Error("hkdfExpand only supports <= 32 bytes")
  const input = concatBytes(info, new Uint8Array([1]))
  const out = await hmacSha256(prk, input)
  return out.slice(0, length)
}

/**
 * Encrypt a Web Push payload according to RFC 8291 (`aes128gcm`) and RFC 8188.
 */
export async function encryptWebPushPayload(
  payload: Uint8Array,
  keys: PushSubscriptionKeys,
  opts?: {
    salt?: Uint8Array
    localKeyPair?: CryptoKeyPair
    recordSize?: number
  },
): Promise<Uint8Array> {
  const uaPublic = fromBase64Url(keys.p256dh)
  const authSecret = fromBase64Url(keys.auth)
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid p256dh key")
  }
  if (authSecret.length !== 16) {
    throw new Error("Invalid auth secret")
  }

  const localKeyPair =
    opts?.localKeyPair ??
    (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    ))
  const asPublic = new Uint8Array(
    await crypto.subtle.exportKey("raw", localKeyPair.publicKey),
  )
  const uaCryptoKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(uaPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  )
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaCryptoKey },
      localKeyPair.privateKey,
      256,
    ),
  )

  // RFC 8291 §3.3
  const prkKey = await hkdfExtract(authSecret, ecdhSecret)
  const keyInfo = concatBytes(
    encoder.encode("WebPush: info\0"),
    uaPublic,
    asPublic,
  )
  const ikm = await hkdfExpand(prkKey, keyInfo, 32)

  // RFC 8291 §3.4 / RFC 8188 §2.2-2.3
  const salt = opts?.salt ?? crypto.getRandomValues(new Uint8Array(16))
  if (salt.length !== 16) throw new Error("Salt must be 16 bytes")
  const prk = await hkdfExtract(salt, ikm)
  const cek = await hkdfExpand(
    prk,
    encoder.encode("Content-Encoding: aes128gcm\0"),
    16,
  )
  const nonce = await hkdfExpand(
    prk,
    encoder.encode("Content-Encoding: nonce\0"),
    12,
  )

  // Final record delimiter 0x02 (RFC 8188 §2)
  const plaintext = concatBytes(payload, new Uint8Array([0x02]))
  const aesKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(cek),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  )
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce) },
      aesKey,
      toArrayBuffer(plaintext),
    ),
  )

  // RFC 8188 header: salt(16) || rs(4) || idlen(1) || keyid(65)
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length)
  header.set(salt, 0)
  const rs = opts?.recordSize ?? Math.max(RECORD_SIZE, plaintext.length + 17)
  new DataView(header.buffer).setUint32(16, rs, false)
  header[20] = asPublic.length
  header.set(asPublic, 21)

  return concatBytes(header, ciphertext)
}

/**
 * Create a RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<pub>`).
 */
export async function createVapidAuthorization(
  endpoint: string,
  vapid: StoredVapidConfig,
  nowMs = Date.now(),
): Promise<string> {
  const aud = new URL(endpoint).origin
  const exp = Math.floor(nowMs / 1000) + VAPID_TTL_SECONDS
  const header = toBase64Url(
    encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  )
  const payload = toBase64Url(
    encoder.encode(
      JSON.stringify({
        aud,
        exp,
        sub: vapid.subject || DEFAULT_VAPID_SUBJECT,
      }),
    ),
  )
  const signingInput = `${header}.${payload}`
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    vapid.privateKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )
  const rawSig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signingKey,
      toArrayBuffer(encoder.encode(signingInput)),
    ),
  )
  const sig = rawSig.length === 64 ? rawSig : derToP1363(rawSig)
  return `vapid t=${signingInput}.${toBase64Url(sig)}, k=${vapid.publicKey}`
}

/** Fallback converter if a runtime ever produces ASN.1 DER instead of IEEE P1363. */
function derToP1363(der: Uint8Array): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30) {
    throw new Error("Unexpected ECDSA signature format")
  }
  let pos = 2
  if (der[1]! & 0x80) {
    const lenBytes = der[1]! & 0x7f
    if (pos + lenBytes >= der.length) throw new Error("Truncated DER length")
    pos += lenBytes
  }
  if (pos + 2 > der.length || der[pos] !== 0x02) {
    throw new Error("Invalid DER R marker")
  }
  const rLen = der[pos + 1]!
  if (rLen === 0 || rLen > 33 || pos + 2 + rLen > der.length) {
    throw new Error("Invalid DER R length")
  }
  const rBytes = der.slice(pos + 2, pos + 2 + rLen)
  pos += 2 + rLen
  if (pos + 2 > der.length || der[pos] !== 0x02) {
    throw new Error("Invalid DER S marker")
  }
  const sLen = der[pos + 1]!
  if (sLen === 0 || sLen > 33 || pos + 2 + sLen > der.length) {
    throw new Error("Invalid DER S length")
  }
  const sBytes = der.slice(pos + 2, pos + 2 + sLen)
  const out = new Uint8Array(64)
  const rTrim = rBytes.length > 32 ? rBytes.slice(rBytes.length - 32) : rBytes
  const sTrim = sBytes.length > 32 ? sBytes.slice(sBytes.length - 32) : sBytes
  out.set(rTrim, 32 - rTrim.length)
  out.set(sTrim, 64 - sTrim.length)
  return out
}

function subsKey(userId: string): string {
  return `${SUBS_PREFIX}${userId}`
}

function readEndpointOwners(db: Db): Record<string, string> {
  const raw = db.getSetting(ENDPOINT_OWNERS_KEY)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {}
    const out: Record<string, string> = {}
    for (const [ep, uid] of Object.entries(parsed)) {
      if (typeof uid === "string" && uid) out[ep] = uid
    }
    return out
  } catch {
    return {}
  }
}

function saveEndpointOwners(db: Db, owners: Record<string, string>): void {
  const keys = Object.keys(owners)
  db.setSetting(ENDPOINT_OWNERS_KEY, keys.length ? JSON.stringify(owners) : "")
}

export function listPushSubscriptions(
  db: Db,
  userId: string,
): PushSubscriptionRecord[] {
  return parseSubscriptions(db.getSetting(subsKey(userId)))
}

function parseSubscriptions(raw: string | null): PushSubscriptionRecord[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: PushSubscriptionRecord[] = []
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue
      const row = item as Partial<PushSubscriptionRecord>
      if (
        typeof row.endpoint === "string" &&
        row.keys &&
        typeof row.keys.p256dh === "string" &&
        typeof row.keys.auth === "string"
      ) {
        out.push({
          endpoint: row.endpoint,
          keys: { p256dh: row.keys.p256dh, auth: row.keys.auth },
          createdAt:
            typeof row.createdAt === "number" ? row.createdAt : Date.now(),
          updatedAt:
            typeof row.updatedAt === "number" ? row.updatedAt : Date.now(),
          ...(typeof row.revision === "string"
            ? { revision: row.revision }
            : {}),
          ...(typeof row.userAgent === "string"
            ? { userAgent: row.userAgent.slice(0, 200) }
            : {}),
        })
      }
    }
    return out
  } catch {
    return []
  }
}

export function hasPushSubscriptions(db: Db, userId: string): boolean {
  return listPushSubscriptions(db, userId).length > 0
}

function savePushSubscriptions(
  db: Db,
  userId: string,
  subs: PushSubscriptionRecord[],
): void {
  db.setSetting(subsKey(userId), subs.length ? JSON.stringify(subs) : "")
}

/**
 * Register or refresh a browser push subscription for `userId`.
 * Enforces global endpoint ownership atomically: if this browser endpoint was
 * previously subscribed under another account (e.g., shared browser after
 * session expiry), ownership transfers cleanly so the prior user's private
 * notifications never leak to the new user.
 */
export function upsertPushSubscription(
  db: Db,
  userId: string,
  input: { endpoint: string; keys: PushSubscriptionKeys; userAgent?: string },
  now = Date.now(),
): PushSubscriptionRecord[] {
  return db.atomic(() => {
    const owners = readEndpointOwners(db)
    const prevOwner = owners[input.endpoint]
    if (prevOwner && prevOwner !== userId) {
      const prevSubs = listPushSubscriptions(db, prevOwner).filter(
        (s) => s.endpoint !== input.endpoint,
      )
      savePushSubscriptions(db, prevOwner, prevSubs)
    }
    const existing = listPushSubscriptions(db, userId)
    const prev = existing.find((s) => s.endpoint === input.endpoint)
    const record: PushSubscriptionRecord = {
      endpoint: input.endpoint,
      keys: input.keys,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      // Refreshes can share a timestamp and the same browser keys.
      revision: crypto.randomUUID(),
      ...(input.userAgent ? { userAgent: input.userAgent.slice(0, 200) } : {}),
    }
    const rest = existing.filter((s) => s.endpoint !== input.endpoint)
    const sorted = [record, ...rest].sort((a, b) => b.updatedAt - a.updatedAt)
    const next = sorted.slice(0, MAX_SUBSCRIPTIONS_PER_USER)
    const evicted = sorted.slice(MAX_SUBSCRIPTIONS_PER_USER)
    for (const old of evicted) {
      if (owners[old.endpoint] === userId) delete owners[old.endpoint]
    }
    owners[input.endpoint] = userId
    savePushSubscriptions(db, userId, next)
    saveEndpointOwners(db, owners)
    return next
  })
}

export function removePushSubscription(
  db: Db,
  userId: string,
  endpoint: string,
): PushSubscriptionRecord[] {
  return db.atomic(() => {
    const existing = listPushSubscriptions(db, userId)
    const next = existing.filter((s) => s.endpoint !== endpoint)
    if (next.length !== existing.length) savePushSubscriptions(db, userId, next)
    const owners = readEndpointOwners(db)
    if (owners[endpoint] === userId) {
      delete owners[endpoint]
      saveEndpointOwners(db, owners)
    }
    return next
  })
}

export function deleteUserPushSubscriptions(db: Db, userId: string): void {
  db.atomic(() => {
    const existing = listPushSubscriptions(db, userId)
    savePushSubscriptions(db, userId, [])
    const owners = readEndpointOwners(db)
    let changed = false
    for (const sub of existing) {
      if (owners[sub.endpoint] === userId) {
        delete owners[sub.endpoint]
        changed = true
      }
    }
    for (const [ep, uid] of Object.entries(owners)) {
      if (uid === userId) {
        delete owners[ep]
        changed = true
      }
    }
    if (changed) saveEndpointOwners(db, owners)
  })
}

function encodeBoundedPayload(payload: WebPushPayload): Uint8Array {
  const base: WebPushPayload = {
    ...payload,
    title: payload.title.slice(0, 140),
    body: payload.body.slice(0, 400),
  }
  let encoded = encoder.encode(JSON.stringify(base))
  if (encoded.byteLength <= MAX_PAYLOAD_BYTES) return encoded
  const trimmed: WebPushPayload = {
    ...base,
    body: base.body.slice(0, 120),
  }
  encoded = encoder.encode(JSON.stringify(trimmed))
  if (encoded.byteLength <= MAX_PAYLOAD_BYTES) return encoded
  return encoder.encode(
    JSON.stringify({
      id: base.id,
      tag: base.tag,
      kind: base.kind,
      title: base.title.slice(0, 80),
      body: "",
      url: base.url,
    }),
  )
}

export async function sendWebPush(
  sub: Pick<PushSubscriptionRecord, "endpoint" | "keys">,
  vapid: StoredVapidConfig,
  payload: WebPushPayload,
  opts?: {
    ttlSeconds?: number
    urgency?: "very-low" | "low" | "normal" | "high"
    fetchImpl?: typeof fetch
    resolveDns?: DnsResolver
    skipDnsCheck?: boolean
    nowMs?: number
    canSend?: () => boolean
  },
): Promise<PushSendOutcome> {
  const doFetch = opts?.fetchImpl ?? fetch
  try {
    validatePushEndpoint(sub.endpoint)
    const signal = AbortSignal.timeout(PUSH_TIMEOUT_MS)
    if (!opts?.skipDnsCheck) {
      await assertGlobalEndpointDns(sub.endpoint, signal, opts?.resolveDns)
    }
    const rawPayload = encodeBoundedPayload(payload)
    const [encrypted, authorization] = await Promise.all([
      encryptWebPushPayload(rawPayload, sub.keys),
      createVapidAuthorization(sub.endpoint, vapid, opts?.nowMs),
    ])
    signal.throwIfAborted()
    if (opts?.canSend && !opts.canSend()) return { ok: false }
    const res = await doFetch(sub.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: authorization,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(opts?.ttlSeconds ?? 86_400),
        Urgency: opts?.urgency ?? "normal",
      },
      body: toArrayBuffer(encrypted),
      signal,
    })
    void res.body?.cancel().catch(() => {})
    return { ok: res.ok, status: res.status }
  } catch {
    // A transport error may include an entire private endpoint URL.
    return { ok: false }
  }
}

function sameDestination(a: PushSubscriptionRecord, b: PushSubscriptionRecord) {
  return (
    a.endpoint === b.endpoint &&
    a.keys.auth === b.keys.auth &&
    a.keys.p256dh === b.keys.p256dh
  )
}

export async function sendWebPushToUser(
  db: Db,
  userId: string,
  payload: WebPushPayload,
  opts?: {
    endpoint?: string
    ttlSeconds?: number
    urgency?: "very-low" | "low" | "normal" | "high"
    fetchImpl?: typeof fetch
    resolveDns?: DnsResolver
    skipDnsCheck?: boolean
    canSend?: () => boolean
  },
): Promise<PushDispatchSummary> {
  const key = subsKey(userId)
  const snapshot = db.getSetting(key)
  const subs = parseSubscriptions(snapshot)
  const targets = opts?.endpoint
    ? subs.filter((s) => s.endpoint === opts.endpoint)
    : subs
  if (targets.length === 0) {
    return { sent: 0, failed: 0, pruned: 0 }
  }
  const vapid = await getOrCreateVapidKeys(db)
  const results = await Promise.all(
    targets.map((sub) =>
      sendWebPush(sub, vapid, payload, {
        ...opts,
        canSend() {
          // A shared browser can move to a different account during DNS or
          // encryption. Only reparse if this account's subscriptions changed.
          const current = db.getSetting(key)
          if (
            current !== snapshot &&
            !parseSubscriptions(current).some((row) =>
              sameDestination(row, sub),
            )
          )
            return false
          return opts?.canSend?.() ?? true
        },
      }),
    ),
  )
  const sent = results.filter((result) => result.ok).length
  let pruned = 0
  const gone = targets.filter((_, i) => {
    const status = results[i]?.status
    return status === 404 || status === 410
  })
  if (gone.length) {
    db.atomic(() => {
      // A late 410 belongs to the snapshot, never a newer registration.
      const remaining = listPushSubscriptions(db, userId).filter((row) => {
        const stale = gone.some(
          (sub) => sameDestination(row, sub) && row.revision === sub.revision,
        )
        if (stale) pruned++
        return !stale
      })
      if (!pruned) return
      savePushSubscriptions(db, userId, remaining)
      const owners = readEndpointOwners(db)
      for (const { endpoint } of gone) {
        if (
          owners[endpoint] === userId &&
          !remaining.some((row) => row.endpoint === endpoint)
        )
          delete owners[endpoint]
      }
      saveEndpointOwners(db, owners)
    })
  }
  return { sent, failed: targets.length - sent, pruned }
}
