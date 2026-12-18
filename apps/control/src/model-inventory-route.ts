import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import type { Db, User } from "@open-bot/db"
import { inventorySource } from "./inventory-source"
import { fetchInventory, type InventoryRequest } from "./model-inventory"
import { sha256 } from "./passwords"
import { teamMode } from "./team"
import { redactSecrets } from "./watchdog-rules"

type Models = NonNullable<Awaited<ReturnType<typeof fetchInventory>>>
type Snapshot = { models: Models; updatedAt: number }
type InventoryError =
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "timeout"
  | "network"
  | "upstream"
  | "invalid"
  | "invalid_account"
type Result = {
  status: "live" | "cached" | "builtin" | "failed" | "missing"
  models: Models
  updatedAt: number | null
  error?: InventoryError
}
const ttl = 15 * 60_000
const maxAge = 24 * 60 * 60_000
const cooldown = 30_000
const headers = { "cache-control": "no-store" }
const empty = (status: Result["status"], error?: InventoryError): Result => ({
  status,
  models: [],
  updatedAt: null,
  ...(error ? { error } : {}),
})

const KNOWN_INVALID_MESSAGES = new Set([
  "Invalid or incomplete model inventory",
  "Invalid model inventory JSON",
  "Incomplete model inventory: page limit",
  "Unsafe inventory",
])

function classifyFailure(cause: unknown): InventoryError {
  if (cause instanceof Error) {
    if (cause.name === "TimeoutError" || cause.name === "AbortError")
      return "timeout"
    if (cause.message === "Invalid Cloudflare account") return "invalid_account"
    const refused = /^Model inventory refused \((\d+)\)$/.exec(cause.message)
    if (refused) {
      const status = Number(refused[1])
      if (status === 401) return "unauthorized"
      if (status === 403) return "forbidden"
      if (status === 429) return "rate_limited"
      return "upstream"
    }
    if (KNOWN_INVALID_MESSAGES.has(cause.message)) return "invalid"
  }
  return "network"
}

function safeFailureDetail(cause: unknown): string {
  if (!(cause instanceof Error)) return ""
  if (/^Model inventory refused \(\d+\)$/.test(cause.message))
    return cause.message
  if (
    cause.message === "Invalid Cloudflare account" ||
    KNOWN_INVALID_MESSAGES.has(cause.message)
  )
    return cause.message
  return ""
}

function logFailure(
  input: InventoryRequest,
  code: InventoryError,
  cause: unknown,
) {
  const detail = safeFailureDetail(cause)
  console.warn(
    `[model-inventory] ${input.kind}:${input.provider} failed (${code})${detail ? `: ${detail}` : ""}`,
  )
}

// Fixed slots bound SQLite growth across account/key churn. Only the exact
// credential + scope can authenticate a snapshot; collisions are cache misses.
function slot(key: string) {
  return `model_inventory_v1:${sha256(key).slice(0, 2)}`
}

function validModels(models: Models, input: InventoryRequest) {
  const sensitive = [input.apiKey, input.accountId, input.baseUrl]
  const safe = (text: string) =>
    redactSecrets(text) === text &&
    !sensitive.some((value) => value && text.includes(value))
  return (
    Array.isArray(models) &&
    models.length <= 5000 &&
    models.every(
      (m) =>
        m &&
        typeof m.id === "string" &&
        /^[\w@][\w@.:+~/-]{0,255}$/.test(m.id) &&
        !m.id.includes("..") &&
        !m.id.includes("//") &&
        safe(m.id) &&
        (m.name === undefined ||
          (typeof m.name === "string" &&
            m.name.length <= 160 &&
            safe(m.name))) &&
        (m.dimensions === undefined ||
          (Number.isSafeInteger(m.dimensions) && m.dimensions > 0)) &&
        Object.entries(m).every(
          ([k, v]) =>
            ["id", "name", "dimensions"].includes(k) ||
            (["deprecated", "preview", "unsupported"].includes(k) &&
              typeof v === "boolean"),
        ),
    )
  )
}

