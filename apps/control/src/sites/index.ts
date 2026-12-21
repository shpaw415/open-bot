import { X509Certificate } from "node:crypto"
import { chmodSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import { cookieSecure, pagesOrigin, publicOrigin } from "../env"
import { type Hosting, siteAccess, siteBudget, siteMetrics } from "./access"
import { MAX_ARCHIVE_BYTES } from "./archive"
import { deniedSite, serveSite } from "./assets"
import type { verifyDomain } from "./domains"
import { type LiveSocket, siteLive } from "./live"
import { siteManagement, siteMissing } from "./management"
import { signInHosts, validatePlatform } from "./platform"
import { registry } from "./registry"
import type { SiteRuntime } from "./runtime"
import { checkDirectory, prepareSockets } from "./sockets"

export { siteMissing } from "./management"

export type SiteConfig = {
  runtime?: SiteRuntime
  port: number
  domain: string
  dashboard: string
  pages?: string
  signIns?: string[]
  certificate: string
  certDir?: string
  socketDir?: string
  verify?: typeof verifyDomain
  refreshCertificate?: () => string
}

// The pilot trusts a local TLS terminator. Check the public leaf certificate
// supplied by the operator. The edge owns key custody, chain and DNS checks.
export function startSites(db: Db, config: SiteConfig) {
  const { domain, dashboard, pages, port } = config
  const origin = new URL(dashboard)
  validatePlatform(domain, dashboard, pages, config.signIns)
  let until = 0,
    from = 0
  function load(pem: string) {
    until = 0
    const cert = new X509Certificate(pem)
    if (
      cert.checkHost(`s-probe.${domain}`, { subject: "never" }) ===
      `*.${domain}`
    ) {
      from = Date.parse(cert.validFrom)
      until = Date.parse(cert.validTo)
    }
  }
  load(config.certificate)
  const ready = () => from <= Date.now() && Date.now() < until
  const names = registry(db, config, ready)
  const dir = config.socketDir
  if (dir) checkDirectory(dir)
  const budget = siteBudget()
  const ctx: Hosting = {
    db,
    domain,
    dashboard,
    access: siteAccess(db),
    metrics: siteMetrics(),
    ready,
    registry: names,
    budget,
    runtime: config.runtime,
    peer: dir ? "unix" : "127.0.0.1",
  }
  const server = Bun.serve<LiveSocket>({
    ...(dir
      ? { unix: join(dir, "sites.sock") }
      : { port, hostname: "127.0.0.1", idleTimeout: 10 }),
    maxRequestBodySize: config.runtime ? 8192 : 1024,
    websocket: {
      open: (ws) => ws.data.open(ws),
      message: (ws, msg) => ws.data.message(msg),
      close: (ws) => ws.data.close(),
      maxPayloadLength: 1024,
      backpressureLimit: 32768,
      closeOnBackpressureLimit: true,
      perMessageDeflate: false,
    },
    async fetch(req, server) {
      try {
        return await serveSite(
          ctx,
          req,
          dir ? "unix" : server.requestIP(req)?.address,
          (data, headers) => server.upgrade(req, { data, headers }),
        )
      } catch {
        return deniedSite()
      }
    },
    error: () => deniedSite(),
  })
  const manage = siteManagement(ctx)
  function bindManagement(folder: string) {
    const unix = join(folder, "management.sock")
    const listener = Bun.serve({
      unix,
      maxRequestBodySize: MAX_ARCHIVE_BYTES,
      fetch: (req) => manage(req, "unix"),
      error: () => siteMissing(),
    })
    try {
      // The restricted parent directory grants access to the proxy group.
      for (const socket of [unix, join(folder, "sites.sock")])
        chmodSync(socket, 0o660)
      return listener
    } catch (error) {
      listener.stop(true)
      throw error
    }
  }
  const management = dir
    ? (() => {
        try {
          return bindManagement(dir)
        } catch (error) {
          server.stop(true)
          throw error
        }
      })()
    : undefined
  if (config.runtime)
    ctx.live = siteLive(db, budget, (site, bytes) => {
      ctx.metrics(site).traffic.bytes += bytes
    })
  function refresh() {
    if (config.refreshCertificate) {
      try {
        load(config.refreshCertificate())
      } catch {
        until = 0
      }
    }
    return names.sweep()
  }
  const tick = () =>
    void refresh().catch(() => console.warn("Site verification failed"))
  tick()
  const timer = setInterval(tick, 120000)
  timer.unref()
  function close() {
    clearInterval(timer)
    ctx.live?.shutdown()
    names.stop()
    management?.stop(true)
    server.stop(true)
  }
  const reserved = new Set([
    origin.hostname,
    ...(pages ? [new URL(pages).hostname] : []),
  ])
  function siteAuthority(host: string) {
    return (
      host === domain ||
      host.endsWith(`.${domain}`) ||
      (!reserved.has(host) && !!db.hosting.domain(host))
    )
  }
  return { server, manage, domain, refresh, close, siteAuthority }
}
export type SiteService = ReturnType<typeof startSites>

export async function configuredSites(db: Db) {
  if (process.env.OPEN_BOT_HOSTING !== "1") return
  const socketDir = process.env.OPEN_BOT_HOSTING_SOCKET_DIR
  const port = socketDir ? 0 : Number(process.env.OPEN_BOT_HOSTING_PORT)
  const domain = process.env.OPEN_BOT_HOSTING_DOMAIN
  const pem = process.env.OPEN_BOT_HOSTING_CERT_FILE
  if (
    !domain ||
    !pem ||
    !cookieSecure ||
    !Number.isInteger(port) ||
    (!socketDir && port < 1024) ||
    port > 65535 ||
    (process.env.OPEN_BOT_PAGES_ORIGIN && !pagesOrigin())
  )
    throw Error("Invalid hosting configuration")
  if (socketDir) await prepareSockets(socketDir)
  return startSites(db, {
    port,
    domain,
    certificate: readFileSync(pem, "utf8"),
    refreshCertificate: () => readFileSync(pem, "utf8"),
    certDir: process.env.OPEN_BOT_HOSTING_CERT_DIR,
    socketDir,
    signIns: signInHosts(process.env.OPEN_BOT_SIGN_IN_SITES),
    dashboard: publicOrigin(),
    pages: pagesOrigin(),
  })
}
