// Dashboard and CLI use the same owner API. Only an upload accepts a deploy token.
export const sitesPath = "/api/hosting/sites"

export type SiteBuild = {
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
export type Site = {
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
