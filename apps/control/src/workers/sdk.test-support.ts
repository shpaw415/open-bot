import { expect } from "bun:test"
import { join } from "node:path"
import { workerDisclosure } from "../../../../packages/plugin-kit/src/worker-pilot"
import { startSites } from "../sites"
import { siteHost } from "../sites/access"
import { parseSiteArchive } from "../sites/archive"
import { sitePilot } from "../sites/pilot"
import { fixture, required, user } from "./fixtures.test-support"
import { type harness, ref } from "./listener.test-support"

type Listener = ReturnType<typeof harness>
export const report = { device: " unit-4 ", degrees: -12, connected: true }
export async function sensors(h: Listener, account = user) {
  for (const kind of ["sensor-hook", "station-log"])
    await h.service.activate(fixture(h.db, kind, undefined, account).stage())
  const current = async () =>
    required(
      (await h.state()).installed.find((s) => s.plugin === "sensor-hook"),
    )
  const { secret } = await h.run({ op: "rotate", target: ref(await current()) })
  const hook = await current(),
    target = ref(hook)
  const route = required(hook.route)
  expect(route).toMatchObject({
    path: `/worker-hooks/v1/${account}/sensor-hook/readings`,
    secret: "SENSOR_TOKEN",
    interface: "telemetry.v1",
    tables: { "station-log": "observations" },
  })
  const provider = required(route.providers[0])
  await h.run({
    op: "bind",
    target,
    provider,
    disclosure: workerDisclosure(route, provider),
  })
  const grant = required((await current()).route?.grant).id
  await h.run({ op: "share", target, provider, grant })
  return { secret: secret as string, target, provider, route, grant, current }
}

// Use the real visitor listener and the same account as the plugin pair.
// Only proxy termination is simulated on loopback.
export async function exerciseSdk(h: Listener, account = user) {
  const { secret, route } = await sensors(h, account)
  const archive = Bun.spawnSync(
    ["tar", "--format=ustar", "-cf", "-", "open-bot.app.json", "public", "src"],
    {
      cwd: join(import.meta.dir, "../../../../examples/sites/field-notes-live"),
    },
  )
  expect(archive.exitCode).toBe(0)
  const bundle = parseSiteArchive(archive.stdout)
  const { db } = h
  const site = db.sites.create(account, "SDK test")
  const build = db.sites.upload(account, site, bundle)
  const domain = "hosted.test"
  const cert = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=*.hosted.test",
    "-addext",
    "subjectAltName=DNS:*.hosted.test",
    "-keyout",
    "/dev/null",
  ])
  expect(cert.exitCode).toBe(0)
  const pilot = await sitePilot(
    db,
    `sdk-${crypto.randomUUID()}`,
    h.service.image,
  )
  try {
    pilot.approve([
      { site, build, owner: account, public: true, digest: bundle.digest },
    ])
    db.sites.seed(account, site, ["Juniper"])
    db.sites.activate(account, site, 1, build, true)
    const sites = startSites(db, {
      domain,
      port: 0,
      dashboard: "https://control.example.test",
      certificate: cert.stdout.toString(),
      runtime: pilot.runtime,
    })
    try {
      const host = siteHost(domain, site, false)
      const [webhook, notes] = await Promise.all([
        h.send(secret, report, route.path),
        fetch(`http://127.0.0.1:${sites.server.port}/api/notes`, {
          headers: {
            host,
            "x-original-uri": "/api/notes",
            "x-site-sni": host,
            "x-forwarded-proto": "https",
          },
        }),
      ])
      // Keep diagnostics free of routes, identities, credentials and payloads.
      if (webhook.status !== 200 || notes.status !== 200)
        console.error("Concurrent SDK and site delivery failed", {
          webhook: webhook.status,
          site: notes.status,
          metrics: pilot.runtime.metrics?.(site),
        })
      expect(webhook.status).toBe(200)
      expect((await webhook.json()).receipt).toMatch(/^[a-f0-9]{64}$/)
      expect(notes.status).toBe(200)
      expect(await notes.json()).toEqual({ notes: ["Juniper"] })
    } finally {
      sites.close()
    }
  } finally {
    await pilot.runtime.shutdown()
  }
}
