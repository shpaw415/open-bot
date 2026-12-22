import { type Db, siteLimits } from "@open-bot/db"
import { randomToken, sha256 } from "../passwords"
import type { siteLive } from "./live"
import type { registry } from "./registry"
import type { SiteRuntime } from "./runtime"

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

type Identity = { session: string } | { user: string; credential: string }
type Grant = {
  identity: Identity
  site: string
  host: string
  generation: number
  build: string
  until: number
}
export type Route = NonNullable<ReturnType<Db["sites"]["route"]>> & {
  preview: boolean
}

// The visitor form has no dashboard session. Re-check its account on each
// request, including credential rotation. Previews remain owner-only.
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
    if (!g) return false
    const identity = g.identity
    let user: string | undefined
    if ("session" in identity) user = ownerFor(db, identity.session)
    else {
      const account = db.userById(identity.user)
      if (
        account &&
        !account.disabled &&
        !account.mustChangePassword &&
        sha256(account.passwordHash) === identity.credential
      )
        user = account.id
    }
    return (
      !!user &&
      g.site === r.id &&
      g.until > Date.now() &&
      g.host === host &&
      g.build === r.build &&
      g.generation === r.generation &&
      (user === r.owner || (!r.preview && db.hosting.allowed(r.id, user)))
    )
  }
  return {
    code(identity: Identity, host: string, r: Route) {
      return issue(codes, {
        identity,
        site: r.id,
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
    logout(req: Request, host: string) {
      const hash = cookieHash(req, siteCookie)
      if (hash && sessions.get(hash)?.host === host) sessions.delete(hash)
    },
    member(hash: string | undefined, host: string, r: Route) {
      const grant = sessions.get(hash ?? "")
      if (!valid(grant, host, r)) return
      return "user" in grant.identity
        ? grant.identity.user
        : ownerFor(db, grant.identity.session)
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
      staticResponses: number
      staticMs: number
      revalidated: number
      failures: { at: number; message: string }[]
    }
  >()
  return (id: string) => {
    let entry = records.get(id)
    if (!entry) {
      if (records.size >= siteLimits.instanceSites)
        records.delete(records.keys().next().value as string)
      entry = {
        traffic: { requests: 0, bytes: 0, denied: 0 },
        failures: [],
        staticResponses: 0,
        staticMs: 0,
        revalidated: 0,
      }
      records.set(id, entry)
    }
    return entry
  }
}
export type Hosting = {
  runtime?: SiteRuntime
  live?: ReturnType<typeof siteLive>
  db: Db
  dashboard: string
  domain: string
  ready: () => boolean
  peer: string
  access: ReturnType<typeof siteAccess>
  metrics: ReturnType<typeof siteMetrics>
  registry: ReturnType<typeof registry>
  budget: ReturnType<typeof siteBudget>
}

export function siteHost(domain: string, id: string, preview: boolean) {
  return `${preview ? "p" : "s"}-${id}.${domain}`
}

// Platform and custom aliases share a fixed window. Limit lookup work
// before reading blobs and charge only bodies actually sent to the client.
export function siteBudget(requests = 1200, bytes = 128 * 1024 * 1024) {
  const usage = new Map<string, { requests: number; bytes: number }>()
  let start = performance.now()
  return (id: string, size?: number) => {
    if (performance.now() - start >= 60000) {
      start = performance.now()
      usage.clear()
    }
    const used = usage.get(id) ?? { requests: 0, bytes: 0 }
    if (!usage.has(id) && usage.size >= 256) return false
    usage.set(id, used)
    if (size === undefined) return ++used.requests <= requests
    if (used.bytes + size > bytes) return false
    used.bytes += size
    return true
  }
}
