import type { Db } from "@open-bot/db"
import type { SiteDomain } from "../../../../packages/hosting"
import { siteHost, uuid } from "./access"
import { normalizeDomain, verifyDomain } from "./domains"
import type { SiteConfig } from "./index"

type Claim = ReturnType<Db["hosting"]["domains"]>[number]

// Only verified custom names resolve. The automatic platform and preview
// namespaces never fall through to custom domains, including malformed hosts.
export function registry(db: Db, config: SiteConfig, ready: () => boolean) {
  const { hosting, sites } = db
  const { domain } = config
  const target = (site: string) => siteHost(domain, site, false)
  function resolve(host: string) {
    if (host.endsWith(`.${domain}`)) {
      const preview = host.startsWith("p-")
      const id = host.slice(2, 38)
      if (!ready() || !uuid.test(id) || siteHost(domain, id, preview) !== host)
        return
      const route = sites.route(id, preview)
      if (route) return { ...route, preview }
      return
    }
    const binding = hosting.route(host)
    if (binding) {
      const route = sites.route(binding.site, false)
      if (route) return { ...route, preview: false }
    }
  }
  function describe(d: Claim): SiteDomain {
    const { host, proof, checkedAt, expiresAt } = d
    const status =
      d.status === "active" && !hosting.route(host)
        ? expiresAt <= Date.now()
          ? "renewal-failed"
          : "suspended"
        : d.status
    return {
      host,
      proof,
      target: target(d.site),
      status,
      checkedAt: checkedAt || null,
      expiresAt: expiresAt || null,
    }
  }
  const running = new Map<string, Promise<void>>()
  let stopped = false
  async function check(d: Claim) {
    // A formerly valid name may be reserved for control after a restart.
    try {
      if (normalizeDomain(d.host, config) !== d.host)
        throw Error("Noncanonical host")
    } catch {
      hosting.checked(d.id, d.checkedAt, "suspended", 0)
      return
    }
    const result = await (config.verify ?? verifyDomain)(
      { host: d.host, proof: d.proof, target: target(d.site) },
      config.certDir,
    ).catch(() => ({ status: "suspended" as const, expiresAt: 0 }))
    if (stopped) return
    const status =
      result.status === "suspended" && d.status === "pending"
        ? "pending"
        : result.status
    hosting.checked(d.id, d.checkedAt, status, result.expiresAt)
  }
  function verify(d: Claim) {
    const active = running.get(d.id)
    if (active) return active
    if (running.size >= 16) throw Error("Verification busy")
    const task = check(d).finally(() => running.delete(d.id))
    running.set(d.id, task)
    return task
  }
  let sweeping = false
  async function sweep() {
    if (stopped || sweeping) return
    sweeping = true
    try {
      const queue = hosting.domains().sort((a, b) => a.checkedAt - b.checkedAt)
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          while (!stopped && queue.length) {
            const item = queue.shift()
            if (item)
              try {
                await verify(item)
              } catch {
                /* Retry on next sweep. */
              }
          }
        }),
      )
    } finally {
      sweeping = false
    }
  }
  return {
    resolve,
    describe,
    verify,
    sweep,
    normalize: (host: string) => normalizeDomain(host, config),
    stop: () => {
      stopped = true
    },
  }
}
