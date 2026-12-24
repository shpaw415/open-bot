import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
import { inventorySource } from "./inventory-source"
import {
  fetchInventory,
  type InventoryRequest,
  type Model,
  type PagePool,
} from "./model-inventory"
import { sha256 } from "./passwords"
import { validSpeechProfile } from "./voice-profile"
import { retiredModel } from "./model-lifecycle"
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
  retiredIds?: string[]
}
const ttl = 15 * 60_000
const maxAge = 24 * 60 * 60_000
const cooldown = 30_000
export const empty = (
  status: Result["status"],
  error?: InventoryError,
): Result => ({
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
  return `model_inventory_v2:${sha256(key).slice(0, 2)}`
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
            (k === "maxChars" &&
              typeof v === "number" &&
              Number.isSafeInteger(v) &&
              v > 0 &&
              v <= 2000) ||
            (k === "speech" &&
              validSpeechProfile(input.kind, m.id, v) &&
              safe(JSON.stringify(v))) ||
            (["checkedAt", "retiresAt"].includes(k) &&
              Number.isSafeInteger(v) &&
              Number(v) > 0) ||
            ([
              "pendingSchema",
              "retired",
              "deprecated",
              "preview",
              "unsupported",
            ].includes(k) &&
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
      Buffer.from(sha256(key), "hex"),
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
    const cipher = createCipheriv(
      "aes-256-gcm",
      Buffer.from(sha256(key), "hex"),
      iv,
    )
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
    db.setSetting(
      slot(key),
      Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64"),
    )
  } catch {
    /* A cache write cannot invalidate a good provider response. */
  }
}

// A settings or access change cancels this projection only. It is not an
// upstream failure and must not put the shared credential into cooldown.
class SupersededInventory extends Error {}

class InventoryCache {
  pages: PagePool = new Map()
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
        ? {
            ...previous,
            status: "cached",
            ...((error ?? this.lastError.get(key)) && {
              error: error ?? this.lastError.get(key),
            }),
          }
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
    const task = this.probe(db, key, input, current, previous)
      .then((result) => {
        if (result.status !== "failed") this.lastError.delete(key)
        if (force && result.status === "live")
          this.retryAfter.set(key, Date.now() + cooldown)
        return result
      })
      .catch((cause) => {
        if (cause instanceof SupersededInventory) return empty("failed")
        const code = classifyFailure(cause)
        // An explicit authorization refusal invalidates the exact credential
        // even if the requester or the active credential has since changed.
        const refused = code === "unauthorized" || code === "forbidden"
        if (refused) {
          this.good.delete(key)
          if (restore(db, key, input)) db.setSetting(slot(key), "")
        }
        if (!current()) return empty("failed")
        this.retryAfter.set(key, Date.now() + cooldown)
        this.lastError.set(key, code)
        logFailure(input, code, cause)
        return refused ? empty("failed", code) : fallback(code)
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
    previous?: Snapshot,
  ): Promise<Result> {
    const models = await fetchInventory(input, AbortSignal.timeout(15_000), {
      pool: this.pages,
      previous: previous?.models,
      scope: key.slice(0, key.indexOf(":")),
      checkCurrent() {
        if (!current()) throw new SupersededInventory()
      },
    })
    if (!models) return empty("builtin")
    if (!validModels(models, input)) throw Error("Unsafe inventory")
    if (!current()) return empty("failed")
    const snapshot = { models, updatedAt: Date.now() }
    this.good.delete(key)
    const oldest = this.good.keys().next().value
    if (this.good.size >= 64 && oldest) this.good.delete(oldest)
    this.good.set(key, snapshot)
    if (input.provider === "cloudflare-tts") {
      for (const model of models) {
        if (model.maxChars) {
          const name = limitKey(key, model.id)
          if (db.getSetting(name) !== String(model.maxChars))
            db.setSetting(name, String(model.maxChars))
        }
      }
    }
    persist(db, key, snapshot)
    return { ...snapshot, status: "live" }
  }
}

const caches = new WeakMap<Db, InventoryCache>()

export type Scope = "personal" | "team"
export type Kind = InventoryRequest["kind"]

function context(
  db: Db,
  userId: string,
  scope: Scope,
  kind: Kind,
  provider: string,
) {
  const resolved = inventorySource(db, userId, scope, kind, provider)
  if (!resolved?.apiKey) return
  const { source, apiKey, accountId, baseUrl } = resolved
  const input = { kind, provider, apiKey, accountId, baseUrl }
  const owner = scope === "team" ? "team" : userId
  const group = sha256(
    JSON.stringify([
      "inventory-v2",
      scope,
      owner,
      source,
      apiKey,
      accountId,
    ]),
  )
  const key = `${group}:${sha256(JSON.stringify([group, input]))}`
  let cache = caches.get(db)
  if (!cache) {
    cache = new InventoryCache()
    caches.set(db, cache)
  }
  return { input, cache, key }
}

function decorate(db: Db, key: string, models: readonly Model[]): Model[] {
  const evidence = confirmedRetirements(db, key)
  return models.map((m) =>
    retiredModel(m.id) || evidence.includes(m.id)
      ? { ...m, retired: true, unsupported: true }
      : m,
  )
}

export function cachedModels(
  db: Db,
  userId: string,
  scope: Scope,
  kind: Kind,
  provider: string,
): readonly Model[] {
  return cachedSnapshot(db, userId, scope, kind, provider)?.models ?? []
}

export function cachedSnapshot(
  db: Db,
  userId: string,
  scope: Scope,
  kind: Kind,
  provider: string,
) {
  const ctx = context(db, userId, scope, kind, provider)
  if (!ctx) return
  const { cache, key, input } = ctx
  const saved = cache.good.get(key) ?? restore(db, key, input)
  const age = saved ? Date.now() - saved.updatedAt : -1
  if (saved && age >= 0 && age < maxAge)
    return { ...saved, models: decorate(db, key, saved.models) }
}

export async function readInventory(
  db: Db,
  userId: string,
  scope: Scope,
  kind: Kind,
  provider: string,
  force: boolean,
  current: () => boolean,
): Promise<Result> {
  const ctx = context(db, userId, scope, kind, provider)
  if (!ctx) return empty("missing")
  const { cache, key, input } = ctx
  const valid = () =>
    current() && context(db, userId, scope, kind, provider)?.key === key
  const result = await cache.read(db, key, input, force, valid)
  if (!valid()) return empty("failed")
  const retiredIds = confirmedRetirements(db, key)
  return {
    ...result,
    models: decorate(db, key, result.models),
    ...(retiredIds.length && { retiredIds }),
  }
}

function confirmedRetirements(db: Db, key: string): string[] {
  const raw = db.getSetting("model_retired:" + sha256(key))
  if (!raw) return []
  try {
    const ids = JSON.parse(raw)
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []
  } catch {
    return []
  }
}

export function markRetired(
  db: Db,
  userId: string,
  scope: Scope,
  kind: Kind,
  provider: string,
  id: string,
  apiKey: string,
  accountId: string,
) {
  const ctx = context(db, userId, scope, kind, provider)
  if (
    !ctx ||
    ctx.input.apiKey !== apiKey ||
    ctx.input.accountId !== accountId ||
    !/^@cf\/[\w.-]+\/[\w.-]+$/.test(id)
  )
    return
  const { key } = ctx
  db.setSetting(
    "model_retired:" + sha256(key),
    JSON.stringify(
      [...new Set([...confirmedRetirements(db, key), id])].slice(-256),
    ),
  )
  // Preserve unaffected options, even if revalidation is rate limited.
  void readInventory(db, userId, scope, kind, provider, true, () => true).catch(
    () => {},
  )
}

export function isRetired(
  db: Db,
  userId: string,
  scope: Scope,
  kind: Kind,
  provider: string,
  id: string,
) {
  if (retiredModel(id)) return true
  const ctx = context(db, userId, scope, kind, provider)
  return !!ctx && confirmedRetirements(db, ctx.key).includes(id)
}

function limitKey(key: string, id: string) {
  return "speech_limit:" + sha256(JSON.stringify([key, id]))
}

export function verifiedSpeechLimit(
  db: Db,
  uid: string,
  scope: Scope,
  id: string,
): number | undefined {
  const ctx = context(db, uid, scope, "tts", "cloudflare-tts")
  if (!ctx) return
  const n = Number(db.getSetting(limitKey(ctx.key, id)))
  return Number.isSafeInteger(n) && n > 0 && n <= 2000 ? n : undefined
}

// A custom ID may be absent from a partial catalog. It cannot override a
// known-incompatible entry for this exact origin and credential.
export function incompatibleModel(
  db: Db,
  uid: string,
  scope: Scope,
  kind: Kind,
  provider: string,
  id: string,
  credentials?: { apiKey?: string | null; accountId?: string | null },
) {
  if (!id || !provider) return false
  if (
    ["cloudflare-workers-ai", "workers-ai"].includes(provider) &&
    retiredModel(id)
  )
    return true
  const source = inventorySource(db, uid, scope, kind, provider)
  if (
    !source?.apiKey ||
    (credentials?.apiKey && credentials.apiKey !== source.apiKey) ||
    (credentials?.accountId && credentials.accountId !== source.accountId)
  )
    return false
  return cachedModels(db, uid, scope, kind, provider).some(
    (m) => m.id === id && (m.retired || m.unsupported),
  )
}
