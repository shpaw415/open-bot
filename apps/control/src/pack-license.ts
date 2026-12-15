import type { Db } from "@open-bot/db"
import { marketplaceUrl } from "./env"
import { HttpError } from "./http-error"
import { audience, catalog } from "./pack-state"
import { teamMode } from "./team"

type Allocation = { organizationId: string; version: string; seats: number }
const key = "pack_allocations"
const pending = new Map<string, Promise<string>>()
function allocations(db: Db): Record<string, Allocation> {
  return JSON.parse(db.getSetting(key) ?? "{}")
}
function count(db: Db, id: string) {
  if (teamMode(db) !== "team") return 0
  const c = catalog(db)
  return db
    .listUsers()
    .filter((u) => !u.disabled && audience(db, c, u.id).plugins.has(id)).length
}
export function reserve(
  db: Db,
  id: string,
  version: string,
  cleanup = false,
  request: (url: URL, init: RequestInit) => Promise<Response> = fetch,
  base = marketplaceUrl,
) {
  const job = (pending.get(id) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const fail = new HttpError(
        402,
        `Verify organization registration and available seats for ${id}`,
        "pack_license",
      )
      const token = db.getSetting("marketplace_api_key")
      if (!token || !base) throw fail
      const seats = count(db, id),
        prior = allocations(db)[id]
      if (!seats && !cleanup) throw fail
      if (cleanup && (!prior || prior.seats === seats)) return ""
      const url = new URL(
        `${base}/api/plugins/${encodeURIComponent(id)}/entitlement`,
      )
      url.searchParams.set("version", version)
      const headers = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      }
      async function send(write: boolean) {
        const response = await request(url, {
          headers,
          method: write ? "POST" : "GET",
          body: write ? JSON.stringify({ seats }) : undefined,
          signal: AbortSignal.timeout(12000),
          redirect: "error",
        })
        if (!response.ok) throw fail
        const r = (await response.json()) as {
          pluginId: string
          organizationId: string
          licensed: boolean
          version: string
          allocated: number
        }
        if (
          !r.organizationId ||
          r.pluginId !== id ||
          (seats && r.version !== version)
        )
          throw fail
        return r
      }
      const organizationId =
        prior?.organizationId ?? (await send(false)).organizationId
      url.searchParams.set("organizationId", organizationId)
      const result = await send(true).catch(() => send(false))
      if (
        result.organizationId !== organizationId ||
        result.allocated !== seats ||
        (seats && !result.licensed)
      )
        throw fail
      const state = allocations(db)
      if (seats) state[id] = { organizationId, version, seats }
      else delete state[id]
      db.setSetting(key, JSON.stringify(state))
      if (count(db, id) !== seats) throw fail
      return organizationId
    })
    .finally(() => {
      if (pending.get(id) === job) pending.delete(id)
    })
  pending.set(id, job)
  return job
}
export function resizeLicenses(db: Db) {
  for (const [id, a] of Object.entries(allocations(db)))
    void reserve(db, id, a.version, true).catch(() =>
      console.warn("Team seat reconciliation deferred", id),
    )
}
