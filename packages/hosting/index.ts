// Dashboard and CLI use the same owner API. Only an upload accepts a deploy token.
export const sitesPath = "/api/hosting/sites"

export type SiteBuild = {
  worker?: SiteWorker
  approvedAudience?: "public" | "private"
  id: string
  createdAt: number
  expiresAt: number
  promoted: boolean
  digest: string
  spaFallback: boolean
  files: { path: string; size: number; digest: string }[]
  preview: string
}
export type SiteDomain = {
  host: string
  proof: string
  target: string
  status: "pending" | "active" | "renewal-failed" | "suspended"
  checkedAt: number | null
  expiresAt: number | null
}
export type SharedSite = {
  id: string
  name: string
  build: string
  url: string
}
export type SiteOperations = {
  storageBytes: number
  staticResponses: number
  staticMeanMs: number
  revalidated: number
  activeSockets: number
  worker?: {
    workerCalls: number
    coldStarts: number
    queueMs: number
    workerDenied: number
  }
}
export type Site = {
  operations?: SiteOperations
  domains?: SiteDomain[]
  viewers?: { id: string; email: string }[]
  audit?: { at: number; event: string; detail: string }[]
  id: string
  name: string
  generation: number
  active: string | null
  public: boolean
  hasToken: boolean
  builds: SiteBuild[]
  url: string
  domain: string
  certificate: "ready" | "unavailable"
  traffic: { requests: number; bytes: number; denied: number }
  failures: { at: number; message: string }[]
}
export type SitesOverview = { sites: Site[]; shared?: SharedSite[] }
export type SiteAction =
  | { op: "create"; name: string }
  | {
      op: "activate"
      id: string
      generation: number
      build: string
      public: boolean
      confirmed: true
    }
  | { op: "remove"; id: string; generation: number; confirmed: true }
  | { op: "rotate" | "revoke"; id: string; confirmed: true }
  | { op: "open"; id: string; build: string; preview: boolean; host?: string }
  | {
      op: "claim" | "detach" | "verify"
      id: string
      generation: number
      host: string
      confirmed: true
    }
  | {
      op: "invite"
      id: string
      generation: number
      email: string
      confirmed: true
    }
  | {
      op: "uninvite"
      id: string
      generation: number
      userId: string
      confirmed: true
    }

export type SiteRoute = {
  method: "GET" | "POST"
  path: string
  handler: string
  access: "public" | "member"
}
export type SiteProgram = {
  entry: string
  source: string
  routes: SiteRoute[]
  database: boolean
  live: boolean
}
export type SiteWorker = Omit<SiteProgram, "source"> & { sourceDigest: string }

function record(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

export function validSiteProgram(value: unknown): value is SiteProgram {
  if (!record(value, ["entry", "source", "routes", "database", "live"]))
    return false
  const { entry, source, routes, database, live } = value
  if (
    !validSiteModule(entry, source) ||
    typeof database !== "boolean" ||
    typeof live !== "boolean" ||
    !Array.isArray(routes) ||
    routes.length < 1 ||
    routes.length > 8
  )
    return false
  const seen = new Set<string>()
  for (const route of routes) {
    if (!record(route, ["method", "path", "handler", "access"])) return false
    const { method, path, handler, access } = route
    if (
      (method !== "GET" && method !== "POST") ||
      (access !== "member" && access !== "public") ||
      typeof path !== "string" ||
      !/^\/api\/[a-z][a-z0-9_-]{0,47}(?:\/[a-z][a-z0-9_-]{0,47}){0,3}$/.test(
        path,
      ) ||
      typeof handler !== "string" ||
      !/^[a-z][a-zA-Z0-9_]{0,31}$/.test(handler) ||
      handler === "increment" ||
      handler in Object.prototype ||
      seen.has(method + path)
    )
      return false
    seen.add(method + path)
  }
  return true
}

export function validSiteModule(entry: unknown, source: unknown): boolean {
  return !(
    typeof entry !== "string" ||
    entry.length > 257 ||
    !/^\.\/(?:[a-zA-Z0-9_-](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?\/){0,15}[a-z0-9][a-z0-9._-]{0,60}\.(js|ts)$/.test(
      entry,
    ) ||
    typeof source !== "string" ||
    !source.trim() ||
    source.includes("\0") ||
    new TextEncoder().encode(source).length > 65536
  )
}
