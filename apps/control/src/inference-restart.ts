import type { Db } from "@open-bot/db"
import { endpoint, pendingRestart, restartOpencode } from "./docker"
import { basicOpencodeAuth, clearModelVariants } from "./effort"
import type { EventHub } from "./events"
import { pluginPrefix } from "./plugin-providers"

// Pack sync and background upgrades share the server's DB but have no request hub.
const hubs = new WeakMap<Db, EventHub>()
export function bindInferenceHub(db: Db, hub: EventHub) {
  hubs.set(db, hub)
}

type Catalog = Record<string, { models: object }>
function matches(body: unknown, expected: Catalog) {
  const data = body as { connected?: unknown; all?: unknown }
  if (!Array.isArray(data?.connected) || !Array.isArray(data.all)) return false
  const tracked = (id: string) => id.startsWith(pluginPrefix) || (id === "open-bot-ai" && Object.hasOwn(expected, id))
  const wanted = new Set(Object.keys(expected))
  for (const id of data.connected) {
    if (typeof id !== "string" || (tracked(id) && !wanted.delete(id))) return false
  }
  if (wanted.size) return false
  // Check `all` too: a removed provider may still be listed but disconnected.
  const remaining = new Set(Object.keys(expected))
  for (const row of data.all) {
    if (typeof row?.id !== "string") return false
    if (!tracked(row.id)) continue
    if (!remaining.delete(row.id) || !row.models || typeof row.models !== "object" || Array.isArray(row.models)) return false
    const models = Object.keys(expected[row.id].models)
    if (models.length !== Object.keys(row.models).length || !models.every(m => Object.hasOwn(row.models, m))) return false
  }
  return !remaining.size
}

const runtime = {
  restart: restartOpencode,
  pending: pendingRestart,
  sleep: (ms: number) => Bun.sleep(ms),
  async read(uid: string, password: string): Promise<unknown> {
    const base = await endpoint(uid, "opencode", 4096)
    const response = await fetch(`${base}/provider`, {
      headers: basicOpencodeAuth(password), redirect: "error", signal: AbortSignal.timeout(5000),
    })
    return response.ok ? response.json() : null
  },
}

const confirming = new Map<string, symbol>()
export async function restartForInference(db: Db, uid: string, config: Catalog,
  hub = hubs.get(db), deps = runtime) {
  const token = Symbol()
  confirming.set(uid, token)
  const current = () => confirming.get(uid) === token
  clearModelVariants(uid)
  try {
    await deps.restart(uid, { db, hub })
  } catch (error) {
    if (current()) confirming.delete(uid)
    throw error
  }
  // Never keep an install or the per-user sync queue waiting on a busy turn.
  async function confirm() {
    await deps.pending(uid)
    const desktop = db.desktop(uid)
    if (!desktop || !hub) return
    for (let attempt = 0; attempt < 30 && current(); attempt++) {
      if (attempt) await deps.sleep(2000)
      if (!current()) return
      const body = await deps.read(uid, desktop.opencodePassword).catch(() => null)
      if (current() && matches(body, config)) {
        clearModelVariants(uid)
        hub.emit(uid, { type: "models.changed" })
        return
      }
    }
    if (current()) console.warn("Plugin provider catalog not confirmed")
  }
  void confirm().catch(() => console.warn("Plugin provider restart not confirmed"))
    .finally(() => { if (current()) confirming.delete(uid) })
}