function restore(
  db: Db,
  key: string,
  input: InventoryRequest,
): Snapshot | undefined {
  try {
    const value = db.getSetting(slot(key))
    if (!value || value.length > 256_000) return
    const bytes = Buffer.from(value, "base64")
    const cipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(key, "hex"),
      bytes.subarray(0, 12),
    )
    cipher.setAuthTag(bytes.subarray(12, 28))
    const data = Buffer.concat([
      cipher.update(bytes.subarray(28)),
      cipher.final(),
    ])
    const { models, updatedAt } = JSON.parse(data.toString())
    if (Number.isSafeInteger(updatedAt) && validModels(models, input))
      return { models, updatedAt }
  } catch {
    return undefined
  }
}

function persist(db: Db, key: string, snapshot: Snapshot) {
  try {
    const data = Buffer.from(JSON.stringify(snapshot))
    if (data.length > 190_000) return
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv)
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
    db.setSetting(
      slot(key),
      Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64"),
    )
  } catch {
    /* A cache write cannot invalidate a good provider response. */
  }
}

class InventoryCache {
  good = new Map<string, Snapshot>()
  pending = new Map<string, Promise<Result>>()
  retryAfter = new Map<string, number>()
  lastError = new Map<string, InventoryError>()

  async read(
    db: Db,
    key: string,
    input: InventoryRequest,
    force: boolean,
    current: () => boolean,
  ): Promise<Result> {
    const running = this.pending.get(key)
    if (running) return running
    const previous = this.good.get(key) ?? restore(db, key, input)
    const fallback = (error?: InventoryError): Result => {
      const age = previous ? Date.now() - previous.updatedAt : -1
      return previous && age >= 0 && age < maxAge
        ? { ...previous, status: "cached" }
        : empty("failed", error ?? this.lastError.get(key))
    }
    const now = Date.now()
    if (
      !force &&
      previous &&
      now >= previous.updatedAt &&
      now - previous.updatedAt < ttl
    )
      return fallback()
    for (const [id, until] of this.retryAfter)
      if (until <= now || until > now + cooldown) {
        this.retryAfter.delete(id)
        this.lastError.delete(id)
      }
    if (
      this.pending.size >= 16 ||
      this.retryAfter.has(key) ||
      this.retryAfter.size + this.pending.size >= 512
    )
      return fallback()
    const task = this.probe(db, key, input, current)
      .then((result) => {
        if (result.status !== "failed") this.lastError.delete(key)
        if (force && result.status === "live")
          this.retryAfter.set(key, Date.now() + cooldown)
        return result
      })
      .catch((cause) => {
        const code = classifyFailure(cause)
        this.retryAfter.set(key, Date.now() + cooldown)
        this.lastError.set(key, code)
        logFailure(input, code, cause)
        // readPage reports only the HTTP status, never provider response text.
        if (code === "unauthorized" || code === "forbidden") {
          this.good.delete(key)
          if (restore(db, key, input)) db.setSetting(slot(key), "")
          return empty("failed", code)
        }
        return fallback(code)
      })
    this.pending.set(key, task)
    try {
      return await task
    } finally {
      this.pending.delete(key)
    }
  }

  async probe(
    db: Db,
    key: string,
    input: InventoryRequest,
    current: () => boolean,
  ): Promise<Result> {
    const models = await fetchInventory(input, AbortSignal.timeout(15_000))
    if (!models) return empty("builtin")
    if (!validModels(models, input)) throw Error("Unsafe inventory")
    if (!current()) return empty("failed")
    const snapshot = { models, updatedAt: Date.now() }
    this.good.delete(key)
    const oldest = this.good.keys().next().value
    if (this.good.size >= 64 && oldest) this.good.delete(oldest)
    this.good.set(key, snapshot)
    persist(db, key, snapshot)
    return { ...snapshot, status: "live" }
  }
}

