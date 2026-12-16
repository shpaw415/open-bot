import type { Db } from "@open-bot/db"
import { ProviderRefusal } from "./plugin-provider-network"

export type PoolRef = { userId: string; slot: string; target: string; key: string }
type Mode = "primary" | "failover" | "rotate"
type Health = { status: number | null; cooldownUntil: number }
type Policy = { mode: Mode; revision: string; cursor: number; health: Record<number, Health> }

const extras = [1, 2, 3]
const slug = (slot: string, index: number) => `${slot}:pool:${index}`
const setting = (uid: string, slot: string) => `inference-pool:${JSON.stringify([uid, slot])}`
const validKey = (key: unknown): key is string => typeof key === "string" && /^[\x21-\x7e]{1,4096}$/.test(key)
const isMode = (mode: unknown): mode is Mode => mode === "primary" || mode === "failover" || mode === "rotate"
const unavailable = () => new Error("Provider unavailable")

function authorized(db: Db, ref: PoolRef) {
  const primary = db.getUserKey(ref.userId, ref.slot)
  return primary?.baseUrl === ref.target && primary.apiKey === ref.key
}

function members(db: Db, ref: PoolRef) {
  const keys = [{ index: 0, key: ref.key }]
  for (const index of extras) {
    const row = db.getUserKey(ref.userId, slug(ref.slot, index))
    if (row?.baseUrl === ref.target && validKey(row.apiKey) && !keys.some(k => k.key === row.apiKey)) {
      keys.push({ index, key: row.apiKey })
    }
  }
  return keys
}

function policy(db: Db, name: string): Policy {
  const raw = db.getSetting(name)
  if (!raw) return { mode: "primary", revision: "", cursor: 0, health: {} }
  const saved: Policy = JSON.parse(raw)
  if (!isMode(saved.mode) || !saved.revision || !saved.health) throw unavailable()
  return saved
}

export function poolSecrets(db: Db, ref: PoolRef): string[] {
  return members(db, ref).map(k => k.key)
}

export function poolStatus(db: Db, ref: PoolRef) {
  const { mode, health } = policy(db, setting(ref.userId, ref.slot))
  const keys = members(db, ref).map(({ index }) => ({
    index,
    status: health[index]?.status ?? null,
    cooldownUntil: health[index]?.cooldownUntil ?? 0,
  }))
  return { mode, keys }
}

export function replacePrimary(db: Db, ref: PoolRef, key: string) {
  const name = setting(ref.userId, ref.slot)
  if (members(db, ref).some(k => k.index && k.key === key)) return false
  const state = policy(db, name)
  state.revision = crypto.randomUUID()
  state.cursor = 0
  delete state.health[0]
  db.setSetting(name, JSON.stringify(state))
  return true
}

export function clearPool(db: Db, uid: string, slot: string) {
  db.atomic(() => {
    for (const index of extras) db.clearUserKey(uid, slug(slot, index))
    // Keep a generation even for an empty pool: clear + reauthorize can reuse the same key.
    db.setSetting(setting(uid, slot), JSON.stringify({ mode: "primary", revision: crypto.randomUUID(), cursor: 0, health: {} }))
  })
}

export function editPool(db: Db, ref: PoolRef, body: Record<string, unknown>): boolean {
  return db.atomic(() => {
    if (!authorized(db, ref) || !validKey(ref.key)) return false
    const name = setting(ref.userId, ref.slot)
    const state = policy(db, name)
    const keys = members(db, ref)
    const { action, key, index, mode } = body
    if (action === "addKey") {
      const free = extras.find(i => !db.getUserKey(ref.userId, slug(ref.slot, i)))
      if (!free || !validKey(key) || keys.some(k => k.key === key)) return false
      db.setUserKey(ref.userId, slug(ref.slot, free), {
        apiKey: key, baseUrl: ref.target, accountId: "", gatewayId: "", gatewaySlug: "", gatewayToken: "",
      })
      delete state.health[free]
    } else if (action === "removeKey") {
      if (typeof index !== "number" || index === 0 || !keys.some(k => k.index === index)) return false
      db.clearUserKey(ref.userId, slug(ref.slot, index))
      delete state.health[index]
    } else if (action === "poolMode" && isMode(mode)) {
      state.mode = mode
      state.cursor = 0
    } else return false
    state.revision = crypto.randomUUID()
    db.setSetting(name, JSON.stringify(state))
    return true
  })
}

export async function pooledRequest(
  db: Db,
  ref: PoolRef,
  signal: AbortSignal,
  current: () => boolean,
  attempt: (key: string, valid: () => boolean) => Promise<ReadableStream<Uint8Array>>,
): Promise<ReadableStream<Uint8Array>> {
  const name = setting(ref.userId, ref.slot)
  const live = () => !signal.aborted && current() && authorized(db, ref)
  const { mode, revision, order } = db.atomic(() => {
    if (!live()) throw unavailable()
    const state = policy(db, name)
    const { mode, revision } = state
    if (mode === "primary") return { mode, revision, order: [{ index: 0, key: ref.key }] }
    const keys = members(db, ref).filter(k => !(state.health[k.index]?.cooldownUntil > Date.now()))
    if (!keys.length) throw unavailable()
    if (mode === "rotate") {
      const start = Math.max(0, keys.findIndex(k => k.index >= state.cursor))
      keys.push(...keys.splice(0, start))
      state.cursor = keys[0].index + 1
      db.setSetting(name, JSON.stringify(state))
    }
    return { mode, revision, order: keys }
  })

  for (const { index, key } of order) {
    const valid = () => {
      if (!live() || policy(db, name).revision !== revision) return false
      if (!index) return true
      const row = db.getUserKey(ref.userId, slug(ref.slot, index))
      return row?.baseUrl === ref.target && row.apiKey === key
    }
    if (!valid()) throw unavailable()
    if (mode !== "primary" && policy(db, name).health[index]?.cooldownUntil > Date.now()) continue
    let stream: ReadableStream<Uint8Array>
    try {
      stream = await attempt(key, valid)
    } catch (error) {
      if (!(error instanceof ProviderRefusal)) {
        throw unavailable()
      }
      db.atomic(() => {
        if (!valid()) throw unavailable()
        const state = policy(db, name)
        const { status, retryAfterMs } = error
        const delay = ![401,429,503].includes(status) ? 0 : retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
          ? retryAfterMs : status === 401 ? 300_000 : 30_000
        const until = delay ? Math.min(Number.MAX_SAFE_INTEGER, Date.now() + delay) : 0
        state.health[index] = { status, cooldownUntil: Math.max(until, state.health[index]?.cooldownUntil ?? 0) }
        db.setSetting(name, JSON.stringify(state))
      })
      if (mode === "primary" || ![401,429,503].includes(error.status)) throw unavailable()
      continue
    }

    // Once a stream exists, even a failed health write must never trigger another attempt.
    try {
      db.atomic(() => {
        if (!valid()) throw unavailable()
        const state = policy(db, name)
        // An overlapping refusal takes precedence over a late success.
        if (state.health[index]?.cooldownUntil > Date.now()) return
        state.health[index] = { status: 200, cooldownUntil: 0 }
        db.setSetting(name, JSON.stringify(state))
      })
      return stream
    } catch {
      void stream.cancel().catch(() => {})
      throw unavailable()
    }
  }
  throw unavailable()
}
