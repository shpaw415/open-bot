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
export type Site = {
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
export type SitesOverview = { sites: Site[] }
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
  | { op: "open"; id: string; build: string; preview: boolean }
