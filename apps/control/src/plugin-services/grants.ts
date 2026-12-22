import type { Db } from "@open-bot/db"
export type ServiceGrant = {
  id: string
  consumer: string
  binding: string
  provider: string
  revision: string
}
const key = (user: string) => `plugin_services:${user}`
export function grants(db: Db, user: string): ServiceGrant[] {
  const raw = db.getSetting(key(user))
  return raw ? JSON.parse(raw) : []
}
const running = new Map<string, Set<AbortController>>()
export function track(id: string, controller: AbortController) {
  const requests = running.get(id) ?? new Set()
  running.set(id, requests)
  requests.add(controller)
  return () => {
    requests.delete(controller)
    if (!requests.size) running.delete(id)
  }
}
export function replaceGrants(
  db: Db,
  user: string,
  remove: (g: ServiceGrant) => boolean,
  add?: ServiceGrant,
) {
  const old = grants(db, user)
  const next = old.filter((g) => !remove(g))
  if (!add && next.length === old.length) return
  if (add) next.push(add)
  db.setSetting(key(user), JSON.stringify(next))
  for (const grant of old)
    if (remove(grant))
      for (const call of running.get(grant.id) ?? []) call.abort()
}
export function revokePluginServices(db: Db, user: string, id: string) {
  replaceGrants(db, user, (g) => g.consumer === id || g.provider === id)
}
