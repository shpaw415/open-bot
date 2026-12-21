import type { Db } from "@open-bot/db"
import { randomToken, sha256 } from "../passwords"

export const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
export const siteCookie = "__Host-ob_site"

export function cookieHash(req: Request, name: string) {
  const raw = req.headers.get("cookie") ?? ""
  if (raw.includes(",")) return
  const matches = raw
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.split("=", 1)[0].trim() === name)
  if (matches.length !== 1 || !matches[0].startsWith(`${name}=`)) return
  const value = matches[0].slice(name.length + 1)
  if (/^[A-Za-z0-9_-]{1,128}$/.test(value)) return sha256(value)
}

export function ownerFor(db: Db, hash: string | undefined) {
  const session = hash && db.sessionByHash(hash)
  if (!session || session.expiresAt <= Date.now()) return
  const owner = db.userById(session.userId)
  if (owner && !owner.disabled && !owner.mustChangePassword) return owner.id
}

type Grant = {
  session: string
  host: string
  generation: number
  build: string
  until: number
}
type Route = NonNullable<ReturnType<Db["sites"]["route"]>>

// The owner is the only allowed viewer in this pilot. A dashboard login
// never leaves control. Both one-use codes and private cookies die on restart.
export function siteAccess(db: Db) {
  const codes = new Map<string, Grant>()
  const sessions = new Map<string, Grant>()
  function issue(store: Map<string, Grant>, grant: Grant) {
    if (store.size >= 1024) {
      for (const [key, g] of store) if (g.until <= Date.now()) store.delete(key)
      if (store.size >= 1024) throw Error("Site session limit")
    }
    const value = randomToken()
    store.set(sha256(value), grant)
    return value
  }
  function valid(g: Grant | undefined, host: string, r: Route): g is Grant {
    return (
      !!g &&
      g.until > Date.now() &&
      g.host === host &&
      g.build === r.build &&
      g.generation === r.generation &&
      ownerFor(db, g.session) === r.owner
    )
  }
  return {
    code(session: string, host: string, r: Route) {
      return issue(codes, {
        session,
        host,
        build: r.build,
        generation: r.generation,
        until: Date.now() + 60000,
      })
    },
    exchange(code: string, host: string, r: Route) {
      const hash = sha256(code)
      const grant = codes.get(hash)
      if (!valid(grant, host, r)) return
      codes.delete(hash)
      return issue(sessions, { ...grant, until: Date.now() + 1800000 })
    },
    allowed(req: Request, host: string, r: Route) {
      return (
        r.public ||
        valid(sessions.get(cookieHash(req, siteCookie) ?? ""), host, r)
      )
    },
  }
}

// Only aggregate host-owned data, bounded independently of site churn.
export function siteMetrics() {
  const records = new Map<
    string,
    {
      traffic: { requests: number; bytes: number; denied: number }
      failures: { at: number; message: string }[]
    }
  >()
  return (id: string) => {
    let entry = records.get(id)
    if (!entry) {
      if (records.size >= 128)
        records.delete(records.keys().next().value as string)
      entry = { traffic: { requests: 0, bytes: 0, denied: 0 }, failures: [] }
      records.set(id, entry)
    }
    return entry
  }
}
export type Hosting = {
  db: Db
  dashboard: string
  domain: string
  ready: () => boolean
  access: ReturnType<typeof siteAccess>
  metrics: ReturnType<typeof siteMetrics>
}

export function siteHost(domain: string, id: string, preview: boolean) {
  return `${preview ? "p" : "s"}-${id}.${domain}`
}
