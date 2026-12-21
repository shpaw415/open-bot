import { expect } from "bun:test"
import { join } from "node:path"
import { startSites } from "../../apps/control/src/sites"
import { siteHost } from "../../apps/control/src/sites/access"
import { parseSiteArchive } from "../../apps/control/src/sites/archive"
import { sitePilot } from "../../apps/control/src/sites/pilot"
import {
  image,
  required,
} from "../../apps/control/src/workers/fixtures.test-support"
import {
  cookie,
  origin,
} from "../../apps/control/src/workers/listener.test-support"
import type { Listener } from "../../apps/control/src/workers/room.test-support"
import { sitesPath } from "../../packages/hosting"
import { domain, type Edge } from "./proxy"

export async function withSite(
  h: Listener,
  edge: Edge,
  account: string,
  run: (notes: () => Promise<void>) => Promise<void>,
) {
  const archive = Bun.spawnSync(
    ["tar", "--format=ustar", "-cf", "-", "open-bot.app.json", "public", "src"],
    { cwd: join(import.meta.dir, "../../examples/sites/field-notes-live") },
  )
  expect(archive.exitCode).toBe(0)
  const bundle = parseSiteArchive(archive.stdout)
  const db = h.db
  const site = db.sites.create(account, "Field notes")
  const build = db.sites.upload(account, site, bundle)
  const host = siteHost(domain, site, false)
  const pilot = await sitePilot(db, `e2e-${crypto.randomUUID()}`, image)
  try {
    pilot.approve([
      { site, build, owner: account, public: true, digest: bundle.digest },
    ])
    db.sites.seed(account, site, ["Juniper", "Wren"])
    db.sites.activate(account, site, 1, build, true)
    const sites = startSites(db, {
      domain,
      port: 0,
      dashboard: origin,
      certificate: edge.ca,
      runtime: pilot.runtime,
    })
    try {
      await edge.start(required(h.port), required(sites.server.port))
      const search = (session: string, target = host) =>
        edge.request("/api/search", {
          host: target,
          method: "POST",
          headers: {
            origin: `https://${target}`,
            "content-type": "application/json",
            ...(session ? { cookie: session } : {}),
          },
          body: JSON.stringify({ query: "W" }),
        })
      expect((await edge.request("/", { host })).status).toBe(200)
      expect((await search("")).status).toBe(404)
      expect(pilot.runtime.metrics?.(site).workerCalls).toBe(0)
      expect(pilot.runtime.metrics?.(site).coldStarts).toBe(0)
      await run(async () => {
        const response = await edge.request("/api/notes", { host })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ notes: ["Juniper", "Wren"] })
      })
      const open = await sites.manage(
        new Request(origin + sitesPath, {
          method: "POST",
          headers: {
            cookie,
            origin,
            host: new URL(origin).host,
            "x-original-uri": sitesPath,
            "x-forwarded-proto": "https",
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "open", id: site, build, preview: false }),
        }),
        "127.0.0.1",
      )
      expect(open.status).toBe(200)
      const { code } = await open.json()
      const exchange = await edge.request("/_ob/open", {
        host,
        method: "POST",
        body: `code=${code}`,
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
        },
      })
      expect(exchange.status).toBe(303)
      const session = required(exchange.headers.get("set-cookie")).split(";")[0]
      expect(
        (await search(session, siteHost(domain, build, true))).status,
      ).toBe(404)
      const response = await search(session)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ notes: ["Wren"] })
      expect((await edge.browser({ host, session })).live).toBeTrue()
      // Both the example page and the explicit anonymous client attempt to join.
      expect(await edge.deniedUpgrades(2)).toEqual(["404", "404"])
    } finally {
      sites.close()
    }
  } finally {
    await pilot.runtime.shutdown()
  }
}
