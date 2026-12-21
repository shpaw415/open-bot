import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import type { Db } from "@open-bot/db"
import { getDomain } from "tldts"
import { cookieSecure, pagesOrigin, publicOrigin } from "../env"
import { siteAccess, siteMetrics } from "./access"
import { deniedSite, serveSite } from "./assets"
import { siteManagement } from "./management"

export { siteMissing } from "./management"

export type SiteConfig = {
  port: number
  domain: string
  dashboard: string
  pages?: string
  certificate: string
}

function boundary(host: string) {
  const domain = getDomain(host, { allowPrivateDomains: true })
  if (!domain) throw Error("Expected a dedicated site domain")
  return domain
}

// The pilot trusts a local TLS terminator. Check the public leaf certificate
// supplied by the operator. The edge owns key custody, chain and DNS checks.
export function startSites(db: Db, config: SiteConfig) {
  const { domain, dashboard, pages, port } = config
  const origin = new URL(dashboard)
  if (
    origin.origin !== dashboard ||
    origin.protocol !== "https:" ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
    domain.length > 214 ||
    [origin.hostname, ...(pages ? [new URL(pages).hostname] : [])].some(
      (host) => boundary(host) === boundary(domain),
    )
  )
    throw Error(
      "Use a dedicated hosting domain separate from dashboard and plugin origins",
    )
  const cert = new X509Certificate(config.certificate)
  const validFrom = Date.parse(cert.validFrom),
    validTo = Date.parse(cert.validTo)
  const matches =
    cert.checkHost(`s-probe.${domain}`, { subject: "never" }) === `*.${domain}`
  const ctx = {
    db,
    domain,
    dashboard,
    access: siteAccess(db),
    metrics: siteMetrics(),
    ready: () => matches && validFrom <= Date.now() && Date.now() < validTo,
  }
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    maxRequestBodySize: 1024,
    idleTimeout: 10,
    async fetch(req, server) {
      try {
        return await serveSite(ctx, req, server.requestIP(req)?.address)
      } catch {
        return deniedSite()
      }
    },
    error: () => deniedSite(),
  })
  return { server, manage: siteManagement(ctx), domain }
}
export type SiteService = ReturnType<typeof startSites>

export function configuredSites(db: Db) {
  if (process.env.OPEN_BOT_HOSTING !== "1") return
  const port = Number(process.env.OPEN_BOT_HOSTING_PORT)
  const domain = process.env.OPEN_BOT_HOSTING_DOMAIN
  const pem = process.env.OPEN_BOT_HOSTING_CERT_FILE
  if (
    !domain ||
    !pem ||
    !cookieSecure ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    (process.env.OPEN_BOT_PAGES_ORIGIN && !pagesOrigin())
  )
    throw Error("Invalid hosting configuration")
  return startSites(db, {
    port,
    domain,
    certificate: readFileSync(pem, "utf8"),
    dashboard: publicOrigin(),
    pages: pagesOrigin(),
  })
}