const caches = new WeakMap<Db, InventoryCache>()

export async function handleModelInventory(
  req: Request,
  url: URL,
  db: Db,
  user: User,
) {
  const error = (status: number, error: string) =>
    Response.json({ error }, { status, headers })
  if (req.method !== "GET") return error(405, "GET only")
  const q = url.searchParams
  const scope = q.get("scope")
  const provider = q.get("provider")
  // inventorySource rejects unknown kinds and incompatible provider pairs.
  const kind = q.get("kind") as InventoryRequest["kind"] | null
  if (
    (scope !== "team" && scope !== "personal") ||
    !provider ||
    !kind ||
    (q.has("refresh") && q.get("refresh") !== "1") ||
    q.size !== (q.has("refresh") ? 4 : 3)
  )
    return error(400, "invalid inventory query")
  const cookie = "ob_session="
  const token = req.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(cookie))
    ?.slice(cookie.length)
  const denied = () => {
    const session = token && db.sessionByHash(sha256(token))
    if (
      !session ||
      session.userId !== user.id ||
      session.expiresAt <= Date.now()
    )
      return error(401, "unauthorized")
    const actor = db.userById(user.id)
    if (!actor || actor.disabled || actor.mustChangePassword)
      return error(403, "forbidden")
    if (scope === "team" && actor.role !== "admin")
      return error(403, "admin only")
    if (scope === "personal" && teamMode(db) === "team")
      return error(403, "team_locked")
  }
  const refusal = denied()
  if (refusal) return refusal

  const resolved = inventorySource(db, user.id, scope, kind, provider)
  if (!resolved) return error(400, "invalid inventory provider")
  const { source, hasVaultKey = false, ...credentials } = resolved
  const hasAccountId = !!credentials.accountId?.trim()
  const routing = kind === "system1" && provider === "cloudflare-jev"
    ? { hasGatewayId: !!(scope === "team" ? db.getTeamKey("cloudflare") : db.getUserKey(user.id, "cloudflare"))?.gatewayId }
    : {}
  const input = { kind, provider, ...credentials }
  // The adapter returns null for built-in-only providers before requiring
  // credentials, and rejects an empty key before any network request.
  if (!input.apiKey) {
    const status = await fetchInventory(input, AbortSignal.timeout(1000)).then(
      () => "builtin" as const,
      () => "missing" as const,
    )
    return Response.json(
      { ...empty(status), source, hasVaultKey, hasAccountId, ...routing },
      { headers },
    )
  }
  const missing =
    !hasAccountId &&
    [
      "cloudflare-workers-ai",
      "cloudflare-clef",
      "workers-ai",
      "cloudflare-stt",
      "cloudflare-tts",
    ].includes(provider)
  let cache = caches.get(db)
  if (!cache) {
    cache = new InventoryCache()
    caches.set(db, cache)
  }
  const key = sha256(
    JSON.stringify(["inventory-v1", user.id, scope, source, input]),
  )
  const resolve = () => inventorySource(db, user.id, scope, kind, provider)
  const unchanged = () => JSON.stringify(resolve()) === JSON.stringify(resolved)
  const result = missing
    ? empty("missing")
    : await cache.read(
        db,
        key,
        input,
        q.has("refresh"),
        () => !denied() && unchanged(),
      )
  // Every waiter must still have access, including on stale fallback.
  const revoked = denied()
  if (revoked) return revoked
  if (!unchanged()) {
    const latest = resolve()
    return Response.json(
      {
        ...empty(latest?.apiKey ? "failed" : "missing"),
        source: latest?.source ?? "none",
        hasVaultKey: !!latest?.hasVaultKey,
        hasAccountId: !!latest?.accountId,
      },
      { headers },
    )
  }
  return Response.json({ ...result, source, hasVaultKey, hasAccountId, ...routing }, { headers })
}
